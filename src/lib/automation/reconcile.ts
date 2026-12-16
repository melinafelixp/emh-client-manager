import type { AsanaEnumOption } from "@/lib/asana/types";
import { buildDropdownLabel, isNewClientOptionLabel, parseDropdownLabel } from "@/lib/naming";

/**
 * Compares the database (authoritative for codes and identity) with the Asana
 * directory and dropdowns, and reports every difference. It never fixes anything
 * by itself; each difference becomes a review item with a suggested action.
 */

export interface DbClient {
  relationshipId: string;
  code: string;
  officialName: string;
  status: "pending_verification" | "active" | "inactive";
  directoryTaskGid: string | null;
  optionGid: string | null;
  lastPushed?: Record<string, string | null>; // directory values we last wrote
  expected?: Record<string, string | null>; // extra directory text fields by role (directory_city, ...)
}

export interface DirectoryTask {
  gid: string;
  name: string;
  values: Record<string, string | null>; // role -> display value (client_code, status, aliases, ...)
}

export type Difference =
  | { type: "missing_directory_task"; code: string; relationshipId: string }
  | { type: "directory_task_deleted"; code: string; relationshipId: string; taskGid: string }
  | { type: "unknown_directory_task"; taskGid: string; name: string; code: string | null }
  | { type: "directory_value_differs"; code: string; relationshipId: string; taskGid: string; field: string; db: string | null; asana: string | null; editedInAsana: boolean }
  | { type: "missing_dropdown_option"; code: string; relationshipId: string }
  | { type: "dropdown_option_deleted"; code: string; relationshipId: string; optionGid: string }
  | { type: "dropdown_label_differs"; code: string; relationshipId: string; optionGid: string; expected: string; actual: string }
  | { type: "dropdown_enabled_differs"; code: string; relationshipId: string; optionGid: string; expected: boolean; actual: boolean }
  | { type: "unmapped_dropdown_option"; optionGid: string; label: string; parsedCode: string | null }
  | { type: "duplicate_code_in_directory"; code: string; taskGids: string[] };

const STATUS_LABEL = { pending_verification: "Pending Verification", active: "Active", inactive: "Inactive" } as const;

export function diffDirectory(db: DbClient[], tasks: DirectoryTask[]): Difference[] {
  const out: Difference[] = [];
  const byGid = new Map(tasks.map((t) => [t.gid, t]));
  const knownGids = new Set(db.map((c) => c.directoryTaskGid).filter(Boolean) as string[]);
  const byCode = new Map<string, string[]>();
  for (const t of tasks) {
    const code = t.values.client_code;
    if (code) byCode.set(code, [...(byCode.get(code) ?? []), t.gid]);
  }
  for (const [code, gids] of byCode) if (gids.length > 1) out.push({ type: "duplicate_code_in_directory", code, taskGids: gids });

  for (const c of db) {
    if (!c.directoryTaskGid) {
      out.push({ type: "missing_directory_task", code: c.code, relationshipId: c.relationshipId });
      continue;
    }
    const t = byGid.get(c.directoryTaskGid);
    if (!t) {
      out.push({ type: "directory_task_deleted", code: c.code, relationshipId: c.relationshipId, taskGid: c.directoryTaskGid });
      continue;
    }
    const expected: Record<string, string | null> = { name: c.officialName, client_code: c.code, status: STATUS_LABEL[c.status] };
    const actual: Record<string, string | null> = { name: t.name, client_code: t.values.client_code ?? null, status: t.values.status ?? null };
    // Extra text fields (website, address, city, state, dealer group): compared only when mapped on the directory.
    for (const [role, v] of Object.entries(c.expected ?? {})) {
      if (!(role in t.values)) continue;
      expected[role] = v ?? "";
      actual[role] = t.values[role] ?? "";
    }
    for (const field of Object.keys(expected)) {
      if ((expected[field] ?? null) !== (actual[field] ?? null)) {
        // If Asana differs from what we last pushed, a person edited it there.
        const editedInAsana = c.lastPushed ? (c.lastPushed[field] ?? null) !== (actual[field] ?? null) : true;
        out.push({ type: "directory_value_differs", code: c.code, relationshipId: c.relationshipId, taskGid: t.gid, field, db: expected[field], asana: actual[field], editedInAsana });
      }
    }
  }
  for (const t of tasks) {
    if (!knownGids.has(t.gid)) out.push({ type: "unknown_directory_task", taskGid: t.gid, name: t.name, code: t.values.client_code ?? null });
  }
  return out;
}

export function diffDropdown(db: DbClient[], options: AsanaEnumOption[], labelTemplate?: string): Difference[] {
  const out: Difference[] = [];
  const byGid = new Map(options.map((o) => [o.gid, o]));
  const mapped = new Set(db.map((c) => c.optionGid).filter(Boolean) as string[]);
  for (const c of db) {
    if (!c.optionGid) {
      if (c.status === "active") out.push({ type: "missing_dropdown_option", code: c.code, relationshipId: c.relationshipId });
      continue;
    }
    const o = byGid.get(c.optionGid);
    if (!o) {
      out.push({ type: "dropdown_option_deleted", code: c.code, relationshipId: c.relationshipId, optionGid: c.optionGid });
      continue;
    }
    const label = buildDropdownLabel(c.code, c.officialName, labelTemplate);
    if (o.name !== label) out.push({ type: "dropdown_label_differs", code: c.code, relationshipId: c.relationshipId, optionGid: o.gid, expected: label, actual: o.name });
    const wantEnabled = c.status === "active";
    if (o.enabled !== wantEnabled) out.push({ type: "dropdown_enabled_differs", code: c.code, relationshipId: c.relationshipId, optionGid: o.gid, expected: wantEnabled, actual: o.enabled });
  }
  for (const o of options) {
    if (mapped.has(o.gid) || isNewClientOptionLabel(o.name)) continue;
    out.push({ type: "unmapped_dropdown_option", optionGid: o.gid, label: o.name, parsedCode: parseDropdownLabel(o.name)?.code ?? null });
  }
  return out;
}

export function describeDifference(d: Difference): string {
  switch (d.type) {
    case "missing_directory_task": return `${d.code} has no Master Client Directory task yet.`;
    case "directory_task_deleted": return `The directory task for ${d.code} was not found in Asana (deleted or moved).`;
    case "unknown_directory_task": return `Directory task "${d.name}"${d.code ? ` (code ${d.code})` : ""} is not linked to any client record.`;
    case "directory_value_differs": return `${d.code}: ${d.field.replace(/^directory_/, "").replace(/_/g, " ")} is "${d.asana ?? ""}" in Asana but "${d.db ?? ""}" in the registry${d.editedInAsana ? " (changed in Asana since the last sync)" : ""}.`;
    case "missing_dropdown_option": return `${d.code} is active but has no dropdown option.`;
    case "dropdown_option_deleted": return `The dropdown option for ${d.code} no longer exists.`;
    case "dropdown_label_differs": return `Dropdown label for ${d.code} is "${d.actual}", expected "${d.expected}".`;
    case "dropdown_enabled_differs": return `Dropdown option for ${d.code} is ${d.actual ? "enabled" : "disabled"}, expected ${d.expected ? "enabled" : "disabled"}.`;
    case "unmapped_dropdown_option": return `Dropdown option "${d.label}" is not linked to a client record.`;
    case "duplicate_code_in_directory": return `Client code ${d.code} appears on ${d.taskGids.length} directory tasks.`;
  }
}
