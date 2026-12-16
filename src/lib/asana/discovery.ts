import { AsanaClient } from "./client";
import type { AsanaCustomFieldDef, AsanaCustomFieldSetting, AsanaProject } from "./types";
import { basicNormalize } from "@/lib/dedupe/normalize";
import { isNewClientOptionLabel } from "@/lib/naming";

/**
 * Stage 1: read-only discovery of the workspace configuration.
 * Uses only GET requests. The client is constructed in "off" write mode by callers,
 * so even a coding mistake here cannot change Asana.
 */

export interface ExpectedField {
  role: string;
  name: string;
  type: "text" | "enum" | "date" | "people" | "reference";
  options?: string[];
}

export const EXPECTED_DIRECTORY_FIELDS: ExpectedField[] = [
  { role: "directory_client_code", name: "Client Code", type: "text" },
  { role: "directory_agency", name: "Agency", type: "enum" },
  { role: "directory_status", name: "Client Status", type: "enum", options: ["Pending Verification", "Active", "Inactive"] },
  { role: "directory_industry", name: "Industry", type: "enum" },
  { role: "directory_tier", name: "Automotive Tier", type: "enum" },
  { role: "directory_website", name: "Client Website", type: "text" },
  { role: "directory_street", name: "Client Street Address", type: "text" },
  { role: "directory_city", name: "Client City", type: "text" },
  { role: "directory_state", name: "Client State", type: "text" },
  { role: "directory_dealer_group", name: "Dealer Group", type: "text" },
  { role: "directory_oem", name: "OEM", type: "enum" },
  { role: "directory_sales_rep", name: "Sales Representative", type: "people" },
  { role: "directory_aliases", name: "Client Aliases", type: "text" },
  { role: "directory_date_added", name: "Client Date Added", type: "date" },
];

export const EXPECTED_DIRECTORY_SECTIONS = ["Pending Verification", "Active Clients", "Inactive Clients"];

export const EXPECTED_INTAKE_FIELDS: ExpectedField[] = [
  { role: "new_client_name", name: "New Client Name", type: "text" },
  { role: "new_client_website", name: "New Client Website", type: "text" },
  { role: "new_client_city", name: "New Client City", type: "text" },
  { role: "new_client_state", name: "New Client State", type: "text" },
  { role: "official_client_name", name: "Official Client Name", type: "text" },
  { role: "client_code", name: "Client Code", type: "text" },
  { role: "agency", name: "Agency", type: "enum" },
  { role: "campaign_month", name: "Campaign Month", type: "date" },
  { role: "client_verification", name: "Client Verification", type: "enum", options: ["Pending Verification", "Verified", "Potential Duplicate", "Automation Error"] },
  { role: "client_record", name: "Client Record", type: "reference" },
];

export const SELECTION_FIELD_PATTERN = /^client selection\b/i;

export interface FieldCheck {
  role: string;
  expectedName: string;
  expectedType: string;
  status: "ok" | "missing" | "type_mismatch" | "name_differs" | "ambiguous";
  matches: { gid: string; name: string; type: string; isGlobal?: boolean }[];
  missingOptions?: string[];
  extraOptions?: string[];
  notes?: string;
}

export interface SelectionFieldReport {
  gid: string;
  name: string;
  isGlobal?: boolean;
  totalOptions: number;
  enabledOptions: number;
  disabledOptions: number;
  capacityLimit: number;
  capacityPct: number;
  newClientOption?: { gid: string; name: string; enabled: boolean };
  sampleOptions: { gid: string; name: string; enabled: boolean }[];
  usedByProjects: { gid: string; name: string; archived: boolean }[];
  risks: string[];
}

