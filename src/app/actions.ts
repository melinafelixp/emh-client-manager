"use server";

import { revalidatePath } from "next/cache";
import { redirect, unstable_rethrow } from "next/navigation";
import { headers } from "next/headers";
import { recordError } from "@/lib/errors/record";
import { ensureSchema } from "@/lib/db/ensureSchema";
import { ROLE_LABELS, ROLE_TYPES } from "@/lib/fieldRoles";
import { requireUser } from "@/lib/auth";
import { q, q1, tx } from "@/lib/db/pool";
import { writeAudit } from "@/lib/db/audit";
import { enqueue, retryJob } from "@/lib/db/queue";
import { getSettings, setSetting, type AppSettings } from "@/lib/db/settings";
import { addAlias, createClient, setDealerGroup, decideRegistration, renameClient, setClientStatus } from "@/lib/services/clients";
import { buildCandidateGroups, cacheProjectFields, refreshWorkspaceCatalogue, startScan } from "@/lib/services/discovery";
import { isNewClientOptionLabel } from "@/lib/naming";
import { WRITE_MODES, type WriteMode } from "@/lib/env";

const s = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === "string" ? v.trim() : "";
};

// ---------------------------------------------------------------- error handling
// Any failure inside an action sends the user back to the page they were on with a
// readable message (shown by <ActionError/>) instead of Next's generic error page.
function friendlyMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const code = (e as { code?: string } | null)?.code;
  if (code === "23505") return "That value already exists (duplicate). Nothing was changed.";
  if (code === "23514") return "That change breaks a safety rule in the database. " + raw;
  if (code === "23503") return "That refers to a record that does not exist.";
  return raw.slice(0, 300) || "Something went wrong.";
}

async function backTo(param: "error" | "saved", message: string): Promise<never> {
  const h = await headers();
  let path = "/";
  try {
    const ref = new URL(h.get("referer") ?? "/", "http://x");
    ref.searchParams.delete("error");
    ref.searchParams.delete("saved");
    ref.searchParams.set(param, message);
    path = ref.pathname + ref.search;
  } catch {
    path = `/?${param}=${encodeURIComponent(message)}`;
  }
  redirect(path);
}

/** Runs an action. Failures come back as a red banner; a returned string comes back as a green "Saved" banner. */
async function guard(run: () => Promise<unknown>): Promise<void> {
  let message: string | null = null;
  let success: string | null = null;
  try {
    const r = await run();
    if (typeof r === "string") success = r;
  } catch (e) {
    unstable_rethrow(e); // let redirect()/notFound() through
    console.error("[action]", e);
    await recordError(e, { kind: "action/handled" });
    message = friendlyMessage(e);
  }
  if (message !== null) await backTo("error", message);
  if (success !== null) await backTo("saved", success);
}

// Accepts JSON pasted from chat/docs: curly quotes, backticks, code fences, trailing commas.
function parseOptionMap(raw: string): Record<string, string> {
  const cleaned = raw
    .replace(/```[a-z]*/gi, "")
    .replace(/`/g, "")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/\u00A0/g, " ")
    .replace(/,\s*}/g, "}")
    .trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error('The option map is not valid JSON. It should look like {"key":"1234567890"} with straight double quotes. Nothing was saved.');
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("The option map must be a { } object. Nothing was saved.");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    const gid = String(v ?? "").trim();
    if (!/^\d+$/.test(gid)) throw new Error(`The option map value for "${k}" should be an Asana option ID (digits only), got "${gid.slice(0, 40)}". Nothing was saved.`);
    out[k.trim()] = gid;
  }
  return out;
}

// ---------------------------------------------------------------- automation switches
async function setPausedImpl(fd: FormData) {
  const u = await requireUser("admin");
  await setSetting("automation_paused", s(fd, "paused") === "true", u.id);
  if (s(fd, "paused") !== "true") {
    // Resume: anything held back by the pause runs now instead of at its next 5-minute check.
    await q("update processing_jobs set run_after = now() where status = 'waiting' and last_error = 'Automation paused'");
  }
  revalidatePath("/", "layout");
}

async function setWriteModeImpl(fd: FormData) {
  const u = await requireUser("owner");
  const mode = s(fd, "mode") as WriteMode;
  if (!WRITE_MODES.includes(mode)) throw new Error("Invalid mode");
  await setSetting("asana_write_mode", mode, u.id);
  revalidatePath("/settings");
}

