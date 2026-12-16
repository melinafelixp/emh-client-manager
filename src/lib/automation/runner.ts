import { AsanaApiError, AsanaClient, AsanaWriteBlockedError } from "@/lib/asana/client";
import type { AsanaCustomFieldDef, AsanaTask } from "@/lib/asana/types";
import { effectiveWriteMode, serverEnv, type WriteMode } from "@/lib/env";
import { getPool, q, q1 } from "@/lib/db/pool";
import { writeAudit } from "@/lib/db/audit";
import { claimJobs, enqueue, finishJob, rescheduleJob, type Job } from "@/lib/db/queue";
import { getSettings } from "@/lib/db/settings";
import { loadProjectConfigs, PgAutomationRepo } from "@/lib/db/automationRepo";
import { processTask } from "./processTask";
import { runScanSlice } from "@/lib/services/discovery";
import { planDropdownSync } from "./dropdownSync";
import { diffDirectory, diffDropdown, describeDifference, type DbClient, type DirectoryTask } from "./reconcile";

/**
 * Background worker. Runs from a scheduled HTTP call (/api/cron/worker) or as a
 * long-running process (scripts/worker.ts). Multiple workers are safe: jobs are
 * claimed with FOR UPDATE SKIP LOCKED and every job is idempotent.
 */

const TASK_OPT_FIELDS = [
  "name", "created_at", "modified_at", "parent", "permalink_url", "memberships.project", "memberships.section",
  "custom_fields.name", "custom_fields.resource_subtype", "custom_fields.display_value", "custom_fields.text_value",
  "custom_fields.enum_value.name", "custom_fields.enum_value.enabled", "custom_fields.date_value",
  "custom_fields.reference_value.name", "custom_fields.people_value.name",
].join(",");

export async function buildAsanaClient(): Promise<{ client: AsanaClient; mode: WriteMode }> {
  const env = serverEnv();
  if (!env.ASANA_ACCESS_TOKEN) throw new Error("ASANA_ACCESS_TOKEN is not configured");
  const settings = await getSettings();
  const mode = effectiveWriteMode(env.ASANA_WRITE_MODE, settings.asana_write_mode);
  let projects: string[] = [];
  let fields: string[] = [];
  if (mode !== "off") {
    const envFilter = mode === "test_only" ? ["test"] : ["test", "production"];
    projects = (await q<{ project_gid: string }>(
      `select project_gid from asana_projects
        where environment = any($1::env_kind[]) and approved_at is not null
          and (automation_enabled or role = 'client_directory')`, [envFilter])).map((r) => r.project_gid);
    fields = (await q<{ field_gid: string }>("select field_gid from selection_fields where environment = any($1::env_kind[])", [envFilter])).map((r) => r.field_gid);
  }
  return { client: new AsanaClient({ token: env.ASANA_ACCESS_TOKEN, writeMode: mode, writableProjectGids: projects, writableFieldGids: fields }), mode };
}

export async function runWorkerOnce(opts: { workerId: string; maxJobs?: number; deadlineMs?: number }) {
  const started = Date.now();
  const deadline = started + (opts.deadlineMs ?? 50_000);
  const summary: Record<string, number> = {};
  const { client } = await buildAsanaClient();
  const repo = new PgAutomationRepo(getPool());

  while (Date.now() < deadline) {
    const jobs = await claimJobs(opts.workerId, Math.min(10, opts.maxJobs ?? 10));
    if (!jobs.length) break;
    await Promise.all(jobs.map(async (job) => {
      const status = await runJob(job, client, repo, deadline);
      summary[status] = (summary[status] ?? 0) + 1;
    }));
  }
  return { ms: Date.now() - started, summary };
}

