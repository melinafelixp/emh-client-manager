import { createHash } from "node:crypto";
import type { AsanaTask } from "@/lib/asana/types";
import { buildTaskName, formatCampaignMonth } from "@/lib/naming";
import { extractDomain, normalizeState } from "@/lib/dedupe/normalize";
import { isConfirmedExisting, scoreMatch, THRESHOLDS, type ClientSignal } from "@/lib/dedupe/match";
import { checkEligibility, fieldValue } from "./eligibility";
import type { AsanaTaskApi, AutomationRepo, FieldRole, ProcessOutcome, ProjectConfig, RelationshipView, VerificationState } from "./types";

/**
 * Processes one campaign task. Safe to call any number of times for the same task:
 * it computes the desired state, compares it with what is on the task, and writes
 * only the differences. When nothing differs it makes no write, which is also what
 * stops the automation's own updates from triggering an endless webhook loop.
 */

export interface ProcessDeps {
  asana: AsanaTaskApi;
  repo: AutomationRepo;
  now?: () => Date;
}

function hash(v: unknown) {
  return createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 32);
}

function text(task: AsanaTask, cfg: ProjectConfig, role: FieldRole): string | undefined {
  const v = fieldValue(task, cfg.fields[role]?.gid);
  const s = (v?.text_value ?? v?.display_value ?? "").toString().trim();
  return s || undefined;
}

interface Desired {
  name?: string;
  fields: Record<string, string | string[] | null>;
  labels: Record<string, string>;
}

function verificationOption(cfg: ProjectConfig, state: VerificationState): string | undefined {
  return cfg.fields.client_verification?.optionMap?.[state];
}

/** Compares desired values with the task and returns only what must change. */
export function diffTask(task: AsanaTask, desired: Desired): { data: Record<string, unknown>; changes: string[]; before: Record<string, unknown>; after: Record<string, unknown> } {
  const changes: string[] = [];
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  const custom: Record<string, unknown> = {};
  if (desired.name !== undefined && desired.name !== task.name) {
    changes.push("name");
    before.name = task.name;
    after.name = desired.name;
  }
  for (const [gid, want] of Object.entries(desired.fields)) {
    const cur = task.custom_fields?.find((f) => f.gid === gid);
    const label = desired.labels[gid] ?? gid;
    let current: string | string[] | null;
    if (!cur) current = null;
    else if (cur.resource_subtype === "enum") current = cur.enum_value?.gid ?? null;
    else if (cur.resource_subtype === "reference") current = (cur.reference_value ?? []).map((r) => r.gid).sort();
    else current = (cur.text_value ?? null) || null;
    const wantNorm = Array.isArray(want) ? [...want].sort() : want;
    if (JSON.stringify(current) !== JSON.stringify(wantNorm)) {
      custom[gid] = want;
      changes.push(label);
      before[label] = cur?.display_value ?? current;
      after[label] = want;
    }
  }
  const data: Record<string, unknown> = {};
  if (after.name !== undefined) data.name = after.name;
  if (Object.keys(custom).length) data.custom_fields = custom;
  return { data, changes, before, after };
}

