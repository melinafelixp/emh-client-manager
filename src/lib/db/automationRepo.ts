import { q, q1, getPool, type Db } from "./pool";
import { writeAudit } from "./audit";
import { getSettings } from "./settings";
import type { AutomationRepo, FieldRole, MatchCandidate, ProcessingState, ProjectConfig, RelationshipView, ReviewRequest } from "@/lib/automation/types";
import type { ClientSignal } from "@/lib/dedupe/match";
import { comparisonKey } from "@/lib/dedupe/normalize";

const REL_SELECT = `
  select r.id, r.entity_id as "entityId", r.client_code as code, r.official_name as "officialName", r.status,
         a.code_prefix as "agencyPrefix", r.environment, d.task_gid as "directoryTaskGid", o.enum_option_gid as "optionGid"
    from client_relationships r
    join agencies a on a.id = r.agency_id
    left join asana_directory_records d on d.relationship_id = r.id
    left join dropdown_options o on o.relationship_id = r.id`;

export class PgAutomationRepo implements AutomationRepo {
  constructor(private readonly db: Db = getPool()) {}

  async isPaused() {
    const s = await getSettings(this.db);
    return s.automation_paused === true;
  }

  async getNamingSettings() {
    return (await getSettings(this.db)).naming;
  }

  async getProjectConfigs(projectGids: string[]): Promise<ProjectConfig[]> {
    if (!projectGids.length) return [];
    return loadProjectConfigs(this.db, projectGids);
  }

  async getRelationshipByOptionGid(optionGid: string) {
    return q1<RelationshipView>(`${REL_SELECT} where o.enum_option_gid = $1`, [optionGid], this.db);
  }

  async getRelationshipForRegisteredTask(taskGid: string) {
    return q1<RelationshipView>(
      `${REL_SELECT} join client_registrations cr on cr.resulting_relationship_id = r.id
        join registration_tasks rt on rt.registration_id = cr.id
       where rt.task_gid = $1 and cr.status in ('approved', 'merged')`,
      [taskGid],
      this.db,
    );
  }

  async getProcessingState(taskGid: string) {
    return q1<ProcessingState>(
      `select task_gid as "taskGid", input_hash as "inputHash", applied_hash as "appliedHash", applied_name as "appliedName", modified_at_after_write as "modifiedAtAfterWrite"
         from task_processing_state where task_gid = $1`,
      [taskGid],
      this.db,
    );
  }

  async saveProcessingState(s: ProcessingState & { relationshipId: string | null; outcome: string; appliedValues?: unknown }) {
    await q(
      `insert into task_processing_state (task_gid, relationship_id, input_hash, applied_hash, applied_name, applied_values, last_outcome, last_processed_at, modified_at_after_write)
       values ($1,$2,$3,$4,$5,$6,$7,now(),$8)
       on conflict (task_gid) do update set relationship_id = excluded.relationship_id, input_hash = excluded.input_hash, applied_hash = excluded.applied_hash,
         applied_name = excluded.applied_name, applied_values = coalesce(excluded.applied_values, task_processing_state.applied_values),
         last_outcome = excluded.last_outcome, last_processed_at = now(), modified_at_after_write = excluded.modified_at_after_write`,
      [s.taskGid, s.relationshipId, s.inputHash, s.appliedHash, s.appliedName, s.appliedValues === undefined ? null : JSON.stringify(s.appliedValues), s.outcome, s.modifiedAtAfterWrite],
      this.db,
    );
  }

  /** Candidate clients by trigram similarity on names and aliases, plus exact website matches. All agencies are returned so cross-agency matches can be shown. */
  async findClientCandidates(_agencyPrefix: string, environment: "production" | "test", signal: ClientSignal): Promise<MatchCandidate[]> {
    const key = comparisonKey(signal.name);
    const rows = await q<RelationshipView & { domain: string | null; city: string | null; state: string | null; oem: string | null; aliases: string[] | null }>(
      `select r.id, r.entity_id as "entityId", r.client_code as code, r.official_name as "officialName", r.status,
              a.code_prefix as "agencyPrefix", r.environment, d.task_gid as "directoryTaskGid", o.enum_option_gid as "optionGid",
              e.website_domain as domain, e.city, e.state, e.oem,
              (select array_agg(al.alias) from client_aliases al where al.entity_id = r.entity_id) as aliases
         from client_relationships r
         join agencies a on a.id = r.agency_id
         join business_entities e on e.id = r.entity_id
         left join asana_directory_records d on d.relationship_id = r.id
         left join dropdown_options o on o.relationship_id = r.id
        where r.environment = $2
          and (similarity(normalize_name(r.official_name), $1) > 0.3
               or ($3::text is not null and e.website_domain = $3)
               or exists (select 1 from client_aliases al where al.entity_id = r.entity_id and similarity(al.normalized_alias, $1) > 0.3))
        order by similarity(normalize_name(r.official_name), $1) desc
        limit 25`,
      [key, environment, signal.domain ?? null],
      this.db,
    );
    return rows.map((r) => ({
      relationship: { id: r.id, entityId: r.entityId, code: r.code, officialName: r.officialName, status: r.status, agencyPrefix: r.agencyPrefix, environment: r.environment, directoryTaskGid: r.directoryTaskGid, optionGid: r.optionGid },
      signal: { name: r.officialName, aliases: r.aliases ?? [], domain: r.domain ?? undefined, city: r.city ?? undefined, state: r.state ?? undefined, oem: r.oem ?? undefined },
    }));
  }