async function runJob(job: Job, client: AsanaClient, repo: PgAutomationRepo, deadline: number): Promise<string> {
  try {
    switch (job.kind) {
      case "process_task": {
        const out = await processTask(job.task_gid!, {
          repo,
          asana: {
            getTask: async (gid) => {
              try {
                return await client.get<AsanaTask>(`/tasks/${gid}`, { opt_fields: TASK_OPT_FIELDS });
              } catch (e) {
                if (e instanceof AsanaApiError && e.status === 404) return null;
                throw e;
              }
            },
            updateTask: async (gid, data, projectGids) => {
              const res = await client.request<{ modified_at?: string }>("PUT", `/tasks/${gid}`, { body: data, query: { opt_fields: "modified_at" }, target: { projectGids, purpose: "standardize campaign task" } });
              return res.data;
            },
          },
        });
        if (out.kind === "waiting") {
          await rescheduleJob(job.id, "waiting", out.retryInSeconds, out.reason);
          return "waiting";
        }
        if (out.kind === "paused") {
          await rescheduleJob(job.id, "waiting", 300, "Automation paused");
          return "paused";
        }
        await finishJob(job.id, out.kind === "updated" || out.kind === "no_change" ? "succeeded" : "skipped", out, null);
        return out.kind;
      }
      case "sync_dropdown":
        await finishJob(job.id, "succeeded", await syncDropdown(String(job.payload.relationshipId), client), null);
        return "succeeded";
      case "sync_directory":
        await finishJob(job.id, "succeeded", await syncDirectory(String(job.payload.relationshipId), client), null);
        return "succeeded";
      case "poll_projects":
        await finishJob(job.id, "succeeded", await pollProjects(client), null);
        return "succeeded";
      case "reconcile":
        await finishJob(job.id, "succeeded", await reconcileAll(client), null);
        return "succeeded";
      case "discovery_scan": {
        // Long scans run in slices; progress is saved, so the next slice resumes where this stopped.
        const r = await runScanSlice(String(job.payload.scanId), deadline - 5_000);
        if (r === "paused") {
          await rescheduleJob(job.id, "queued", 2, null, undefined, { resetAttempts: true });
          return "scan_paused";
        }
        await finishJob(job.id, "succeeded", { scan: r }, null);
        return "succeeded";
      }
    }
  } catch (err) {
    const e = err as Error;
    const retryable = err instanceof AsanaApiError ? err.retryable : !(err instanceof AsanaWriteBlockedError);
    if (retryable && job.attempts < job.max_attempts) {
      // 1, 2, 4, 8, 16, 32, 60, 60 minutes: rides out an Asana outage of roughly three hours before dead-lettering.
      await rescheduleJob(job.id, "queued", jobBackoffSeconds(job.attempts), e.message);
      return "retry";
    }
    await finishJob(job.id, retryable ? "dead" : "failed", null, e.message);
    await repo.openReview({
      kind: "automation_failure",
      title: `${job.kind} failed${job.task_gid ? ` for task ${job.task_gid}` : ""}: ${e.message.slice(0, 140)}`,
      dedupeKey: `job-failure:${job.dedupe_key}`,
      payload: { jobId: job.id, kind: job.kind, error: e.message, attempts: job.attempts },
      taskGid: job.task_gid ?? undefined,
    });
    await writeAudit({ action: `job.${job.kind}.failed`, taskGid: job.task_gid ?? undefined, outcome: "error", error: e.message, jobId: job.id });
    await notify(`Automation failure: ${job.kind}${job.task_gid ? ` (task ${job.task_gid})` : ""}: ${e.message}`);
    return "failed";
  }
  return "unknown";
}

export function jobBackoffSeconds(attempt: number) {
  return Math.min(3600, 60 * 2 ** Math.max(0, attempt - 1));
}

