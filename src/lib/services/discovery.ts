import { ensureSchema } from "@/lib/db/ensureSchema";
import { AsanaClient } from "@/lib/asana/client";
import { discoverWorkspace, type DiscoveryReport } from "@/lib/asana/discovery";
import { scanProjects, type ScanCursor } from "@/lib/asana/history";
import { requireEnv, serverEnv } from "@/lib/env";
import { q, q1, tx } from "@/lib/db/pool";
import { writeAudit } from "@/lib/db/audit";
import { enqueue } from "@/lib/db/queue";
import { extractIdentity } from "@/lib/dedupe/extract";
import { clusterIdentities, type ExistingClient } from "@/lib/dedupe/cluster";

/** Discovery always uses a client that cannot write, whatever the deployment's write mode. */
export function readOnlyClient() {
  return new AsanaClient({ token: requireEnv("ASANA_ACCESS_TOKEN"), writeMode: "off" });
}

/** Stage 1: refresh the project/field catalogue and store the configuration report. */
export async function refreshWorkspaceCatalogue(userId: string | null): Promise<DiscoveryReport> {
  const client = readOnlyClient();
  const report = await discoverWorkspace(client, { workspaceGid: serverEnv().ASANA_WORKSPACE_GID || undefined });
  await tx(async (db) => {
    for (const p of report.projects) {
      await q(
        `insert into asana_projects (project_gid, workspace_gid, name, archived, role, environment, last_discovered_at)
         values ($1,$2,$3,$4,$5,$6,now())
         on conflict (project_gid) do update set name = excluded.name, archived = excluded.archived, last_discovered_at = now()`,
        [p.gid, report.workspaceGid, p.name, p.archived,
         report.directoryProject?.gid === p.gid ? "client_directory" : report.testProject?.gid === p.gid ? "test_intake" : "campaign_intake",
         report.testProject?.gid === p.gid ? "test" : "production"],
        db,
      );
    }
    await q("insert into app_settings (key, value) values ('last_discovery_report', $1) on conflict (key) do update set value = excluded.value, updated_at = now()", [JSON.stringify(report)], db);
    await writeAudit({ actorType: userId ? "user" : "system", actorId: userId, action: "asana.discovery", after: { projects: report.projects.length, requests: report.requestCount, warnings: report.warnings.length } }, db);
  });
  return report;
}

export async function cacheProjectFields(projectGid: string) {
  const client = readOnlyClient();
  const settings = await client.getAll<{ custom_field: { gid: string; name: string; resource_subtype: string; is_global_to_workspace?: boolean; enum_options?: { gid: string; name: string; enabled: boolean }[] } }>(
    `/projects/${projectGid}/custom_field_settings`,
    { opt_fields: "custom_field.name,custom_field.resource_subtype,custom_field.is_global_to_workspace,custom_field.enum_options.name,custom_field.enum_options.enabled" },
  );
  for (const s of settings) {
    const f = s.custom_field;
    await q(
      `insert into asana_custom_fields (field_gid, name, resource_subtype, is_global, enum_options, last_seen_at) values ($1,$2,$3,$4,$5,now())
       on conflict (field_gid) do update set name = excluded.name, resource_subtype = excluded.resource_subtype, is_global = excluded.is_global, enum_options = excluded.enum_options, last_seen_at = now()`,
      [f.gid, f.name, f.resource_subtype, f.is_global_to_workspace ?? null, JSON.stringify(f.enum_options ?? [])],
    );
  }
  await ensureSchema();
  await q("update asana_projects set field_gids = $2 where project_gid = $1", [projectGid, settings.map((s) => s.custom_field.gid)]);
  return settings.map((s) => s.custom_field);
}

export async function startScan(params: { projectGids: string[]; dateFrom?: string; dateTo?: string; includeCompleted: boolean }, userId: string) {
  if (!params.projectGids.length) throw new Error("Choose at least one project");
  const row = await q1<{ id: string }>(
    "insert into discovery_scans (project_gids, date_from, date_to, include_completed, created_by) values ($1,$2,$3,$4,$5) returning id",
    [params.projectGids, params.dateFrom || null, params.dateTo || null, params.includeCompleted, userId],
  );
  await enqueue("discovery_scan", `discovery_scan:${row!.id}`, { payload: { scanId: row!.id } });
  await writeAudit({ actorType: "user", actorId: userId, action: "discovery.started", entityType: "discovery_scan", entityId: row!.id, after: params });
  return row!.id;
}