export interface DiscoveryReport {
  generatedAt: string;
  mode: "read-only";
  requestCount: number;
  user: { gid: string; name: string };
  workspaces: { gid: string; name: string; selected: boolean }[];
  workspaceGid: string;
  projects: { gid: string; name: string; archived: boolean; team?: string; fieldCount: number; usesSelectionFields: string[] }[];
  directoryProject?: {
    gid: string;
    name: string;
    sections: { gid: string; name: string }[];
    missingSections: string[];
    taskCount: number;
    fieldChecks: FieldCheck[];
    tasksWithCode: number;
    tasksWithoutCode: number;
  };
  testProject?: { gid: string; name: string; fieldChecks: FieldCheck[]; selectionFieldsAttached: string[] };
  workspaceFieldChecks: FieldCheck[];
  selectionFields: SelectionFieldReport[];
  warnings: string[];
}

export interface DiscoveryOptions {
  workspaceGid?: string;
  directoryProjectPattern?: RegExp;
  testProjectPattern?: RegExp;
  includeArchived?: boolean;
  capacityLimit?: number;
  onProgress?: (msg: string) => void;
}

function typeOf(f: AsanaCustomFieldDef) {
  return f.resource_subtype ?? f.type ?? "unknown";
}

function typeMatches(expected: ExpectedField["type"], actual: string) {
  return expected === "enum" ? actual === "enum" : expected === actual;
}

export function checkField(expected: ExpectedField, fields: AsanaCustomFieldDef[]): FieldCheck {
  const target = basicNormalize(expected.name);
  const exact = fields.filter((f) => basicNormalize(f.name) === target);
  const loose = exact.length ? exact : fields.filter((f) => basicNormalize(f.name).includes(target) || target.includes(basicNormalize(f.name)) && basicNormalize(f.name).length > 3);
  const matches = loose.map((f) => ({ gid: f.gid, name: f.name, type: typeOf(f), isGlobal: f.is_global_to_workspace }));
  const base = { role: expected.role, expectedName: expected.name, expectedType: expected.type, matches };
  if (!loose.length) return { ...base, status: "missing" };
  if (loose.length > 1) return { ...base, status: "ambiguous", notes: "More than one field could match; choose the right GID in Project Configuration." };
  const f = loose[0];
  if (!typeMatches(expected.type, typeOf(f))) return { ...base, status: "type_mismatch", notes: `Expected ${expected.type}, found ${typeOf(f)}` };
  let missingOptions: string[] | undefined;
  let extraOptions: string[] | undefined;
  if (expected.options && f.enum_options) {
    const have = f.enum_options.map((o) => basicNormalize(o.name));
    missingOptions = expected.options.filter((o) => !have.includes(basicNormalize(o)));
    extraOptions = f.enum_options.filter((o) => !expected.options!.some((e) => basicNormalize(e) === basicNormalize(o.name))).map((o) => o.name);
  }
  const status = !exact.length ? "name_differs" : "ok";
  return { ...base, status, missingOptions, extraOptions };
}

const FIELD_OPT = "custom_field.name,custom_field.resource_subtype,custom_field.type,custom_field.is_global_to_workspace,custom_field.enum_options.name,custom_field.enum_options.enabled";