// ---------------------------------------------------------------------------
// Dropdown sync
// ---------------------------------------------------------------------------
export async function syncDropdown(relationshipId: string, client: AsanaClient) {
  const rel = await q1<{ id: string; code: string; name: string; status: "pending_verification" | "active" | "inactive"; agency_id: string; environment: string; option_gid: string | null; option_id: string | null }>(
    `select r.id, r.client_code as code, r.official_name as name, r.status, r.agency_id, r.environment, o.enum_option_gid as option_gid, o.id as option_id
       from client_relationships r left join dropdown_options o on o.relationship_id = r.id where r.id = $1`, [relationshipId]);
  if (!rel) throw new Error(`Client ${relationshipId} not found`);
  const sf = await q1<{ id: string; field_gid: string; new_client_option_gid: string | null }>("select id, field_gid, new_client_option_gid from selection_fields where agency_id = $1 and environment = $2", [rel.agency_id, rel.environment]);
  if (!sf) return { skipped: "No selection field configured for this agency/environment" };
  const settings = await getSettings();
  const field = await client.get<AsanaCustomFieldDef>(`/custom_fields/${sf.field_gid}`, { opt_fields: "name,enum_options.name,enum_options.enabled" });
  const usedBy = (await q<{ project_gid: string }>("select p.project_gid from asana_projects p join asana_field_mappings m on m.project_id = p.id where m.role = 'client_selection' and m.field_gid = $1", [sf.field_gid])).map((r) => r.project_gid);
  const target = { projectGids: usedBy.length ? usedBy : ["(none)"], purpose: `dropdown option for ${rel.code}` };

  const plan = planDropdownSync({
    code: rel.code, officialName: rel.name, status: rel.status, mappedOptionGid: rel.option_gid, fieldOptions: field.enum_options ?? [],
    newClientOptionGid: sf.new_client_option_gid, capacity: settings.dropdown_capacity, labelTemplate: settings.naming.dropdown_template,
  });
  if (plan.capacityWarning) {
    await new PgAutomationRepo().openReview({ kind: "capacity_warning", title: `${field.name}: ${plan.capacityWarning}`, dedupeKey: `capacity:${sf.field_gid}`, payload: { fieldGid: sf.field_gid, total: field.enum_options?.length } });
  }
  const a = plan.action;
  switch (a.kind) {
    case "none":
      return a;
    case "adopt":
    case "create": {
      const gid = a.kind === "adopt" ? a.optionGid : (await client.createEnumOption(sf.field_gid, { name: a.label, insert_before: a.insertBefore }, target)).data.gid;
      await q("insert into dropdown_options (selection_field_id, relationship_id, enum_option_gid, label, enabled, last_synced_at) values ($1,$2,$3,$4,true,now())", [sf.id, rel.id, gid, a.label]);
      await writeAudit({ action: `dropdown.${a.kind}`, entityType: "client_relationship", entityId: rel.id, after: { optionGid: gid, label: a.label, fieldGid: sf.field_gid } });
      return { ...a, optionGid: gid };
    }
    case "update": {
      await client.updateEnumOption(sf.field_gid, a.optionGid, { name: a.name, enabled: a.enabled }, target);
      await q("update dropdown_options set label = $2, enabled = coalesce($3, enabled), last_synced_at = now() where enum_option_gid = $1", [a.optionGid, a.label, a.enabled ?? null]);
      await writeAudit({ action: "dropdown.update", entityType: "client_relationship", entityId: rel.id, after: a });
      return a;
    }
    case "blocked":
    case "conflict":
      await new PgAutomationRepo().openReview({ kind: a.kind === "blocked" ? "capacity_warning" : "sync_conflict", title: `${rel.code}: ${a.reason}`, dedupeKey: `dropdown:${rel.id}`, payload: { relationshipId: rel.id, fieldGid: sf.field_gid, reason: a.reason }, relationshipId: rel.id });
      return a;
  }
}

// ---------------------------------------------------------------------------
// Directory sync (one Master Client Directory task per relationship)
// ---------------------------------------------------------------------------
/** Test clients sync to a test directory project, production clients to the production one. Never mixed. */
async function directoryConfig(environment: string) {
  const [cfg] = (await q<{ id: string; validated: boolean }>("select id, config_validated_at is not null as validated from asana_projects where role = 'client_directory' and environment = $1 and approved_at is not null limit 1", [environment]));
  if (!cfg) return null;
  // A mapping changed since the last Validate: wait (the job retries) instead of writing with an unchecked mapping.
  if (!cfg.validated) throw new Error(`The ${environment} directory mappings changed and need "Validate configuration" before records can sync`);
  const [full] = await loadProjectConfigs(getPool(), (await q<{ project_gid: string }>("select project_gid from asana_projects where id = $1", [cfg.id])).map((r) => r.project_gid));
  const maps = await q<{ role: string; field_gid: string; option_map: Record<string, string> }>("select role, field_gid, option_map from asana_field_mappings where project_id = $1", [cfg.id]);
  return { projectGid: full.projectGid, maps: Object.fromEntries(maps.map((m) => [m.role, m])) as Record<string, { field_gid: string; option_map: Record<string, string> }> };
}