export async function processTask(taskGid: string, deps: ProcessDeps): Promise<ProcessOutcome> {
  const { asana, repo } = deps;
  const now = deps.now?.() ?? new Date();

  if (await repo.isPaused()) return { kind: "paused" };

  const task = await asana.getTask(taskGid);
  if (!task) return { kind: "not_found" };

  const projectGids = (task.memberships ?? []).map((m) => m.project.gid);
  const configs = (await repo.getProjectConfigs(projectGids)).filter((c) => c.automationEnabled);
  if (!configs.length) return { kind: "not_eligible", reason: "Task is not in a project with automation enabled" };

  const agencies = new Set(configs.map((c) => c.agencyPrefix));
  if (agencies.size > 1) {
    await repo.openReview({
      kind: "automation_failure",
      title: `Task is in projects for different agencies: ${task.name}`,
      dedupeKey: `multi-agency:${task.gid}`,
      payload: { projects: configs.map((c) => ({ gid: c.projectGid, name: c.name, agency: c.agencyPrefix })) },
      taskGid: task.gid,
    });
    return { kind: "review", reason: "Task belongs to projects configured for different agencies" };
  }
  // A multi-homed task is processed once, using the first enabled project's mapping.
  const cfg = configs[0];
  const writeProjects = configs.map((c) => c.projectGid);

  const elig = checkEligibility(task, cfg, now);
  if (!elig.eligible) {
    if (elig.final) return { kind: "not_eligible", reason: elig.reason };
    const graceMin = cfg.eligibility.missing_info_grace_minutes ?? 30;
    const ageMin = task.created_at ? (now.getTime() - new Date(task.created_at).getTime()) / 60000 : Infinity;
    if (elig.missing && ageMin > graceMin) {
      await repo.openReview({
        kind: "missing_information",
        title: `Missing ${elig.missing.join(", ").replace(/_/g, " ")}: ${task.name}`,
        dedupeKey: `missing:${task.gid}`,
        payload: { missing: elig.missing, projectGid: cfg.projectGid, permalink: task.permalink_url },
        taskGid: task.gid,
      });
      await repo.audit({ action: "task.missing_information", taskGid: task.gid, projectGid: cfg.projectGid, outcome: "skipped", after: { missing: elig.missing } });
      // Stop here. Editing the task in Asana triggers a new event and a fresh attempt.
      return { kind: "review", reason: elig.reason };
    }
    return { kind: "waiting", reason: elig.reason, retryInSeconds: elig.missing ? 120 : Math.max(15, cfg.eligibility.settle_seconds) };
  }

  const selection = fieldValue(task, cfg.fields.client_selection!.gid)!.enum_value!;
  const monthDate = fieldValue(task, cfg.fields.campaign_month?.gid)?.date_value?.date ?? null;
  const inputHash = hash({ sel: selection.gid, monthDate, n: text(task, cfg, "new_client_name"), w: text(task, cfg, "new_client_website") });
  const isNewClient = !!cfg.selectionField?.newClientOptionGid && selection.gid === cfg.selectionField.newClientOptionGid;

  let rel: RelationshipView | null;
  let replaceSelection = false;
  if (isNewClient) {
    rel = await repo.getRelationshipForRegisteredTask(task.gid);
    if (rel) replaceSelection = true;
    else return handleNewClient(task, cfg, writeProjects, deps, inputHash);
  } else {
    rel = await repo.getRelationshipByOptionGid(selection.gid);
    if (!rel) {
      await flagTask(task, cfg, writeProjects, deps, "automation_error", {
        kind: "automation_failure",
        title: `Dropdown option "${selection.name}" is not linked to a client record`,
        dedupeKey: `unmapped-option:${selection.gid}`,
        payload: { optionGid: selection.gid, optionName: selection.name, fieldGid: cfg.fields.client_selection!.gid },
        taskGid: task.gid,
      });
      return { kind: "review", reason: "Selected dropdown option is not mapped to a client" };
    }
  }

  return applyClient(task, cfg, writeProjects, rel, { replaceSelection, monthDate, inputHash }, deps);
}

