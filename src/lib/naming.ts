/**
 * Naming conventions. All templates are configurable in Settings; these are the defaults.
 *   Task:     {code} - {name} - {month}      e.g. "DH-00001 - Horne Kia - January 2027"
 *   Dropdown: {code} - {name}                e.g. "DH-00001 - Horne Kia"
 */

export const DEFAULT_TASK_TEMPLATE = "{code} - {name} - {month}";
export const DEFAULT_DROPDOWN_TEMPLATE = "{code} - {name}";
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export function formatClientCode(prefix: string, n: number, padWidth = 5): string {
  if (!/^T?[A-Z]{2}$/.test(prefix)) throw new Error(`Invalid code prefix ${prefix}`);
  if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid code number ${n}`);
  return `${prefix}-${String(n).padStart(padWidth, "0")}`;
}

export const CLIENT_CODE_PATTERN = /^T?[A-Z]{2}-\d{4,8}$/;

/** Campaign month from an Asana date value (YYYY-MM-DD). Uses the date literally, never time zones. */
export function formatCampaignMonth(dateValue: string | null | undefined): string | null {
  if (!dateValue) return null;
  const m = /^(\d{4})-(\d{2})/.exec(dateValue);
  if (!m) return null;
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  return `${MONTH_NAMES[month - 1]} ${m[1]}`;
}

/** Asana text fields allow at most 1024 characters; task names have no documented hard limit but keep them sane. */
function clean(s: string) {
  return s.replace(/\s+/g, " ").trim();
}

export function renderTemplate(template: string, vars: Record<string, string | null | undefined>): string {
  return clean(
    template
      .replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? "")
      .replace(/(\s-\s)+(?=\s*$)/, "")
      .replace(/^\s*-\s/, ""),
  );
}

export interface TaskNameInput {
  code: string;
  name: string;
  campaignMonthDate: string | null | undefined;
  suffix?: string | null;
  template?: string;
  suffixEnabled?: boolean;
  suffixSeparator?: string;
}

export function buildTaskName(i: TaskNameInput): string {
  const month = formatCampaignMonth(i.campaignMonthDate);
  if (!month) throw new Error("Campaign month is required to build the task name");
  let name = renderTemplate(i.template ?? DEFAULT_TASK_TEMPLATE, { code: i.code, name: i.name, month });
  if (i.suffixEnabled && i.suffix && i.suffix.trim()) name += (i.suffixSeparator ?? " - ") + clean(i.suffix);
  return name;
}

export function buildDropdownLabel(code: string, name: string, template = DEFAULT_DROPDOWN_TEMPLATE): string {
  return renderTemplate(template, { code, name });
}

/** Display only. Never used as an identifier; the enum option GID is the key. */
export function parseDropdownLabel(label: string): { code: string; name: string } | null {
  const m = /^(T?[A-Z]{2}-\d{4,8})\s+-\s+(.+)$/.exec(label.trim());
  return m ? { code: m[1], name: m[2] } : null;
}

export function isNewClientOptionLabel(label: string): boolean {
  return /new client|not listed/i.test(label);
}