/** Runs a slice of a scan until the deadline, then returns so the job can be resumed. */
export async function runScanSlice(scanId: string, deadline: number): Promise<"completed" | "paused" | "cancelled"> {
  const scan = await q1<{ status: string; project_gids: string[]; date_from: string | null; date_to: string | null; include_completed: boolean; cursor: ScanCursor; stats: Record<string, number> }>(
    "select status, project_gids, to_char(date_from,'YYYY-MM-DD') as date_from, to_char(date_to,'YYYY-MM-DD') as date_to, include_completed, cursor, stats from discovery_scans where id = $1",
    [scanId],
  );
  if (!scan) throw new Error("Scan not found");
  if (scan.status === "cancelled") return "cancelled";
  await q("update discovery_scans set status = 'running', started_at = coalesce(started_at, now()) where id = $1", [scanId]);
  const client = readOnlyClient();
  const res = await scanProjects(
    client,
    { projectGids: scan.project_gids, dateFrom: scan.date_from ?? undefined, dateTo: scan.date_to ?? undefined, includeCompleted: scan.include_completed },
    scan.cursor ?? {},
    {
      onTask: async (task) => {
        const { identity, evidence } = extractIdentity(task);
        // Store only identity values and evidence. The description is never stored.
        await q(
          `insert into discovery_tasks (scan_id, task_gid, project_gids, task_name, asana_created_at, completed, extracted, evidence)
           values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (scan_id, task_gid) do nothing`,
          [scanId, task.gid, (task.memberships ?? []).map((m) => m.project.gid), task.name, task.created_at ?? null, task.completed ?? null, JSON.stringify(identity), JSON.stringify(evidence)],
        );
      },
      saveCursor: async (cursor) => {
        await q("update discovery_scans set cursor = $2, stats = stats || jsonb_build_object('tasks_scanned', (select count(*) from discovery_tasks where scan_id = $1), 'asana_requests', $3::int) where id = $1", [scanId, JSON.stringify(cursor), client.requestCount]);
      },
      shouldStop: async () => Date.now() > deadline || (await q1<{ status: string }>("select status from discovery_scans where id = $1", [scanId]))?.status === "cancelled",
    },
  );
  if (!res.completed) {
    await q("update discovery_scans set status = 'paused' where id = $1 and status <> 'cancelled'", [scanId]);
    return "paused";
  }
  await buildCandidateGroups(scanId);
  await q("update discovery_scans set status = 'completed', finished_at = now() where id = $1", [scanId]);
  return "completed";
}

/** Groups extracted identities into proposed clients. Re-running replaces only unreviewed proposals. */
export async function buildCandidateGroups(scanId: string) {
  const tasks = await q<{ id: string; extracted: { name: string; domain?: string; city?: string; state?: string; oem?: string; existingSelectionOptionGid?: string }; project_gids: string[] }>(
    "select id, extracted, project_gids from discovery_tasks where scan_id = $1", [scanId]);
  const projAgency = new Map((await q<{ project_gid: string; code_prefix: string | null }>("select p.project_gid, a.code_prefix from asana_projects p left join agencies a on a.id = p.agency_id")).map((r) => [r.project_gid, r.code_prefix]));
  const agencyIds = new Map((await q<{ id: string; code_prefix: string }>("select id, code_prefix from agencies")).map((r) => [r.code_prefix, r.id]));
  const existing: ExistingClient[] = (await q<{ id: string; code: string; name: string; domain: string | null; city: string | null; state: string | null; aliases: string[] | null; prefix: string }>(
    `select r.id, r.client_code as code, r.official_name as name, e.website_domain as domain, e.city, e.state, a.code_prefix as prefix,
            (select array_agg(alias) from client_aliases al where al.entity_id = r.entity_id) as aliases
       from client_relationships r join business_entities e on e.id = r.entity_id join agencies a on a.id = r.agency_id where r.environment = 'production'`,
  )).map((r) => ({ relationshipId: r.id, code: r.code, signal: { name: r.name, aliases: r.aliases ?? [], domain: r.domain ?? undefined, city: r.city ?? undefined, state: r.state ?? undefined, agencyPrefix: r.prefix } }));

  // Cluster per agency so one agency's relationship is never folded into another's.
  const byAgency = new Map<string, typeof tasks>();
  for (const t of tasks) {
    const agency = t.project_gids.map((g) => projAgency.get(g)).find(Boolean) ?? "UNASSIGNED";
    byAgency.set(agency, [...(byAgency.get(agency) ?? []), t]);
  }
  await tx(async (db) => {
    await q("delete from candidate_groups where scan_id = $1 and status = 'proposed'", [scanId], db);
    const assigned = new Set((await q<{ discovery_task_id: string }>("select m.discovery_task_id from candidate_group_members m join candidate_groups g on g.id = m.group_id where g.scan_id = $1", [scanId], db)).map((r) => r.discovery_task_id));
    for (const [agency, list] of byAgency) {
      const groups = clusterIdentities(
        list.filter((t) => !assigned.has(t.id) && t.extracted.name).map((t) => ({ ref: t.id, signal: { ...t.extracted, agencyPrefix: agency } })),
        existing,
      );
      for (const g of groups) {
        const row = await q1<{ id: string }>(
          `insert into candidate_groups (scan_id, proposed_name, proposed_agency_id, matched_relationship_id, website_domain, city, state, aliases, confidence, reasons)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
          [scanId, g.proposedName, agencyIds.get(agency) ?? null, g.existingMatch?.relationshipId ?? null, g.representative.domain ?? null, g.representative.city ?? null, g.representative.state ?? null, g.aliases, g.confidence,
           JSON.stringify([...g.reasons, ...(g.existingMatch ? [{ code: "existing_client", label: `Looks like existing client ${g.existingMatch.code} (${g.existingMatch.score}%)`, points: 0 }] : [])])],
          db,
        );
        for (const m of g.members) {
          await q("insert into candidate_group_members (group_id, discovery_task_id, match_score, match_reasons) values ($1,$2,$3,$4)", [row!.id, m.ref, m.score, JSON.stringify(m.reasons)], db);
        }
      }
    }
    const stats = await q1<Record<string, number>>(
      `select (select count(*) from discovery_tasks where scan_id = $1)::int as tasks_scanned,
              (select count(*) from candidate_groups where scan_id = $1)::int as potential_clients,
              (select count(*) from candidate_groups where scan_id = $1 and matched_relationship_id is not null)::int as existing_matches,
              (select count(*) from candidate_groups where scan_id = $1 and array_length(aliases, 1) > 0)::int as groups_with_variants,
              (select count(*) from discovery_tasks t where scan_id = $1 and coalesce(t.extracted->>'name','') = '')::int as unresolved`,
      [scanId], db);
    await q("update discovery_scans set stats = stats || $2 where id = $1", [scanId, JSON.stringify(stats)], db);
  });
}