async function saveSettingsJsonImpl(fd: FormData) {
  const u = await requireUser("admin");
  const key = s(fd, "key") as keyof AppSettings;
  if (!["naming", "reconciliation", "dropdown_capacity", "notifications"].includes(key)) throw new Error("This setting cannot be edited here");
  const current = (await getSettings())[key] as Record<string, unknown>;
  const next: Record<string, unknown> = { ...current };
  for (const [k, v] of fd.entries()) {
    if (!k.startsWith("v.") || typeof v !== "string") continue;
    const field = k.slice(2);
    const before = current[field];
    next[field] = typeof before === "number" ? Number(v) : typeof before === "boolean" ? v === "true" : Array.isArray(before) ? v.split(",").map((x) => x.trim()).filter(Boolean) : v;
  }
  if (key === "naming" && !String(next.task_template).includes("{code}")) throw new Error("The task template must include {code}");
  if (key === "dropdown_capacity" && !(Number(next.warn_at) < Number(next.block_at) && Number(next.block_at) <= Number(next.limit))) throw new Error("Capacity thresholds must satisfy warn < block <= limit");
  await setSetting(key, next, u.id);
  revalidatePath("/settings");
}

async function unlockProductionSequenceImpl(fd: FormData) {
  const u = await requireUser("owner");
  const id = s(fd, "id");
  const seq = await q1<{ display_prefix: string }>("select display_prefix from code_sequences where id = $1 and environment = 'production'", [id]);
  if (!seq) throw new Error("Sequence not found");
  if (s(fd, "confirm") !== seq.display_prefix) throw new Error(`Type ${seq.display_prefix} to confirm`);
  await q("update code_sequences set production_unlocked = true where id = $1", [id]);
  await writeAudit({ actorType: "user", actorId: u.id, action: "sequence.unlocked", entityType: "code_sequence", entityId: id, after: { prefix: seq.display_prefix } });
  revalidatePath("/settings");
}

async function setUserRoleImpl(fd: FormData) {
  const u = await requireUser("owner");
  const id = s(fd, "id");
  if (id === u.id) throw new Error("You cannot change your own role");
  await q("update app_users set role = $2, active = $3 where id = $1", [id, s(fd, "role"), s(fd, "active") !== "false"]);
  await writeAudit({ actorType: "user", actorId: u.id, action: "user.updated", entityType: "app_user", entityId: id, after: { role: s(fd, "role"), active: s(fd, "active") } });
  revalidatePath("/settings");
}

async function addUserImpl(fd: FormData) {
  const u = await requireUser("owner");
  const id = s(fd, "id");
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Paste the user's Supabase Auth user ID");
  await q("insert into app_users (id, email, role) values ($1,$2,$3) on conflict (id) do update set email = excluded.email, role = excluded.role, active = true", [id, s(fd, "email"), s(fd, "role") || "viewer"]);
  await writeAudit({ actorType: "user", actorId: u.id, action: "user.added", entityType: "app_user", entityId: id, after: { email: s(fd, "email"), role: s(fd, "role") } });
  revalidatePath("/settings");
}

// ---------------------------------------------------------------- jobs
async function retryAllFailedImpl() {
  const u = await requireUser("admin");
  const jobs = await q<{ id: number; dedupe_key: string }>(
    "update processing_jobs set status = 'queued', attempts = 0, run_after = now(), last_error = null where status in ('failed','dead') returning id, dedupe_key",
  );
  if (jobs.length) {
    await q(
      "update review_items set status = 'resolved', resolved_by = $2, resolved_at = now(), resolution = $3 where status = 'open' and kind = 'automation_failure' and dedupe_key = any($1)",
      [jobs.map((j) => `job-failure:${j.dedupe_key}`), u.id, JSON.stringify({ note: "Retried after a configuration fix" })],
    );
  }
  await writeAudit({ actorType: "user", actorId: u.id, action: "job.retry_all", after: { count: jobs.length } });
  revalidatePath("/activity");
  revalidatePath("/review");
  return jobs.length ? `${jobs.length} failed job(s) queued again. They run within about a minute.` : "There were no failed jobs to retry.";
}

async function retryJobActionImpl(fd: FormData) {
  const u = await requireUser("admin");
  await retryJob(Number(s(fd, "id")));
  await writeAudit({ actorType: "user", actorId: u.id, action: "job.retry", entityType: "job", entityId: s(fd, "id") });
  revalidatePath("/activity");
}

async function reprocessTaskImpl(fd: FormData) {
  const u = await requireUser("admin");
  const gid = s(fd, "task");
  if (!/^\d+$/.test(gid)) throw new Error("Enter a task GID");
  await enqueue("process_task", `process_task:${gid}`, { taskGid: gid });
  await writeAudit({ actorType: "user", actorId: u.id, action: "task.reprocess_requested", taskGid: gid });
  revalidatePath("/activity");
}

async function runReconcileNowImpl() {
  const u = await requireUser("admin");
  await enqueue("reconcile", "reconcile");
  await writeAudit({ actorType: "user", actorId: u.id, action: "reconcile.requested" });
  revalidatePath("/");
}

// ---------------------------------------------------------------- projects
async function refreshCatalogueImpl() {
  const u = await requireUser("admin");
  await refreshWorkspaceCatalogue(u.id);
  revalidatePath("/projects");
}

