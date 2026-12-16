import type { AsanaEnumOption } from "@/lib/asana/types";
import { buildDropdownLabel, isNewClientOptionLabel } from "@/lib/naming";

/**
 * Keeps one agency dropdown option per client relationship.
 * The enum option GID is the identifier; the label is display only.
 *
 *  - Adopts an existing option with the exact label (recovers from a crash between
 *    creating the option in Asana and saving its GID) instead of creating a duplicate.
 *  - Inserts new options before "New Client / Not Listed" so that option stays last.
 *  - Never disables or renames the New Client option.
 *  - Refuses to create options past the configured capacity ceiling (Asana counts
 *    disabled options toward its 500-option limit).
 */

export interface DropdownPlanInput {
  code: string;
  officialName: string;
  status: "pending_verification" | "active" | "inactive";
  mappedOptionGid: string | null;
  fieldOptions: AsanaEnumOption[];
  newClientOptionGid: string | null;
  capacity: { limit: number; warn_at: number; block_at: number };
  labelTemplate?: string;
}

export type DropdownAction =
  | { kind: "none" }
  | { kind: "adopt"; optionGid: string; label: string }
  | { kind: "create"; label: string; insertBefore?: string }
  | { kind: "update"; optionGid: string; name?: string; enabled?: boolean; label: string }
  | { kind: "blocked"; reason: string }
  | { kind: "conflict"; reason: string };

export function planDropdownSync(i: DropdownPlanInput): { action: DropdownAction; capacityWarning?: string } {
  const label = buildDropdownLabel(i.code, i.officialName, i.labelTemplate);
  const wantEnabled = i.status === "active";
  const total = i.fieldOptions.length;
  const capacityWarning = total >= i.capacity.warn_at ? `Dropdown has ${total} of ${i.capacity.limit} options (disabled options count).` : undefined;

  if (i.mappedOptionGid) {
    if (i.mappedOptionGid === i.newClientOptionGid) return { action: { kind: "conflict", reason: "Client is mapped to the New Client option" }, capacityWarning };
    const opt = i.fieldOptions.find((o) => o.gid === i.mappedOptionGid);
    if (!opt) return { action: { kind: "conflict", reason: `Mapped option ${i.mappedOptionGid} no longer exists on the field` }, capacityWarning };
    const update: { name?: string; enabled?: boolean } = {};
    if (opt.name !== label) update.name = label;
    if (opt.enabled !== wantEnabled) update.enabled = wantEnabled;
    if (!Object.keys(update).length) return { action: { kind: "none" }, capacityWarning };
    return { action: { kind: "update", optionGid: opt.gid, ...update, label }, capacityWarning };
  }

  if (!wantEnabled) return { action: { kind: "none" }, capacityWarning }; // never create options for pending/inactive clients

  const sameLabel = i.fieldOptions.filter((o) => o.name.trim() === label);
  if (sameLabel.length === 1) return { action: { kind: "adopt", optionGid: sameLabel[0].gid, label }, capacityWarning };
  if (sameLabel.length > 1) return { action: { kind: "conflict", reason: `${sameLabel.length} options already use the label "${label}"` }, capacityWarning };
  const sameCode = i.fieldOptions.filter((o) => o.name.startsWith(`${i.code} `));
  if (sameCode.length) return { action: { kind: "conflict", reason: `An option for ${i.code} exists with a different label ("${sameCode[0].name}"); link it manually` }, capacityWarning };

  if (total >= i.capacity.block_at) return { action: { kind: "blocked", reason: `Dropdown is at ${total} of ${i.capacity.limit} options; new options are blocked at ${i.capacity.block_at}` }, capacityWarning };
  const newClient = i.fieldOptions.find((o) => o.gid === i.newClientOptionGid) ?? i.fieldOptions.find((o) => isNewClientOptionLabel(o.name));
  return { action: { kind: "create", label, insertBefore: newClient?.gid }, capacityWarning };
}
