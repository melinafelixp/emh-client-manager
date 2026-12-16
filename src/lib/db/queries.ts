import { ensureSchema } from "@/lib/db/ensureSchema";
import "server-only";
import { q, q1 } from "./pool";

export async function navCounts() {
  return (await q1<{ review: number; failed: number }>(
    `select (select count(*) from review_items where status = 'open')::int as review,
            (select count(*) from processing_jobs where status in ('failed','dead'))::int as failed`,
  ))!;
}

export async function overview() {
  const counts = (await q1<Record<string, number>>(
    `select
      (select count(*) from client_relationships where environment = 'production' and status = 'active')::int as active_clients,
      (select count(*) from client_relationships where environment = 'production')::int as all_clients,
      (select count(*) from client_relationships where environment = 'test')::int as test_clients,
      (select count(*) from asana_projects where automation_enabled)::int as enabled_projects,
      (select count(*) from asana_projects)::int as known_projects,
      (select count(*) from client_registrations where status = 'pending')::int as pending_registrations,
      (select count(*) from review_items where status = 'open' and kind = 'duplicate_candidate')::int as potential_duplicates,
      (select count(*) from review_items where status = 'open')::int as open_reviews,
      (select count(*) from task_processing_state where last_processed_at > now() - interval '30 days')::int as processed_30d,
      (select count(*) from processing_jobs where status in ('failed','dead'))::int as failed_jobs,
      (select count(*) from processing_jobs where status in ('queued','waiting','running'))::int as queued_jobs,
      (select count(*) from review_items where status = 'open' and kind = 'sync_conflict')::int as sync_conflicts`,
  ))!;
  const lastRuns = await q<{ kind: string; finished_at: string | null; ok: boolean | null; summary: Record<string, unknown> }>(
    "select distinct on (kind) kind, finished_at, ok, summary from sync_runs order by kind, id desc",
  );
  const webhooks = await q<{ resource_gid: string; active: boolean; last_heartbeat_at: string | null; last_event_at: string | null }>("select resource_gid, active, last_heartbeat_at, last_event_at from webhook_subscriptions");
  const recent = await q<{ occurred_at: string; action: string; asana_task_gid: string | null; outcome: string; after: unknown }>("select occurred_at, action, asana_task_gid, outcome, after from audit_log order by id desc limit 8");
  const capacity = await q<{ field_name: string; total: number; limit: number }>(
    `select s.field_name, jsonb_array_length(coalesce(f.enum_options, '[]'::jsonb))::int as total, s.capacity_limit as limit
       from selection_fields s left join asana_custom_fields f on f.field_gid = s.field_gid`,
  );
  return { counts, lastRuns, webhooks, recent, capacity };
}

export interface ClientListFilters { q?: string; agency?: string; status?: string; env?: string; industry?: string; state?: string }

export async function listClients(f: ClientListFilters) {
  return q<{ id: string; code: string; name: string; status: string; environment: string; agency: string; prefix: string; city: string | null; state: string | null; industry: string | null; tier: string | null; oem: string | null; dir_gid: string | null; option_gid: string | null; jobs: number; aliases: string[] | null; group_name: string | null; sales_rep: string | null }>(
    `select r.id, r.client_code as code, r.official_name as name, r.status, r.environment, a.name as agency, a.code_prefix as prefix,
            e.city, e.state, e.industry, e.automotive_tier as tier, e.oem, d.task_gid as dir_gid, o.enum_option_gid as option_gid,
            (select count(*) from campaign_jobs j where j.relationship_id = r.id)::int as jobs,
            (select array_agg(alias) from client_aliases al where al.entity_id = r.entity_id and al.alias <> r.official_name) as aliases,
            pg.name as group_name, r.sales_rep_asana_gid as sales_rep
       from client_relationships r
       join agencies a on a.id = r.agency_id
       join business_entities e on e.id = r.entity_id
       left join business_entities pg on pg.id = e.parent_entity_id
       left join asana_directory_records d on d.relationship_id = r.id
       left join dropdown_options o on o.relationship_id = r.id
      where ($1::text is null or r.client_code ilike '%' || $1 || '%' or r.official_name ilike '%' || $1 || '%'
             or exists (select 1 from client_aliases al where al.entity_id = r.entity_id and al.alias ilike '%' || $1 || '%')
             or e.city ilike '%' || $1 || '%' or pg.name ilike '%' || $1 || '%')
        and ($2::text is null or a.code_prefix = $2)
        and ($3::text is null or r.status::text = $3)
        and ($4::text is null or r.environment::text = $4)
        and ($5::text is null or e.industry = $5)
        and ($6::text is null or e.state = $6)
      order by r.environment, a.code_prefix, r.code_number
      limit 500`,
    [f.q || null, f.agency || null, f.status || null, f.env || null, f.industry || null, f.state || null],
  );
}