async function loadProjectFieldsImpl(fd: FormData) {
  await requireUser("admin");
  await cacheProjectFields(s(fd, "project_gid"));
  revalidatePath(`/projects/${s(fd, "id")}`);
}

async function saveProjectImpl(fd: FormData) {
  const u = await requireUser("admin");
  const id = s(fd, "id");
  const agency = s(fd, "agency") || null;
  let eligibility: unknown;
  try {
    eligibility = JSON.parse(s(fd, "eligibility"));
  } catch {
    throw new Error("Eligibility rules must be valid JSON");
  }
  await tx(async (db) => {
    const before = await q1("select agency_id, role, environment, product_label, naming_template, suffix_enabled, eligibility, discovery_enabled from asana_projects where id = $1", [id], db);
    await q(
      `update asana_projects set agency_id = (select id from agencies where code_prefix = $2), role = $3, environment = $4, product_label = nullif($5,''),
              naming_template = nullif($6,''), suffix_enabled = $7, suffix_field_role = nullif($8,'')::field_role, eligibility = $9, discovery_enabled = $10,
              config_validated_at = null, approved_at = case when automation_enabled then approved_at else null end
        where id = $1`,
      [id, agency, s(fd, "role"), s(fd, "environment"), s(fd, "product_label"), s(fd, "naming_template"), s(fd, "suffix_enabled") === "true", s(fd, "suffix_field_role"), JSON.stringify(eligibility), s(fd, "discovery_enabled") === "true"],
      db,
    );
    await writeAudit({ actorType: "user", actorId: u.id, action: "project.updated", entityType: "asana_project", entityId: id, before, after: Object.fromEntries(fd.entries()) }, db);
  });
  revalidatePath(`/projects/${id}`);
  return "Project settings saved.";
}

async function saveMappingImpl(fd: FormData) {
  const u = await requireUser("admin");
  const id = s(fd, "id");
  const role = s(fd, "role");
  const gid = s(fd, "field_gid");
  const rawMap = s(fd, "option_map");
  if (!gid && rawMap) throw new Error("Pick the Asana field in the dropdown first (it says \"Not mapped\"), then click Save. Nothing was saved.");
  let savedName = "";
  await tx(async (db) => {
    if (!gid) {
      await q("delete from asana_field_mappings where project_id = $1 and role = $2", [id, role], db);
    } else {
      const f = await q1<{ name: string; resource_subtype: string }>("select name, resource_subtype from asana_custom_fields where field_gid = $1", [gid], db);
      if (!f) throw new Error("That Asana field isn't loaded yet. Click \"Load fields from Asana\" at the top of this page, then save again. Nothing was saved.");
      await ensureSchema();
      const proj = await q1<{ field_gids: string[] | null }>("select field_gids from asana_projects where id = $1", [id], db);
      if (!proj?.field_gids?.length) throw new Error("Click \"Load fields from Asana\" at the top of this page first, then save again. Nothing was saved.");
      if (!proj.field_gids.includes(gid)) throw new Error(`"${f.name}" is not a field on this Asana project. Pick a field from this project. Nothing was saved.`);
      const want = ROLE_TYPES[role];
      if (want && f.resource_subtype !== want) throw new Error(`${ROLE_LABELS[role] ?? role} needs a ${want} field, but "${f.name}" is ${f.resource_subtype}. Nothing was saved.`);
      savedName = f.name;
      let optionMap: Record<string, string> = {};
      const raw = s(fd, "option_map");
      if (raw) {
        optionMap = parseOptionMap(raw);
        const opts = await q1<{ enum_options: { gid: string; name: string }[] }>("select enum_options from asana_custom_fields where field_gid = $1", [gid], db);
        const valid = new Set((opts?.enum_options ?? []).map((o) => o.gid));
        const bad = Object.entries(optionMap).filter(([, v]) => !valid.has(v));
        if (bad.length) throw new Error(`These IDs are not options of the chosen field: ${bad.map(([k, v]) => `${k}=${v}`).join(", ")}. Check the "Options:" list under the row. Nothing was saved.`);
      }
      await q(
        `insert into asana_field_mappings (project_id, role, field_gid, field_name, resource_subtype, option_map) values ($1,$2,$3,$4,$5,$6)
         on conflict (project_id, role) do update set field_gid = excluded.field_gid, field_name = excluded.field_name, resource_subtype = excluded.resource_subtype, option_map = excluded.option_map`,
        [id, role, gid, f?.name ?? null, f?.resource_subtype ?? null, JSON.stringify(optionMap)],
        db,
      );
    }
    await q("update asana_projects set config_validated_at = null where id = $1", [id], db);
    await writeAudit({ actorType: "user", actorId: u.id, action: "project.mapping_saved", entityType: "asana_project", entityId: id, after: { role, gid } }, db);
  });
  revalidatePath(`/projects/${id}`);
  return gid ? `${role.replace(/_/g, " ")} is now mapped to "${savedName}".` : `${role.replace(/_/g, " ")} is now unmapped.`;
}