const STATUS_KEY = { pending_verification: "pending_verification", active: "active", inactive: "inactive" } as const;

export async function syncDirectory(relationshipId: string, client: AsanaClient) {
  const env = await q1<{ environment: string }>("select environment from client_relationships where id = $1", [relationshipId]);
  if (!env) throw new Error(`Client ${relationshipId} not found`);
  const dir = await directoryConfig(env.environment);
  if (!dir) return { skipped: `No approved ${env.environment} directory project configured` };
  const r = await q1<{ id: string; code: string; name: string; status: keyof typeof STATUS_KEY; prefix: string; date_added: string; website: string | null; street: string | null; city: string | null; state: string | null; dealer_group: string | null; sales_rep: string | null; aliases: string | null; task_gid: string | null; last_pushed_hash: string | null; snapshot: Record<string, string | null> | null }>(
    `select r.id, r.client_code as code, r.official_name as name, r.status, a.code_prefix as prefix, to_char(r.date_added, 'YYYY-MM-DD') as date_added,
            e.website_domain as website, e.street, e.city, e.state, r.sales_rep_asana_gid as sales_rep,
            (select g.name from business_entities g where g.id = e.parent_entity_id) as dealer_group,
            (select string_agg(alias, '; ' order by alias) from client_aliases al where al.entity_id = r.entity_id and al.alias <> r.official_name) as aliases,
            d.task_gid, d.last_pushed_hash, d.last_remote_snapshot as snapshot
       from client_relationships r join agencies a on a.id = r.agency_id join business_entities e on e.id = r.entity_id
       left join asana_directory_records d on d.relationship_id = r.id where r.id = $1`, [relationshipId]);
  if (!r) throw new Error(`Client ${relationshipId} not found`);

  const m = dir.maps;
  const fields: Record<string, unknown> = {};
  const pushed: Record<string, string | null> = { name: r.name };
  const setText = (role: string, v: string | null) => { if (m[role]) { fields[m[role].field_gid] = v ?? ""; pushed[role] = v ?? ""; } };
  const setEnum = (role: string, key: string) => { const opt = m[role]?.option_map?.[key]; if (m[role] && opt) { fields[m[role].field_gid] = opt; pushed[role] = opt; } };
  setText("directory_client_code", r.code);
  setEnum("directory_agency", r.prefix);
  setEnum("directory_status", STATUS_KEY[r.status]);
  setText("directory_website", r.website);
  setText("directory_street", r.street);
  setText("directory_city", r.city);
  setText("directory_state", r.state);
  setText("directory_dealer_group", r.dealer_group);
  setText("directory_aliases", r.aliases);
  if (m.directory_date_added) fields[m.directory_date_added.field_gid] = { date: r.date_added };
  if (m.directory_sales_rep && r.sales_rep) fields[m.directory_sales_rep.field_gid] = [r.sales_rep];
  const target = { projectGids: [dir.projectGid], purpose: `directory record for ${r.code}` };

  if (!r.task_gid) {
    // Crash recovery: adopt an existing directory task that already carries this code.
    let existing: string | null = null;
    if (m.directory_client_code) {
      for await (const { item } of client.paginate<AsanaTask>(`/projects/${dir.projectGid}/tasks`, { opt_fields: "custom_fields.text_value" })) {
        if (item.custom_fields?.some((c) => c.gid === m.directory_client_code.field_gid && c.text_value === r.code)) { existing = item.gid; break; }
      }
    }
    const gid = existing ?? (await client.createTask({ projects: [dir.projectGid], name: r.name, custom_fields: fields }, target)).data.gid;
    await q("insert into asana_directory_records (relationship_id, directory_project_gid, task_gid, last_remote_snapshot, last_synced_at) values ($1,$2,$3,$4,now()) on conflict (relationship_id) do nothing", [r.id, dir.projectGid, gid, JSON.stringify(pushed)]);
    await writeAudit({ action: existing ? "directory.adopted" : "directory.created", entityType: "client_relationship", entityId: r.id, after: { taskGid: gid, ...pushed } });
    return { created: !existing, taskGid: gid };
  }

  // Update: refuse to overwrite values someone changed in Asana since our last push.
  const remote = await client.get<AsanaTask>(`/tasks/${r.task_gid}`, { opt_fields: "name,custom_fields.text_value,custom_fields.enum_value" });
  const remoteVals: Record<string, string | null> = { name: remote.name };
  for (const [role, mm] of Object.entries(m)) {
    const cf = remote.custom_fields?.find((c) => c.gid === mm.field_gid);
    if (cf) remoteVals[role] = cf.enum_value?.gid ?? cf.text_value ?? null;
  }
  const last = r.snapshot ?? {};
  const conflicts = Object.keys(pushed).filter((k) => k in last && (remoteVals[k] ?? "") !== (last[k] ?? "") && (remoteVals[k] ?? "") !== (pushed[k] ?? ""));
  if (conflicts.length) {
    await new PgAutomationRepo().openReview({ kind: "sync_conflict", title: `${r.code}: ${conflicts.join(", ")} edited in Asana and in the registry`, dedupeKey: `directory-conflict:${r.id}`, payload: { relationshipId: r.id, taskGid: r.task_gid, fields: conflicts, asana: remoteVals, registry: pushed, lastSynced: last }, relationshipId: r.id });
    return { conflicts };
  }
  const changed: Record<string, unknown> = {};
  for (const [gid, v] of Object.entries(fields)) {
    const role = Object.keys(m).find((k) => m[k].field_gid === gid)!;
    if (typeof v === "string" && (remoteVals[role] ?? "") === v) continue;
    changed[gid] = v;
  }
  const data: Record<string, unknown> = {};
  if (remote.name !== r.name) data.name = r.name;
  if (Object.keys(changed).length) data.custom_fields = changed;
  if (Object.keys(data).length) await client.updateTask(r.task_gid, data, target);
  await q("update asana_directory_records set last_remote_snapshot = $2, last_synced_at = now() where relationship_id = $1", [r.id, JSON.stringify(pushed)]);
  if (Object.keys(data).length) await writeAudit({ action: "directory.updated", entityType: "client_relationship", entityId: r.id, before: remoteVals, after: pushed });
  return { updated: Object.keys(data).length > 0 };
}