export async function clientDetail(id: string) {
  const c = await q1<Record<string, unknown> & { entity_id: string; code: string; name: string }>(
    `select r.*, r.client_code as code, r.official_name as name, a.name as agency, a.code_prefix as prefix, e.kind, e.name as entity_name, e.website_domain, e.street, e.city, e.state, e.oem, e.industry,
            e.automotive_tier, pg.name as group_name, d.task_gid as dir_gid, d.last_synced_at as dir_synced, o.enum_option_gid as option_gid, o.label as option_label, o.enabled as option_enabled
       from client_relationships r join agencies a on a.id = r.agency_id join business_entities e on e.id = r.entity_id
       left join business_entities pg on pg.id = e.parent_entity_id
       left join asana_directory_records d on d.relationship_id = r.id left join dropdown_options o on o.relationship_id = r.id
      where r.id = $1`, [id]);
  if (!c) return null;
  const [aliases, history, jobs, siblings, audit] = await Promise.all([
    q<{ alias: string; source: string }>("select alias, source from client_aliases where entity_id = $1 order by alias", [c.entity_id]),
    q<{ old_name: string; new_name: string; changed_at: string }>("select old_name, new_name, changed_at from client_name_history where relationship_id = $1 order by id desc", [id]),
    q<{ task_gid: string; current_name: string | null; original_name: string | null; campaign_month: string | null; source: string }>("select task_gid, current_name, original_name, to_char(campaign_month, 'YYYY-MM') as campaign_month, source from campaign_jobs where relationship_id = $1 order by campaign_month desc nulls last limit 200", [id]),
    q<{ id: string; code: string; agency: string; status: string }>("select r.id, r.client_code as code, a.name as agency, r.status from client_relationships r join agencies a on a.id = r.agency_id where r.entity_id = $1 and r.id <> $2", [c.entity_id, id]),
    q<{ occurred_at: string; action: string; actor_type: string; after: unknown }>("select occurred_at, action, actor_type, after from audit_log where entity_id = $1 order by id desc limit 30", [id]),
  ]);
  return { c, aliases, history, jobs, siblings, audit };
}

export async function listReview(kind?: string, status = "open") {
  return q<{ id: string; kind: string; status: string; title: string; payload: Record<string, unknown>; task_gid: string | null; relationship_id: string | null; registration_id: string | null; created_at: string; resolution: unknown }>(
    `select id, kind, status, title, payload, task_gid, relationship_id, registration_id, created_at, resolution from review_items
      where status = $2 and ($1::text is null or kind::text = $1) order by created_at desc limit 300`,
    [kind || null, status],
  );
}

export async function listScans() {
  return q<{ id: string; status: string; project_gids: string[]; date_from: string | null; date_to: string | null; stats: Record<string, number>; created_at: string; finished_at: string | null; error: string | null }>(
    "select id, status, project_gids, to_char(date_from,'YYYY-MM-DD') as date_from, to_char(date_to,'YYYY-MM-DD') as date_to, stats, created_at, finished_at, error from discovery_scans order by created_at desc limit 50",
  );
}

export async function scanGroups(scanId: string, filter: string) {
  return q<{ id: string; proposed_name: string; agency: string | null; prefix: string | null; status: string; confidence: string; reasons: { label: string; points: number }[]; aliases: string[]; website_domain: string | null; city: string | null; state: string | null; matched_code: string | null; matched_name: string | null; members: { id: string; task_gid: string; task_name: string; score: number; created: string | null }[] }>(
    `select g.id, g.proposed_name, a.name as agency, a.code_prefix as prefix, g.status, g.confidence, g.reasons, g.aliases, g.website_domain, g.city, g.state,
            r.client_code as matched_code, r.official_name as matched_name,
            (select json_agg(json_build_object('id', t.id, 'task_gid', t.task_gid, 'task_name', t.task_name, 'score', m.match_score, 'created', to_char(t.asana_created_at, 'YYYY-MM-DD')) order by t.asana_created_at desc)
               from candidate_group_members m join discovery_tasks t on t.id = m.discovery_task_id where m.group_id = g.id) as members
       from candidate_groups g left join agencies a on a.id = g.proposed_agency_id left join client_relationships r on r.id = g.matched_relationship_id
      where g.scan_id = $1 and g.status <> 'merged'
        and ($2 = 'all' or ($2 = 'review' and (g.matched_relationship_id is not null or array_length(g.aliases,1) > 0 or g.confidence < 90) and g.status = 'proposed')
             or ($2 = 'clean' and g.status = 'proposed' and g.matched_relationship_id is null and coalesce(array_length(g.aliases,1),0) = 0 and g.confidence >= 90)
             or g.status::text = $2)
      order by (select count(*) from candidate_group_members m where m.group_id = g.id) desc, g.proposed_name
      limit 400`,
    [scanId, filter],
  );
}