const REQUIRED_INTAKE = ["client_selection", "client_code", "official_client_name", "campaign_month", "client_verification", "new_client_name"];
const VERIFICATION_KEYS = ["pending_verification", "verified", "potential_duplicate", "automation_error"];

async function validateProjectImpl(fd: FormData) {
  const u = await requireUser("admin");
  const id = s(fd, "id");
  const p = await q1<{ role: string; agency_id: string | null; environment: string; project_gid: string }>("select role, agency_id, environment, project_gid from asana_projects where id = $1", [id]);
  if (!p) throw new Error("Project not found");
  const maps = await q<{ role: string; field_gid: string; resource_subtype: string | null; option_map: Record<string, string> }>("select role, field_gid, resource_subtype, option_map from asana_field_mappings where project_id = $1", [id]);
  const by = Object.fromEntries(maps.map((m) => [m.role, m]));
  const problems: string[] = [];
  if (p.role !== "client_directory") {
    if (!p.agency_id) problems.push("Choose an agency");
    for (const r of REQUIRED_INTAKE) if (!by[r]) problems.push(`Map the ${r.replace(/_/g, " ")} field`);
    if (by.client_selection) {
      const sf = await q1<{ agency_id: string; environment: string; new_client_option_gid: string | null }>("select agency_id, environment, new_client_option_gid from selection_fields where field_gid = $1", [by.client_selection.field_gid]);
      if (!sf) problems.push("Register the client selection field under Settings > Selection dropdowns");
      else {
        if (sf.agency_id !== p.agency_id) problems.push("The selection field belongs to a different agency");
        if (sf.environment !== p.environment) problems.push(`The selection field is a ${sf.environment} field but this project is ${p.environment}`);
        if (!sf.new_client_option_gid) problems.push('The selection field has no "New Client / Not Listed" option recorded');
      }
    }
    if (by.client_verification) for (const k of VERIFICATION_KEYS) if (!by.client_verification.option_map?.[k]) problems.push(`Client Verification option map is missing "${k}"`);
    if (by.agency && p.agency_id) {
      const prefix = (await q1<{ code_prefix: string }>("select code_prefix from agencies where id = $1", [p.agency_id]))!.code_prefix;
      if (!by.agency.option_map?.[prefix]) problems.push(`Agency option map is missing ${prefix}`);
    }
    const types: Record<string, string> = { client_selection: "enum", client_code: "text", official_client_name: "text", campaign_month: "date", client_verification: "enum", agency: "enum", client_record: "reference" };
    for (const [role, t] of Object.entries(types)) if (by[role]?.resource_subtype && by[role].resource_subtype !== t) problems.push(`${role} should be ${t} but is ${by[role].resource_subtype}`);
  } else {
    for (const r of ["directory_client_code", "directory_status", "directory_agency"]) if (!by[r]) problems.push(`Map the ${r.replace(/_/g, " ")} field`);
  }
  // Re-read the project's fields from Asana (read-only) and check every mapping against them.
  let live: { gid: string; name: string; resource_subtype: string; enum_options?: { gid: string }[] }[] = [];
  try {
    live = await cacheProjectFields(p.project_gid);
  } catch (e) {
    problems.push(`Could not read this project's fields from Asana: ${(e as Error).message}`);
  }
  if (live.length) {
    const byGid = new Map(live.map((f) => [f.gid, f]));
    for (const m of maps) {
      const label = ROLE_LABELS[m.role] ?? m.role;
      const f = byGid.get(m.field_gid);
      if (!f) { problems.push(`${label} is mapped to a field that is not on this Asana project`); continue; }
      const want = ROLE_TYPES[m.role];
      if (want && f.resource_subtype !== want) problems.push(`${label} needs a ${want} field, but "${f.name}" is ${f.resource_subtype}`);
      const opts = new Set((f.enum_options ?? []).map((o) => o.gid));
      for (const [k, v] of Object.entries(m.option_map ?? {})) if (!opts.has(v)) problems.push(`${label}: option ID for "${k}" (${v}) is not an option of "${f.name}"`);
    }
  }
  if (p.role === "client_directory" && by.directory_status) for (const k of ["pending_verification", "active", "inactive"]) if (!by.directory_status.option_map?.[k]) problems.push(`Client Status option map is missing "${k}"`);
  if (p.role === "client_directory" && by.directory_agency && !Object.keys(by.directory_agency.option_map ?? {}).length) problems.push("Agency option map is empty");
  const ok = problems.length === 0;
  await q("update asana_projects set config_validated_at = case when $2 then now() else null end where id = $1", [id, ok]);
  await writeAudit({ actorType: "user", actorId: u.id, action: "project.validated", entityType: "asana_project", entityId: id, outcome: ok ? "ok" : "error", after: { problems } });
  redirect(`/projects/${id}?${ok ? "validated=1" : `problems=${encodeURIComponent(JSON.stringify(problems))}`}`);
}