  async upsertPendingRegistration(i: { agencyPrefix: string; environment: "production" | "test"; name: string; domain?: string; city?: string; state?: string; taskGid: string; projectGid: string; suggestions: unknown[] }) {
    // The partial unique index makes concurrent inserts for the same business collapse into one row.
    // With ON CONFLICT DO NOTHING, Postgres waits for a concurrent inserter to commit and then skips;
    // a *separate* statement afterwards sees that committed row.
    let row: { id: string; inserted: boolean } | null = null;
    for (let attempt = 0; attempt < 3 && !row; attempt++) {
      row = await q1<{ id: string; inserted: boolean }>(
        `insert into client_registrations (agency_id, environment, submitted_name, website_domain, city, state, match_suggestions)
         select a.id, $2, $3, $4, $5, $6, $7 from agencies a where a.code_prefix = $1
         on conflict (agency_id, environment, normalized_name, coalesce(website_domain, '')) where status = 'pending' do nothing
         returning id, true as inserted`,
        [i.agencyPrefix, i.environment, i.name, i.domain ?? null, i.city ?? null, i.state ?? null, JSON.stringify(i.suggestions)],
        this.db,
      );
      row ??= await q1<{ id: string; inserted: boolean }>(
        `select cr.id, false as inserted from client_registrations cr join agencies a on a.id = cr.agency_id
          where a.code_prefix = $1 and cr.environment = $2 and cr.status = 'pending'
            and cr.normalized_name = normalize_name($3) and coalesce(cr.website_domain, '') = coalesce($4, '')`,
        [i.agencyPrefix, i.environment, i.name, i.domain ?? null],
        this.db,
      );
    }
    if (!row) throw new Error("Could not create or find the pending registration");
    if (!row.inserted && i.suggestions.length) {
      await q("update client_registrations set match_suggestions = $2 where id = $1", [row.id, JSON.stringify(i.suggestions)], this.db);
    }
    await q(`insert into registration_tasks (registration_id, task_gid, project_gid) values ($1,$2,$3) on conflict (task_gid) do nothing`, [row.id, i.taskGid, i.projectGid], this.db);
    return { registrationId: row.id, created: row.inserted };
  }

  async linkCampaignJob(i: { taskGid: string; relationshipId: string; projectGids: string[]; name: string; campaignMonth: string | null; createdAt?: string }) {
    await q(
      `insert into campaign_jobs (task_gid, relationship_id, project_gids, current_name, campaign_month, source, linked_at, asana_created_at)
       values ($1,$2,$3,$4,$5,'automation',now(),$6)
       on conflict (task_gid) do update set relationship_id = excluded.relationship_id, project_gids = excluded.project_gids,
         current_name = excluded.current_name, campaign_month = excluded.campaign_month`,
      [i.taskGid, i.relationshipId, i.projectGids, i.name, i.campaignMonth, i.createdAt ?? null],
      this.db,
    );
  }

  async openReview(r: ReviewRequest) {
    await q(
      `insert into review_items (kind, title, dedupe_key, payload, task_gid, relationship_id, registration_id)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (dedupe_key) where status = 'open'
       -- Re-processing can learn more (e.g. a possible duplicate): keep the open card current.
       do update set kind = excluded.kind, title = excluded.title, payload = excluded.payload
       where (review_items.kind, review_items.title, review_items.payload) is distinct from (excluded.kind, excluded.title, excluded.payload)`,
      [r.kind, r.title, r.dedupeKey, JSON.stringify(r.payload), r.taskGid ?? null, r.relationshipId ?? null, r.registrationId ?? null],
      this.db,
    );
  }

  async audit(e: Parameters<AutomationRepo["audit"]>[0]) {
    await writeAudit(e, this.db);
  }
}

export async function loadProjectConfigs(db: Db, projectGids?: string[]): Promise<ProjectConfig[]> {
  const rows = await q<{
    id: string; project_gid: string; name: string; environment: "production" | "test"; code_prefix: string | null; agency_name: string | null;
    automation_enabled: boolean; naming_template: string | null; suffix_enabled: boolean; suffix_field_role: FieldRole | null; eligibility: ProjectConfig["eligibility"];
    fields: { role: FieldRole; field_gid: string; option_map: Record<string, string> }[] | null;
  }>(
    `select p.id, p.project_gid, p.name, p.environment, a.code_prefix, a.name as agency_name, p.automation_enabled, p.naming_template,
            p.suffix_enabled, p.suffix_field_role, p.eligibility,
            (select json_agg(json_build_object('role', m.role, 'field_gid', m.field_gid, 'option_map', m.option_map)) from asana_field_mappings m where m.project_id = p.id) as fields
       from asana_projects p left join agencies a on a.id = p.agency_id
      where ($1::text[] is null or p.project_gid = any($1))`,
    [projectGids ?? null],
    db,
  );
  const sel = await q<{ id: string; field_gid: string; new_client_option_gid: string | null }>("select id, field_gid, new_client_option_gid from selection_fields", [], db);
  return rows.map((r) => {
    const fields: ProjectConfig["fields"] = {};
    for (const f of r.fields ?? []) fields[f.role] = { gid: f.field_gid, optionMap: f.option_map };
    const s = fields.client_selection ? sel.find((x) => x.field_gid === fields.client_selection!.gid) : undefined;
    return {
      id: r.id, projectGid: r.project_gid, name: r.name, environment: r.environment, agencyPrefix: r.code_prefix ?? "", agencyName: r.agency_name ?? "",
      automationEnabled: r.automation_enabled, namingTemplate: r.naming_template, suffixEnabled: r.suffix_enabled, suffixFieldRole: r.suffix_field_role,
      eligibility: r.eligibility, fields,
      selectionField: s ? { id: s.id, fieldGid: s.field_gid, newClientOptionGid: s.new_client_option_gid } : undefined,
    };
  });
}