export async function listProjects() {
  return q<{ id: string; project_gid: string; name: string; archived: boolean; role: string; environment: string; agency: string | null; prefix: string | null; product_label: string | null; automation_enabled: boolean; discovery_enabled: boolean; approved_at: string | null; config_validated_at: string | null; mappings: number }>(
    `select p.id, p.project_gid, p.name, p.archived, p.role, p.environment, a.name as agency, a.code_prefix as prefix, p.product_label, p.automation_enabled, p.discovery_enabled,
            p.approved_at, p.config_validated_at, (select count(*) from asana_field_mappings m where m.project_id = p.id)::int as mappings
       from asana_projects p left join agencies a on a.id = p.agency_id order by p.automation_enabled desc, p.archived, p.name`,
  );
}

export async function projectDetail(id: string) {
  await ensureSchema();
  const p = await q1<Record<string, unknown> & { project_gid: string; eligibility: Record<string, unknown> }>("select p.*, a.code_prefix as prefix from asana_projects p left join agencies a on a.id = p.agency_id where p.id = $1", [id]);
  if (!p) return null;
  const mappings = await q<{ role: string; field_gid: string; field_name: string | null; resource_subtype: string | null; option_map: Record<string, string> }>("select role, field_gid, field_name, resource_subtype, option_map from asana_field_mappings where project_id = $1", [id]);
  return { p, mappings };
}

export async function listActivity(f: { outcome?: string; task?: string }) {
  const audit = await q<{ id: number; occurred_at: string; actor_type: string; actor_id: string | null; action: string; entity_type: string | null; entity_id: string | null; asana_task_gid: string | null; before: unknown; after: unknown; outcome: string; error: string | null }>(
    `select id, occurred_at, actor_type, actor_id, action, entity_type, entity_id, asana_task_gid, before, after, outcome, error from audit_log
      where ($1::text is null or outcome = $1) and ($2::text is null or asana_task_gid = $2) order by id desc limit 300`,
    [f.outcome || null, f.task || null],
  );
  const jobs = await q<{ id: number; kind: string; task_gid: string | null; status: string; attempts: number; last_error: string | null; updated_at: string; run_after: string }>(
    "select id, kind, task_gid, status, attempts, last_error, updated_at, run_after from processing_jobs where status in ('failed','dead','queued','waiting','running') order by updated_at desc limit 200",
  );
  return { audit, jobs };
}

export async function agencies() {
  return q<{ id: string; code_prefix: string; name: string }>("select id, code_prefix, name from agencies order by code_prefix");
}

export async function sequences() {
  return q<{ id: string; display_prefix: string; environment: string; next_value: string; pad_width: number; production_unlocked: boolean; agency: string; issued: number }>(
    `select s.id, s.display_prefix, s.environment, s.next_value, s.pad_width, s.production_unlocked, a.name as agency,
            (select count(*) from client_relationships r where r.agency_id = s.agency_id and r.environment = s.environment)::int as issued
       from code_sequences s join agencies a on a.id = s.agency_id order by s.environment, s.display_prefix`,
  );
}

export async function users() {
  return q<{ id: string; email: string; role: string; active: boolean; display_name: string | null }>("select id, email, role, active, display_name from app_users order by email");
}

export async function selectionFields() {
  return q<{ id: string; field_gid: string; field_name: string; environment: string; agency: string; new_client_option_gid: string | null; capacity_limit: number; options: number }>(
    `select s.id, s.field_gid, s.field_name, s.environment, a.name as agency, s.new_client_option_gid, s.capacity_limit,
            (select count(*) from dropdown_options o where o.selection_field_id = s.id)::int as options
       from selection_fields s join agencies a on a.id = s.agency_id order by a.code_prefix, s.environment`,
  );
}

export async function cachedFields() {
  return q<{ field_gid: string; name: string; resource_subtype: string; is_global: boolean | null; enum_options: { gid: string; name: string; enabled: boolean }[] }>("select field_gid, name, resource_subtype, is_global, enum_options from asana_custom_fields order by name");
}