// ---------------------------------------------------------------------------
// Polling fallback: webhooks are at-most-once, so sweep recently modified tasks.
// ---------------------------------------------------------------------------
export async function pollProjects(client: AsanaClient) {
  const projects = await q<{ project_gid: string }>("select project_gid from asana_projects where automation_enabled");
  const last = await q1<{ cursor: { since: string } | null }>("select cursor from sync_runs where kind = 'poll_projects' and ok order by id desc limit 1");
  const since = last?.cursor?.since ?? new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const runStarted = new Date(Date.now() - 2 * 60 * 1000).toISOString(); // overlap to avoid gaps
  let enqueued = 0;
  for (const p of projects) {
    for await (const { item } of client.paginate<{ gid: string; parent: unknown }>("/tasks", { project: p.project_gid, modified_since: since, opt_fields: "parent" })) {
      if (item.parent) continue;
      if (await enqueue("process_task", `process_task:${item.gid}`, { taskGid: item.gid, projectGid: p.project_gid })) enqueued++;
    }
  }
  await q("insert into sync_runs (kind, finished_at, ok, summary, cursor) values ('poll_projects', now(), true, $1, $2)", [JSON.stringify({ projects: projects.length, enqueued }), JSON.stringify({ since: runStarted })]);
  return { projects: projects.length, enqueued, since };
}