export async function discoverWorkspace(client: AsanaClient, opts: DiscoveryOptions = {}): Promise<DiscoveryReport> {
  if (client.writeMode !== "off") throw new Error("Discovery must run with a read-only Asana client");
  const log = opts.onProgress ?? (() => {});
  const warnings: string[] = [];
  const capacityLimit = opts.capacityLimit ?? 500;

  const me = await client.get<{ gid: string; name: string; workspaces: { gid: string; name: string }[] }>("/users/me", { opt_fields: "name,workspaces.name" });
  const workspaceGid = opts.workspaceGid ?? me.workspaces[0]?.gid;
  if (!workspaceGid) throw new Error("The token has no accessible workspace");
  if (!opts.workspaceGid && me.workspaces.length > 1) warnings.push(`Token can see ${me.workspaces.length} workspaces; using the first (${me.workspaces[0].name}). Set ASANA_WORKSPACE_GID to choose.`);
  log(`Workspace ${workspaceGid}`);

  const projectFields = "name,archived,team.name,permalink_url,created_at,modified_at";
  const active = await client.getAll<AsanaProject>("/projects", { workspace: workspaceGid, archived: false, opt_fields: projectFields });
  const archived = opts.includeArchived === false ? [] : await client.getAll<AsanaProject>("/projects", { workspace: workspaceGid, archived: true, opt_fields: projectFields });
  const projects = [...active, ...archived];
  log(`${projects.length} projects (${archived.length} archived)`);

  // Workspace custom field library
  let workspaceFields: AsanaCustomFieldDef[] = [];
  try {
    workspaceFields = await client.getAll<AsanaCustomFieldDef>(`/workspaces/${workspaceGid}/custom_fields`, {
      opt_fields: "name,resource_subtype,type,is_global_to_workspace,enum_options.name,enum_options.enabled,description",
    });
  } catch (e) {
    warnings.push(`Could not list the workspace custom field library: ${(e as Error).message}. Field checks fall back to fields attached to projects.`);
  }
  log(`${workspaceFields.length} workspace custom fields`);

  // Field settings per project (which fields each project uses)
  const settingsByProject = new Map<string, AsanaCustomFieldSetting[]>();
  for (const p of projects) {
    try {
      settingsByProject.set(p.gid, await client.getAll<AsanaCustomFieldSetting>(`/projects/${p.gid}/custom_field_settings`, { opt_fields: FIELD_OPT }));
    } catch (e) {
      warnings.push(`Could not read fields for project "${p.name}" (${p.gid}): ${(e as Error).message}`);
      settingsByProject.set(p.gid, []);
    }
  }

  // Merge project-attached fields into the field list (covers local, non-library fields)
  const allFields = new Map(workspaceFields.map((f) => [f.gid, f]));
  for (const s of settingsByProject.values()) for (const cfs of s) if (!allFields.has(cfs.custom_field.gid)) allFields.set(cfs.custom_field.gid, cfs.custom_field);
  const fieldList = [...allFields.values()];

  // Selection dropdowns
  const selection = fieldList.filter((f) => SELECTION_FIELD_PATTERN.test(f.name));
  const selectionFields: SelectionFieldReport[] = selection.map((f) => {
    const opts_ = f.enum_options ?? [];
    const enabled = opts_.filter((o) => o.enabled).length;
    const newClient = opts_.find((o) => isNewClientOptionLabel(o.name));
    const usedBy = projects.filter((p) => settingsByProject.get(p.gid)?.some((s) => s.custom_field.gid === f.gid)).map((p) => ({ gid: p.gid, name: p.name, archived: !!p.archived }));
    const risks: string[] = [];
    if (f.is_global_to_workspace) risks.push("Global library field: option changes appear immediately in every project and published form that uses it.");
    const liveUsers = usedBy.filter((p) => !p.archived && !/test/i.test(p.name));
    if (liveUsers.length) risks.push(`Attached to ${liveUsers.length} non-test project(s): ${liveUsers.map((p) => p.name).join(", ")}. Test options added here would be visible on those forms.`);
    if (!newClient) risks.push('No "New Client / Not Listed" option found.');
    if (opts_.length >= capacityLimit * 0.85) risks.push(`At ${opts_.length} of ${capacityLimit} options (disabled options count toward the limit).`);
    return {
      gid: f.gid,
      name: f.name,
      isGlobal: f.is_global_to_workspace,
      totalOptions: opts_.length,
      enabledOptions: enabled,
      disabledOptions: opts_.length - enabled,
      capacityLimit,
      capacityPct: Math.round((opts_.length / capacityLimit) * 100),
      newClientOption: newClient ? { gid: newClient.gid, name: newClient.name, enabled: newClient.enabled } : undefined,
      sampleOptions: opts_.slice(0, 10).map((o) => ({ gid: o.gid, name: o.name, enabled: o.enabled })),
      usedByProjects: usedBy,
      risks,
    };
  });
  for (const agency of ["DMH", "Noble", "DDUS", "Epsilon", "EMH"]) {
    if (!selection.some((f) => new RegExp(`client selection\\s*-\\s*${agency}\\b`, "i").test(f.name))) {
      warnings.push(`No "Client Selection - ${agency}" field found yet${agency === "DMH" ? " (expected to exist)" : " (planned)"}.`);
    }
  }

  // Directory project
  const dirPattern = opts.directoryProjectPattern ?? /master client directory/i;
  const testPattern = opts.testProjectPattern ?? /^test\s*\|\s*client intake automation/i;
  const dirCandidates = projects.filter((p) => dirPattern.test(p.name));
  if (dirCandidates.length !== 1) warnings.push(`Expected exactly one Master Client Directory project, found ${dirCandidates.length}.`);
  let directoryProject: DiscoveryReport["directoryProject"];
  const dir = dirCandidates[0];
  if (dir) {
    log(`Reading directory project ${dir.name}`);
    const sections = await client.getAll<{ gid: string; name: string }>(`/projects/${dir.gid}/sections`, { opt_fields: "name" });
    const dirFields = (settingsByProject.get(dir.gid) ?? []).map((s) => s.custom_field);
    const fieldChecks = EXPECTED_DIRECTORY_FIELDS.map((e) => checkField(e, dirFields));
    const codeField = fieldChecks.find((c) => c.role === "directory_client_code")?.matches[0];
    let taskCount = 0;
    let withCode = 0;
    for await (const { item } of client.paginate<{ gid: string; custom_fields?: { gid: string; display_value: string | null }[] }>(`/projects/${dir.gid}/tasks`, { opt_fields: "custom_fields.display_value" })) {
      taskCount++;
      if (codeField && item.custom_fields?.find((c) => c.gid === codeField.gid)?.display_value) withCode++;
    }
    directoryProject = {
      gid: dir.gid,
      name: dir.name,
      sections: sections.map((s) => ({ gid: s.gid, name: s.name })),
      missingSections: EXPECTED_DIRECTORY_SECTIONS.filter((n) => !sections.some((s) => basicNormalize(s.name) === basicNormalize(n))),
      taskCount,
      fieldChecks,
      tasksWithCode: withCode,
      tasksWithoutCode: taskCount - withCode,
    };
  }

  let testProject: DiscoveryReport["testProject"];
  const test = projects.find((p) => testPattern.test(p.name));
  if (!test) warnings.push('Could not find the "TEST | Client Intake Automation" project.');
  else {
    const tFields = (settingsByProject.get(test.gid) ?? []).map((s) => s.custom_field);
    testProject = {
      gid: test.gid,
      name: test.name,
      fieldChecks: EXPECTED_INTAKE_FIELDS.map((e) => checkField(e, tFields)),
      selectionFieldsAttached: tFields.filter((f) => SELECTION_FIELD_PATTERN.test(f.name)).map((f) => f.name),
    };
  }

  const workspaceFieldChecks = EXPECTED_INTAKE_FIELDS.map((e) => checkField(e, fieldList));
  const refCheck = workspaceFieldChecks.find((c) => c.role === "client_record");
  if (refCheck?.status === "ok") warnings.push("Client Record is a reference field. The API documents writing reference values on tasks as an array of task GIDs; this will be verified in the TEST project during Stage 2 before production use.");

  return {
    generatedAt: new Date().toISOString(),
    mode: "read-only",
    requestCount: client.requestCount,
    user: { gid: me.gid, name: me.name },
    workspaces: me.workspaces.map((w) => ({ gid: w.gid, name: w.name, selected: w.gid === workspaceGid })),
    workspaceGid,
    projects: projects.map((p) => {
      const s = settingsByProject.get(p.gid) ?? [];
      return { gid: p.gid, name: p.name, archived: !!p.archived, team: p.team?.name, fieldCount: s.length, usesSelectionFields: s.filter((x) => SELECTION_FIELD_PATTERN.test(x.custom_field.name)).map((x) => x.custom_field.name) };
    }),
    directoryProject,
    testProject,
    workspaceFieldChecks,
    selectionFields,
    warnings,
  };
}