async function approveProjectImpl(fd: FormData) {
  const u = await requireUser("owner");
  const id = s(fd, "id");
  const row = await q1("update asana_projects set approved_by = $2, approved_at = now() where id = $1 and config_validated_at is not null returning id", [id, u.id]);
  if (!row) throw new Error("Validate the configuration first");
  await writeAudit({ actorType: "user", actorId: u.id, action: "project.approved", entityType: "asana_project", entityId: id });
  revalidatePath(`/projects/${id}`);
}

async function setAutomationImpl(fd: FormData) {
  const u = await requireUser("owner");
  const id = s(fd, "id");
  const on = s(fd, "on") === "true";
  // Enabling stamps created_after so tasks that existed before are never auto-processed.
  await q(
    `update asana_projects set automation_enabled = $2,
            eligibility = case when $2 and (eligibility->>'created_after') is null then jsonb_set(eligibility, '{created_after}', to_jsonb(now()::text)) else eligibility end
      where id = $1`,
    [id, on],
  );
  await writeAudit({ actorType: "user", actorId: u.id, action: on ? "project.automation_enabled" : "project.automation_disabled", entityType: "asana_project", entityId: id });
  revalidatePath(`/projects/${id}`);
  revalidatePath("/projects");
}

async function registerSelectionFieldImpl(fd: FormData) {
  const u = await requireUser("admin");
  const gid = s(fd, "field_gid");
  const f = await q1<{ name: string; enum_options: { gid: string; name: string; enabled: boolean }[]; resource_subtype: string }>("select name, enum_options, resource_subtype from asana_custom_fields where field_gid = $1", [gid]);
  if (!f) throw new Error("Load the field from a project first (Project > Load fields from Asana)");
  if (f.resource_subtype !== "enum") throw new Error("Selection fields must be single-select");
  const nc = f.enum_options.find((o) => isNewClientOptionLabel(o.name));
  await q(
    `insert into selection_fields (agency_id, environment, field_gid, field_name, new_client_option_gid)
     select id, $2, $3, $4, $5 from agencies where code_prefix = $1
     on conflict (field_gid) do update set field_name = excluded.field_name, new_client_option_gid = excluded.new_client_option_gid`,
    [s(fd, "agency"), s(fd, "environment"), gid, f.name, nc?.gid ?? null],
  );
  await writeAudit({ actorType: "user", actorId: u.id, action: "selection_field.registered", entityType: "selection_field", entityId: gid, after: { agency: s(fd, "agency"), environment: s(fd, "environment") } });
  revalidatePath("/settings");
}

// ---------------------------------------------------------------- discovery & candidate review
async function startScanActionImpl(fd: FormData) {
  const u = await requireUser("reviewer");
  const id = await startScan({ projectGids: fd.getAll("projects").map(String), dateFrom: s(fd, "from"), dateTo: s(fd, "to"), includeCompleted: s(fd, "completed") !== "false" }, u.id);
  redirect(`/discovery/${id}`);
}

async function cancelScanImpl(fd: FormData) {
  await requireUser("reviewer");
  await q("update discovery_scans set status = 'cancelled' where id = $1 and status in ('queued','running','paused')", [s(fd, "id")]);
  revalidatePath(`/discovery/${s(fd, "id")}`);
}

async function resumeScanImpl(fd: FormData) {
  await requireUser("reviewer");
  await q("update discovery_scans set status = 'queued' where id = $1 and status in ('failed','cancelled','paused')", [s(fd, "id")]);
  await enqueue("discovery_scan", `discovery_scan:${s(fd, "id")}`, { payload: { scanId: s(fd, "id") } });
  revalidatePath(`/discovery/${s(fd, "id")}`);
}

async function rebuildGroupsImpl(fd: FormData) {
  await requireUser("reviewer");
  await buildCandidateGroups(s(fd, "id"));
  revalidatePath(`/discovery/${s(fd, "id")}`);
}

async function groupAudit(userId: string, action: string, groupId: string, after: unknown) {
  await writeAudit({ actorType: "user", actorId: userId, action: `candidate.${action}`, entityType: "candidate_group", entityId: groupId, after });
}