async function applyClient(
  task: AsanaTask,
  cfg: ProjectConfig,
  writeProjects: string[],
  rel: RelationshipView,
  ctx: { replaceSelection: boolean; monthDate: string | null; inputHash: string; matchedBy?: string },
  deps: ProcessDeps,
): Promise<ProcessOutcome> {
  const { asana, repo } = deps;

  if (rel.agencyPrefix !== cfg.agencyPrefix || rel.environment !== cfg.environment) {
    await flagTask(task, cfg, writeProjects, deps, "automation_error", {
      kind: "automation_failure",
      title: `Client ${rel.code} belongs to ${rel.agencyPrefix}/${rel.environment}, but project "${cfg.name}" is ${cfg.agencyPrefix}/${cfg.environment}`,
      dedupeKey: `agency-mismatch:${task.gid}`,
      payload: { relationshipId: rel.id, projectGid: cfg.projectGid },
      taskGid: task.gid,
      relationshipId: rel.id,
    });
    return { kind: "review", reason: "Client agency does not match project agency" };
  }
  if (rel.status !== "active") {
    await flagTask(task, cfg, writeProjects, deps, "pending_verification", {
      kind: "automation_failure",
      title: `${rel.status === "inactive" ? "Inactive" : "Unverified"} client selected: ${rel.code} - ${rel.officialName}`,
      dedupeKey: `inactive-client:${task.gid}`,
      payload: { relationshipId: rel.id, status: rel.status, hint: "Reactivate the client to process this job, or correct the selection on the task." },
      taskGid: task.gid,
      relationshipId: rel.id,
    });
    return { kind: "review", reason: `Client is ${rel.status}` };
  }
  if (ctx.replaceSelection && !rel.optionGid) {
    return { kind: "waiting", reason: "Waiting for the new client's dropdown option to be created", retryInSeconds: 60 };
  }

  const naming = await repo.getNamingSettings();
  const suffixRole = cfg.suffixEnabled ? cfg.suffixFieldRole : null;
  const suffixVal = suffixRole ? fieldValue(task, cfg.fields[suffixRole]?.gid) : undefined;
  const desired: Desired = { fields: {}, labels: {} };
  desired.name = buildTaskName({
    code: rel.code,
    name: rel.officialName,
    campaignMonthDate: ctx.monthDate,
    template: cfg.namingTemplate ?? naming.task_template,
    suffixEnabled: cfg.suffixEnabled,
    suffix: suffixVal?.enum_value?.name ?? suffixVal?.display_value ?? null,
    suffixSeparator: naming.suffix_separator,
  });
  const set = (role: FieldRole, value: string | string[] | null | undefined) => {
    const f = cfg.fields[role];
    if (!f || value === undefined) return;
    desired.fields[f.gid] = value;
    desired.labels[f.gid] = role;
  };
  set("client_code", rel.code);
  set("official_client_name", rel.officialName);
  set("agency", cfg.fields.agency?.optionMap?.[rel.agencyPrefix]);
  set("client_verification", verificationOption(cfg, "verified"));
  if (rel.directoryTaskGid) set("client_record", [rel.directoryTaskGid]);
  if (ctx.replaceSelection) set("client_selection", rel.optionGid!);

  const diff = diffTask(task, desired);
  const appliedHash = hash(desired);

  await repo.linkCampaignJob({ taskGid: task.gid, relationshipId: rel.id, projectGids: (task.memberships ?? []).map((m) => m.project.gid), name: desired.name!, campaignMonth: ctx.monthDate, createdAt: task.created_at });

  if (!diff.changes.length) {
    await repo.saveProcessingState({ taskGid: task.gid, relationshipId: rel.id, inputHash: ctx.inputHash, appliedHash, appliedName: desired.name!, modifiedAtAfterWrite: task.modified_at ?? null, outcome: "no_change" });
    return { kind: "no_change" };
  }

  const res = await asana.updateTask(task.gid, diff.data, writeProjects);
  await repo.saveProcessingState({
    taskGid: task.gid,
    relationshipId: rel.id,
    inputHash: ctx.inputHash,
    appliedHash,
    appliedName: desired.name!,
    modifiedAtAfterWrite: (res && "modified_at" in res ? res.modified_at : null) ?? null,
    outcome: "updated",
    appliedValues: diff.after,
  });
  await repo.audit({
    action: ctx.matchedBy ? `task.processed.${ctx.matchedBy}` : "task.processed",
    entityType: "client_relationship",
    entityId: rel.id,
    taskGid: task.gid,
    projectGid: cfg.projectGid,
    before: diff.before,
    after: diff.after,
  });
  return { kind: "updated", changes: diff.changes };
}

async function flagTask(
  task: AsanaTask,
  cfg: ProjectConfig,
  writeProjects: string[],
  deps: ProcessDeps,
  state: VerificationState,
  review: Parameters<AutomationRepo["openReview"]>[0],
) {
  await deps.repo.openReview(review);
  const f = cfg.fields.client_verification;
  const opt = verificationOption(cfg, state);
  if (f && opt) {
    const diff = diffTask(task, { fields: { [f.gid]: opt }, labels: { [f.gid]: "client_verification" } });
    if (diff.changes.length) await deps.asana.updateTask(task.gid, diff.data, writeProjects);
  }
  await deps.repo.audit({ action: "task.flagged", taskGid: task.gid, projectGid: cfg.projectGid, outcome: "skipped", after: { verification: state, review: review.title } });
}