// ---------------------------------------------------------------------------
// Reconciliation: report every difference as a review item, never auto-fix.
// ---------------------------------------------------------------------------
export async function reconcileAll(client: AsanaClient) {
  const db = await q<DbClient & { agency_id: string; environment: string }>(
    `select r.id as "relationshipId", r.client_code as code, r.official_name as "officialName", r.status, d.task_gid as "directoryTaskGid",
            o.enum_option_gid as "optionGid", d.last_remote_snapshot as "lastPushed", r.agency_id, r.environment,
            json_build_object('directory_website', e.website_domain, 'directory_street', e.street, 'directory_city', e.city, 'directory_state', e.state,
                              'directory_dealer_group', (select g.name from business_entities g where g.id = e.parent_entity_id)) as expected
       from client_relationships r join business_entities e on e.id = r.entity_id
       left join asana_directory_records d on d.relationship_id = r.id left join dropdown_options o on o.relationship_id = r.id`);
  const repo = new PgAutomationRepo();
  const diffs = [];
  for (const environment of ["test", "production"]) {
    const dir = await directoryConfig(environment);
    if (!dir) continue;
    const tasks: DirectoryTask[] = [];
    const codeGid = dir.maps.directory_client_code?.field_gid;
    const statusGid = dir.maps.directory_status?.field_gid;
    const textRoles = ["directory_website", "directory_street", "directory_city", "directory_state", "directory_dealer_group"].filter((r) => dir.maps[r]);
    for await (const { item } of client.paginate<AsanaTask>(`/projects/${dir.projectGid}/tasks`, { opt_fields: "name,custom_fields.text_value,custom_fields.enum_value.name" })) {
      const values: Record<string, string | null> = { client_code: item.custom_fields?.find((c) => c.gid === codeGid)?.text_value ?? null, status: item.custom_fields?.find((c) => c.gid === statusGid)?.enum_value?.name ?? null };
      for (const role of textRoles) values[role] = item.custom_fields?.find((c) => c.gid === dir.maps[role].field_gid)?.text_value ?? null;
      tasks.push({ gid: item.gid, name: item.name, values });
    }
    diffs.push(...diffDirectory(db.filter((c) => c.environment === environment), tasks));
  }
  const fields = await q<{ id: string; field_gid: string; agency_id: string; environment: string }>("select id, field_gid, agency_id, environment from selection_fields");
  for (const f of fields) {
    const def = await client.get<AsanaCustomFieldDef>(`/custom_fields/${f.field_gid}`, { opt_fields: "enum_options.name,enum_options.enabled" });
    diffs.push(...diffDropdown(db.filter((c) => c.agency_id === f.agency_id && c.environment === f.environment), def.enum_options ?? []));
  }
  for (const d of diffs) {
    const key = `reconcile:${d.type}:${d.type === "directory_value_differs" ? `${d.field}:` : ""}${"relationshipId" in d ? d.relationshipId : "optionGid" in d ? d.optionGid : "taskGid" in d ? d.taskGid : d.code}`;
    await repo.openReview({ kind: "sync_conflict", title: describeDifference(d), dedupeKey: key, payload: d as unknown as Record<string, unknown>, relationshipId: "relationshipId" in d ? d.relationshipId : undefined });
  }
  await q("insert into sync_runs (kind, finished_at, ok, summary) values ('reconcile', now(), true, $1)", [JSON.stringify({ differences: diffs.length })]);
  return { differences: diffs.length };
}

/** Schedules the recurring jobs; called by the cron endpoint each run. */
export async function scheduleRecurring() {
  const s = await getSettings();
  const lastRecon = await q1<{ started_at: string }>("select started_at from sync_runs where kind = 'reconcile' order by id desc limit 1");
  if (!lastRecon || Date.now() - new Date(lastRecon.started_at).getTime() > s.reconciliation.interval_minutes * 60_000) {
    await enqueue("reconcile", "reconcile");
  }
  await enqueue("poll_projects", "poll_projects");
}

export async function notify(text: string) {
  const url = serverEnv().NOTIFY_WEBHOOK_URL;
  if (!url) return;
  try {
    await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
  } catch {
    /* notifications are best-effort */
  }
}