export function renderReportMarkdown(r: DiscoveryReport): string {
  const L: string[] = [];
  const icon = (s: string) => (s === "ok" ? "OK" : s === "missing" ? "MISSING" : s.toUpperCase().replace("_", " "));
  const checks = (title: string, cs: FieldCheck[]) => {
    L.push(`### ${title}`, "", "| Field | Expected type | Status | Found (GID) | Notes |", "|---|---|---|---|---|");
    for (const c of cs) {
      const found = c.matches.map((m) => `${m.name} (${m.type}${m.isGlobal ? ", global" : ""}) \`${m.gid}\``).join("<br>") || "-";
      const notes = [c.notes, c.missingOptions?.length ? `Missing options: ${c.missingOptions.join(", ")}` : "", c.extraOptions?.length ? `Other options: ${c.extraOptions.slice(0, 8).join(", ")}` : ""].filter(Boolean).join("; ");
      L.push(`| ${c.expectedName} | ${c.expectedType} | ${icon(c.status)} | ${found} | ${notes || ""} |`);
    }
    L.push("");
  };
  L.push(`# Asana configuration report`, "", `Generated ${r.generatedAt} in read-only mode with ${r.requestCount} GET requests. No data was changed.`, "");
  L.push(`Token user: ${r.user.name} (\`${r.user.gid}\`). Workspace: ${r.workspaces.find((w) => w.selected)?.name} (\`${r.workspaceGid}\`).`, "");
  if (r.warnings.length) L.push("## Warnings", "", ...r.warnings.map((w) => `- ${w}`), "");
  L.push("## Master Client Directory", "");
  if (r.directoryProject) {
    const d = r.directoryProject;
    L.push(`Project **${d.name}** \`${d.gid}\`: ${d.taskCount} tasks (${d.tasksWithCode} with a client code, ${d.tasksWithoutCode} without).`, "");
    L.push(`Sections: ${d.sections.map((s) => `${s.name} \`${s.gid}\``).join(", ")}${d.missingSections.length ? `. Missing: ${d.missingSections.join(", ")}` : ""}`, "");
    checks("Directory fields", d.fieldChecks);
  } else L.push("Not found.", "");
  L.push("## Client selection dropdowns", "");
  for (const s of r.selectionFields) {
    L.push(`### ${s.name} \`${s.gid}\``, "", `${s.totalOptions} options (${s.enabledOptions} enabled, ${s.disabledOptions} disabled), ${s.capacityPct}% of the ${s.capacityLimit}-option limit. Global: ${s.isGlobal ? "yes" : "no"}.`, "");
    L.push(`New Client option: ${s.newClientOption ? `${s.newClientOption.name} \`${s.newClientOption.gid}\`` : "not found"}.`, "");
    L.push(`Used by: ${s.usedByProjects.map((p) => `${p.name}${p.archived ? " (archived)" : ""}`).join(", ") || "no projects"}.`, "");
    if (s.risks.length) L.push(...s.risks.map((x) => `- ${x}`), "");
  }
  if (r.testProject) {
    L.push("## TEST project", "", `**${r.testProject.name}** \`${r.testProject.gid}\`. Selection fields attached: ${r.testProject.selectionFieldsAttached.join(", ") || "none"}.`, "");
    checks("Standardized intake fields on the TEST project", r.testProject.fieldChecks);
  }
  checks("Standardized intake fields in the workspace", r.workspaceFieldChecks);
  L.push("## Projects", "", "| Project | GID | Archived | Fields | Selection fields |", "|---|---|---|---|---|");
  for (const p of r.projects) L.push(`| ${p.name} | \`${p.gid}\` | ${p.archived ? "yes" : ""} | ${p.fieldCount} | ${p.usesSelectionFields.join(", ")} |`);
  L.push("");
  return L.join("\n");
}