async function handleNewClient(task: AsanaTask, cfg: ProjectConfig, writeProjects: string[], deps: ProcessDeps, inputHash: string): Promise<ProcessOutcome> {
  const { repo } = deps;
  const name = text(task, cfg, "new_client_name");
  const website = text(task, cfg, "new_client_website");
  const city = text(task, cfg, "new_client_city");
  const state = text(task, cfg, "new_client_state");
  if (!name) {
    await flagTask(task, cfg, writeProjects, deps, "pending_verification", {
      kind: "missing_information",
      title: `New client selected but no client name was submitted: ${task.name}`,
      dedupeKey: `missing:${task.gid}`,
      payload: { missing: ["new_client_name"], projectGid: cfg.projectGid, permalink: task.permalink_url },
      taskGid: task.gid,
    });
    return { kind: "review", reason: "New client name is missing" };
  }

  const signal: ClientSignal = { name, domain: extractDomain(website), city, state: normalizeState(state) ?? state, agencyPrefix: cfg.agencyPrefix };
  const candidates = await repo.findClientCandidates(cfg.agencyPrefix, cfg.environment, signal);
  const scored = candidates
    .map((c) => ({ c, m: scoreMatch(signal, { ...c.signal, agencyPrefix: c.relationship.agencyPrefix }) }))
    .filter((x) => x.m.score >= THRESHOLDS.possible)
    .sort((a, b) => b.m.score - a.m.score);

  const top = scored[0];
  const sameAgencyTop = top && top.c.relationship.agencyPrefix === cfg.agencyPrefix && top.c.relationship.environment === cfg.environment;
  const runnerUpClose = scored[1] && scored[1].m.score >= top.m.score - 5;
  if (top && sameAgencyTop && !runnerUpClose && isConfirmedExisting(top.m, true) && top.c.relationship.status === "active" && top.c.relationship.optionGid) {
    await repo.audit({ action: "new_client.matched_existing", taskGid: task.gid, projectGid: cfg.projectGid, entityId: top.c.relationship.id, after: { score: top.m.score, reasons: top.m.reasons.map((r) => r.label) } });
    const monthDate = fieldValue(task, cfg.fields.campaign_month?.gid)?.date_value?.date ?? null;
    return applyClient(task, cfg, writeProjects, top.c.relationship, { replaceSelection: true, monthDate, inputHash, matchedBy: "matched_existing" }, deps);
  }

  const suggestions = scored.slice(0, 5).map((x) => ({ relationshipId: x.c.relationship.id, code: x.c.relationship.code, name: x.c.relationship.officialName, agency: x.c.relationship.agencyPrefix, score: x.m.score, reasons: x.m.reasons.map((r) => r.label), conflicts: x.m.conflicts }));
  const { registrationId, created } = await repo.upsertPendingRegistration({ agencyPrefix: cfg.agencyPrefix, environment: cfg.environment, name, domain: signal.domain, city, state: signal.state, taskGid: task.gid, projectGid: cfg.projectGid, suggestions });

  if (suggestions.length) {
    await flagTask(task, cfg, writeProjects, deps, "potential_duplicate", {
      kind: "duplicate_candidate",
      title: `New client "${name}" may already exist (${suggestions[0].code} - ${suggestions[0].name}, ${suggestions[0].score}%)`,
      dedupeKey: `registration:${registrationId}`,
      payload: { submitted: signal, suggestions },
      taskGid: task.gid,
      registrationId,
    });
    return { kind: "review", reason: "Possible existing client" };
  }

  await flagTask(task, cfg, writeProjects, deps, "pending_verification", {
    kind: "new_client_registration",
    title: `Approve new ${cfg.agencyPrefix} client: ${name}${city ? `, ${city}` : ""}${signal.state ? ` ${signal.state}` : ""}`,
    dedupeKey: `registration:${registrationId}`,
    payload: { submitted: signal },
    taskGid: task.gid,
    registrationId,
  });
  await repo.audit({ action: created ? "registration.created" : "registration.joined", entityType: "client_registration", entityId: registrationId, taskGid: task.gid, projectGid: cfg.projectGid, after: { name, website: signal.domain, city, state: signal.state } });
  return { kind: "registration_pending", registrationId };
}

export { formatCampaignMonth };