async function updateGroupImpl(fd: FormData) {
  const u = await requireUser("reviewer");
  const id = s(fd, "id");
  const op = s(fd, "op");
  const scan = s(fd, "scan");
  switch (op) {
    case "approve":
    case "reject":
      await q("update candidate_groups set status = $2, proposed_name = coalesce(nullif($3,''), proposed_name), reviewed_by = $4, reviewed_at = now() where id = $1 and status in ('proposed','approved','rejected')", [id, op === "approve" ? "approved" : "rejected", s(fd, "name"), u.id]);
      break;
    case "reopen":
      await q("update candidate_groups set status = 'proposed', reviewed_by = null, reviewed_at = null where id = $1 and status in ('approved','rejected')", [id]);
      break;
    case "rename":
      await q("update candidate_groups set proposed_name = $2 where id = $1 and status <> 'registered'", [id, s(fd, "name")]);
      break;
    case "agency":
      await q("update candidate_groups set proposed_agency_id = (select id from agencies where code_prefix = $2) where id = $1 and status <> 'registered'", [id, s(fd, "agency")]);
      break;
    case "alias":
      await q("update candidate_groups set aliases = array(select distinct unnest(aliases || $2::text)) where id = $1", [id, s(fd, "alias")]);
      break;
    case "assign_existing": {
      const rel = await q1<{ id: string }>("select id from client_relationships where client_code = $1", [s(fd, "code").toUpperCase()]);
      if (!rel) throw new Error("No client with that code");
      await q("update candidate_groups set matched_relationship_id = $2 where id = $1", [id, rel.id]);
      break;
    }
    case "split": {
      // Move one task out of the group into its own new proposal.
      const taskId = s(fd, "member");
      await tx(async (db) => {
        const g = await q1<{ scan_id: string; proposed_agency_id: string | null }>("select scan_id, proposed_agency_id from candidate_groups where id = $1", [id], db);
        const t = await q1<{ extracted: { name: string } }>("select extracted from discovery_tasks where id = $1", [taskId], db);
        const ng = await q1<{ id: string }>("insert into candidate_groups (scan_id, proposed_name, proposed_agency_id, confidence, reasons) values ($1,$2,$3,100,'[{\"code\":\"split\",\"label\":\"Split out manually\",\"points\":0}]') returning id", [g!.scan_id, t!.extracted.name || "Unnamed", g!.proposed_agency_id], db);
        await q("update candidate_group_members set group_id = $3 where group_id = $1 and discovery_task_id = $2", [id, taskId, ng!.id], db);
      });
      break;
    }
    case "merge": {
      const others = s(fd, "others").split(",").map((x) => x.trim()).filter(Boolean);
      await tx(async (db) => {
        for (const prefix of others) {
          // Accept the short group ids shown in the UI
          const src = await q1<{ id: string; proposed_name: string; aliases: string[] }>(
            "select id, proposed_name, aliases from candidate_groups where scan_id = $1 and id::text like $2 || '%' and status = 'proposed' and id <> $3",
            [scan, prefix.toLowerCase(), id], db);
          if (!src) continue;
          const o = src.id;
          await q("update candidate_group_members set group_id = $1 where group_id = $2", [id, o], db);
          await q("update candidate_groups set aliases = array(select distinct unnest(aliases || $2::text[])) where id = $1", [id, [src.proposed_name, ...src.aliases]], db);
          await q("update candidate_groups set status = 'merged', merged_into = $2 where id = $1", [o, id], db);
        }
      });
      break;
    }
  }
  await groupAudit(u.id, op, id, Object.fromEntries(fd.entries()));
  revalidatePath(`/discovery/${scan}`);
}

async function bulkApproveCleanImpl(fd: FormData) {
  const u = await requireUser("reviewer");
  const scan = s(fd, "scan");
  if (s(fd, "confirm") !== "reviewed") throw new Error('Type "reviewed" to confirm you checked these groups');
  const rows = await q<{ id: string }>(
    `update candidate_groups set status = 'approved', reviewed_by = $2, reviewed_at = now()
      where scan_id = $1 and status = 'proposed' and matched_relationship_id is null and coalesce(array_length(aliases,1),0) = 0 and confidence >= 90 and proposed_agency_id is not null
      returning id`,
    [scan, u.id],
  );
  await writeAudit({ actorType: "user", actorId: u.id, action: "candidate.bulk_approve", entityType: "discovery_scan", entityId: scan, after: { count: rows.length } });
  revalidatePath(`/discovery/${scan}`);
}

/**
 * Stage 4: turn approved groups into permanent clients. Owner only, production sequences must be
 * unlocked, processed in small batches so it can be resumed. Historical tasks are linked in the
 * registry only; Asana tasks are NOT renamed here.
 */
