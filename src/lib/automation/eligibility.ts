import type { AsanaCustomFieldValue, AsanaTask } from "@/lib/asana/types";
import type { FieldRole, ProjectConfig } from "./types";

export function fieldValue(task: AsanaTask, gid: string | undefined): AsanaCustomFieldValue | undefined {
  if (!gid) return undefined;
  return task.custom_fields?.find((f) => f.gid === gid);
}

export function hasValue(v: AsanaCustomFieldValue | undefined): boolean {
  if (!v) return false;
  switch (v.resource_subtype) {
    case "enum": return !!v.enum_value;
    case "multi_enum": return !!v.multi_enum_values?.length;
    case "date": return !!v.date_value?.date;
    case "people": return !!v.people_value?.length;
    case "reference": return !!v.reference_value?.length;
    case "number": return v.number_value !== null && v.number_value !== undefined;
    default: return !!(v.text_value ?? v.display_value ?? "").toString().trim();
  }
}

export type EligibilityResult =
  | { eligible: true }
  | { eligible: false; reason: string; final: boolean; missing?: FieldRole[] };

/**
 * Decides whether a task is a campaign submission this project should process.
 * `final: false` means "not yet" (values may still be arriving) and the job is retried.
 */
export function checkEligibility(task: AsanaTask, cfg: ProjectConfig, now: Date = new Date()): EligibilityResult {
  const r = cfg.eligibility;
  if (r.top_level_only && task.parent) return { eligible: false, reason: "Subtask", final: true };
  if (r.created_after && task.created_at && task.created_at < r.created_after) {
    return { eligible: false, reason: "Created before automation was enabled for this project (historical task)", final: true };
  }
  if (r.section_gids.length) {
    const inSection = task.memberships?.some((m) => m.project.gid === cfg.projectGid && m.section && r.section_gids.includes(m.section.gid));
    if (!inSection) return { eligible: false, reason: "Not in a configured intake section", final: true };
  }
  for (const p of r.exclude_name_patterns) {
    if (new RegExp(p, "i").test(task.name)) return { eligible: false, reason: `Name matches excluded pattern ${p}`, final: true };
  }
  if (!cfg.fields.client_selection) return { eligible: false, reason: "Project has no client selection field mapped", final: true };
  // The selection field must actually be on the task, otherwise this task did not come from a standardized form.
  if (!fieldValue(task, cfg.fields.client_selection.gid)) return { eligible: false, reason: "Client selection field is not on this task", final: true };

  if (task.created_at && r.settle_seconds > 0) {
    const ageSec = (now.getTime() - new Date(task.created_at).getTime()) / 1000;
    if (ageSec < r.settle_seconds) return { eligible: false, reason: "Waiting for the intake form to finish writing values", final: false };
  }

  const missing = r.require_fields.filter((role) => !hasValue(fieldValue(task, cfg.fields[role]?.gid)));
  if (missing.length) return { eligible: false, reason: `Missing required values: ${missing.join(", ")}`, final: false, missing };
  return { eligible: true };
}