async function registerApprovedGroupsImpl(fd: FormData) {
  const u = await requireUser("owner");
  const scan = s(fd, "scan");
  const limit = Math.min(100, Number(s(fd, "limit") || 25));
  const groups = await q<{ id: string; proposed_name: string; prefix: string | null; matched_relationship_id: string | null; website_domain: string | null; city: string | null; state: string | null; aliases: string[] }>(
    `select g.id, g.proposed_name, a.code_prefix as prefix, g.matched_relationship_id, g.website_domain, g.city, g.state, g.aliases
       from candidate_groups g left join agencies a on a.id = g.proposed_agency_id where g.scan_id = $1 and g.status = 'approved' order by g.proposed_name limit $2`,
    [scan, limit],
  );
  for (const g of groups) {
    await tx(async (db) => {
      let relId = g.matched_relationship_id;
      if (!relId) {
        if (!g.prefix) throw new Error(`Group "${g.proposed_name}" has no agency`);
        const rel = await createClient({ agencyPrefix: g.prefix, environment: "production", officialName: g.proposed_name, aliases: g.aliases, entity: { name: g.proposed_name, websiteDomain: g.website_domain, city: g.city, state: g.state } }, u.id, db);
        relId = rel.id;
      } else {
        const ent = await q1<{ entity_id: string }>("select entity_id from client_relationships where id = $1", [relId], db);
        for (const a of [g.proposed_name, ...g.aliases]) await q("insert into client_aliases (entity_id, relationship_id, alias, source) values ($1,$2,$3,'discovery') on conflict do nothing", [ent!.entity_id, relId, a], db);
      }
      await q(
        `insert into campaign_jobs (task_gid, relationship_id, project_gids, original_name, current_name, campaign_month, source, link_confidence, linked_by, linked_at, asana_created_at)
         select t.task_gid, $2, t.project_gids, t.task_name, t.task_name, nullif(t.extracted->>'campaignMonth','')::date, 'discovery', m.match_score, $3, now(), t.asana_created_at
           from candidate_group_members m join discovery_tasks t on t.id = m.discovery_task_id where m.group_id = $1
         on conflict (task_gid) do nothing`,
        [g.id, relId, u.id],
        db,
      );
      await q("update candidate_groups set status = 'registered', matched_relationship_id = $2 where id = $1", [g.id, relId], db);
      await groupAudit(u.id, "registered", g.id, { relationshipId: relId });
    });
  }
  revalidatePath(`/discovery/${scan}`);
}

// ---------------------------------------------------------------- review queue
async function decideRegistrationActionImpl(fd: FormData) {
  const u = await requireUser("reviewer");
  const action = s(fd, "action");
  const id = s(fd, "registration");
  if (action === "create") await decideRegistration(id, { action: "create", officialName: s(fd, "name") }, u.id);
  else if (action === "use_existing") {
    const rel = await q1<{ id: string }>("select id from client_relationships where client_code = $1", [s(fd, "code").toUpperCase()]);
    if (!rel) throw new Error("No client with that code");
    await decideRegistration(id, { action: "use_existing", relationshipId: rel.id }, u.id);
  } else await decideRegistration(id, { action: "reject", reason: s(fd, "reason") || "Rejected" }, u.id);
  revalidatePath("/review");
}

async function resolveReviewImpl(fd: FormData) {
  const u = await requireUser("reviewer");
  const id = s(fd, "id");
  const status = s(fd, "status") === "rejected" ? "rejected" : "resolved";
  const item = await q1<{ task_gid: string | null; kind: string }>("update review_items set status = $2, resolved_by = $3, resolved_at = now(), resolution = $4 where id = $1 and status = 'open' returning task_gid, kind", [id, status, u.id, JSON.stringify({ note: s(fd, "note") })]);
  if (item?.task_gid && s(fd, "reprocess") === "true") await enqueue("process_task", `process_task:${item.task_gid}`, { taskGid: item.task_gid });
  await writeAudit({ actorType: "user", actorId: u.id, action: "review.resolved", entityType: "review_item", entityId: id, after: { status, note: s(fd, "note") } });
  revalidatePath("/review");
}

// ---------------------------------------------------------------- clients
async function clientActionImpl(fd: FormData) {
  const u = await requireUser("admin");
  const id = s(fd, "id");
  const op = s(fd, "op");
  if (op === "rename") await renameClient(id, s(fd, "name"), u.id);
  else if (op === "status") await setClientStatus(id, s(fd, "status") as "active" | "inactive" | "pending_verification", u.id);
  else if (op === "alias") await addAlias(id, s(fd, "alias"), u.id);
  else if (op === "group") await setDealerGroup(id, s(fd, "group"), u.id);
  else if (op === "resync") {
    await enqueue("sync_directory", `sync_directory:${id}`, { payload: { relationshipId: id } });
    await enqueue("sync_dropdown", `sync_dropdown:${id}`, { payload: { relationshipId: id } });
  }
  revalidatePath(`/clients/${id}`);
}

async function createTestClientImpl(fd: FormData) {
  const u = await requireUser("admin");
  const rel = await tx(async (db) => {
    const r = await createClient({ agencyPrefix: s(fd, "agency"), environment: "test", officialName: s(fd, "name"), entity: { name: s(fd, "name"), websiteDomain: s(fd, "website") || null, street: s(fd, "street") || null, city: s(fd, "city") || null, state: s(fd, "state") || null } }, u.id, db);
    if (s(fd, "group")) await setDealerGroup(r.id, s(fd, "group"), u.id, db);
    return r;
  });
  redirect(`/clients/${rel.id}`);
}

// ---------------------------------------------------------------- webhooks
async function registerWebhookImpl(fd: FormData) {
  const u = await requireUser("owner");
  const id = s(fd, "id");
  const p = await q1<{ project_gid: string; approved_at: string | null }>("select project_gid, approved_at from asana_projects where id = $1", [id]);
  if (!p?.approved_at) throw new Error("Approve the project first");
  const base = process.env.APP_BASE_URL;
  if (!base?.startsWith("https://")) throw new Error("APP_BASE_URL must be an https URL");
  const sub = await q1<{ id: string }>(
    "insert into webhook_subscriptions (resource_gid) values ($1) on conflict (resource_gid) do update set secret = null, active = false returning id",
    [p.project_gid],
  );
  const { buildAsanaClient } = await import("@/lib/automation/runner");
  const { PROJECT_WEBHOOK_FILTERS } = await import("@/lib/automation/webhook");
  const { client } = await buildAsanaClient();
  // Asana performs the handshake against our endpoint before this call returns.
  const res = await client.request<{ gid: string }>("POST", "/webhooks", {
    body: { resource: p.project_gid, target: `${base}/api/asana/webhook/${sub!.id}`, filters: PROJECT_WEBHOOK_FILTERS },
    target: { projectGids: [p.project_gid], purpose: "register webhook" },
  });
  await q("update webhook_subscriptions set webhook_gid = $2 where id = $1", [sub!.id, res.data.gid]);
  await writeAudit({ actorType: "user", actorId: u.id, action: "webhook.registered", entityType: "asana_project", entityId: id, after: { webhookGid: res.data.gid } });
  revalidatePath(`/projects/${id}`);
}

// ---------------------------------------------------------------- exported actions (guarded)
export async function setPaused(fd: FormData) {
  await guard(() => setPausedImpl(fd));
}
export async function setWriteMode(fd: FormData) {
  await guard(() => setWriteModeImpl(fd));
}
export async function saveSettingsJson(fd: FormData) {
  await guard(() => saveSettingsJsonImpl(fd));
}
export async function unlockProductionSequence(fd: FormData) {
  await guard(() => unlockProductionSequenceImpl(fd));
}
export async function setUserRole(fd: FormData) {
  await guard(() => setUserRoleImpl(fd));
}
export async function addUser(fd: FormData) {
  await guard(() => addUserImpl(fd));
}
export async function retryJobAction(fd: FormData) {
  await guard(() => retryJobActionImpl(fd));
}
export async function reprocessTask(fd: FormData) {
  await guard(() => reprocessTaskImpl(fd));
}
export async function runReconcileNow() {
  await guard(() => runReconcileNowImpl());
}
export async function refreshCatalogue() {
  await guard(() => refreshCatalogueImpl());
}
export async function loadProjectFields(fd: FormData) {
  await guard(() => loadProjectFieldsImpl(fd));
}
export async function saveProject(fd: FormData) {
  await guard(() => saveProjectImpl(fd));
}
export async function saveMapping(fd: FormData) {
  await guard(() => saveMappingImpl(fd));
}
export async function validateProject(fd: FormData) {
  await guard(() => validateProjectImpl(fd));
}
export async function approveProject(fd: FormData) {
  await guard(() => approveProjectImpl(fd));
}
export async function setAutomation(fd: FormData) {
  await guard(() => setAutomationImpl(fd));
}
export async function registerSelectionField(fd: FormData) {
  await guard(() => registerSelectionFieldImpl(fd));
}
export async function startScanAction(fd: FormData) {
  await guard(() => startScanActionImpl(fd));
}
export async function cancelScan(fd: FormData) {
  await guard(() => cancelScanImpl(fd));
}
export async function resumeScan(fd: FormData) {
  await guard(() => resumeScanImpl(fd));
}
export async function rebuildGroups(fd: FormData) {
  await guard(() => rebuildGroupsImpl(fd));
}
export async function updateGroup(fd: FormData) {
  await guard(() => updateGroupImpl(fd));
}
export async function bulkApproveClean(fd: FormData) {
  await guard(() => bulkApproveCleanImpl(fd));
}
export async function registerApprovedGroups(fd: FormData) {
  await guard(() => registerApprovedGroupsImpl(fd));
}
export async function decideRegistrationAction(fd: FormData) {
  await guard(() => decideRegistrationActionImpl(fd));
}
export async function resolveReview(fd: FormData) {
  await guard(() => resolveReviewImpl(fd));
}
export async function clientAction(fd: FormData) {
  await guard(() => clientActionImpl(fd));
}
export async function createTestClient(fd: FormData) {
  await guard(() => createTestClientImpl(fd));
}
export async function registerWebhook(fd: FormData) {
  await guard(() => registerWebhookImpl(fd));
}
export async function retryAllFailed() {
  await guard(() => retryAllFailedImpl());
}
