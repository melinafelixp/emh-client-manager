import type { AsanaCustomFieldValue, AsanaTask } from "@/lib/asana/types";
import type { AsanaTaskApi, AuditEntry, AutomationRepo, MatchCandidate, ProcessingState, ProjectConfig, RelationshipView, ReviewRequest } from "@/lib/automation/types";
import type { ClientSignal } from "@/lib/dedupe/match";
import { basicNormalize } from "@/lib/dedupe/normalize";

export const F = {
  selection: "f-sel", code: "f-code", official: "f-official", agency: "f-agency", month: "f-month",
  verification: "f-verif", record: "f-record", newName: "f-newname", newSite: "f-newsite", newCity: "f-newcity", newState: "f-newstate",
};
export const OPT = { newClient: "o-new", horne: "o-horne", hondaInactive: "o-honda", unmapped: "o-unmapped", agencyDH: "o-agency-dh", verified: "o-verified", pending: "o-pending", dup: "o-dup", error: "o-error" };
export const PROJECT = "p-test";

export function projectConfig(over: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    id: "cfg1", projectGid: PROJECT, name: "TEST | Client Intake Automation", environment: "test", agencyPrefix: "DH", agencyName: "Dealer Media House",
    automationEnabled: true, namingTemplate: null, suffixEnabled: false, suffixFieldRole: null,
    eligibility: { top_level_only: true, require_fields: ["client_selection", "campaign_month"], created_after: null, section_gids: [], exclude_name_patterns: [], settle_seconds: 0, missing_info_grace_minutes: 30 },
    fields: {
      client_selection: { gid: F.selection }, client_code: { gid: F.code }, official_client_name: { gid: F.official },
      agency: { gid: F.agency, optionMap: { DH: OPT.agencyDH } }, campaign_month: { gid: F.month },
      client_verification: { gid: F.verification, optionMap: { verified: OPT.verified, pending_verification: OPT.pending, potential_duplicate: OPT.dup, automation_error: OPT.error } },
      client_record: { gid: F.record }, new_client_name: { gid: F.newName }, new_client_website: { gid: F.newSite }, new_client_city: { gid: F.newCity }, new_client_state: { gid: F.newState },
    },
    selectionField: { id: "sf1", fieldGid: F.selection, newClientOptionGid: OPT.newClient },
    ...over,
  };
}

const enumNames: Record<string, string> = {
  [OPT.newClient]: "New Client / Not Listed", [OPT.horne]: "TDH-00001 - Horne Kia", [OPT.hondaInactive]: "TDH-00002 - Horne Honda", [OPT.unmapped]: "Mystery Option",
  [OPT.agencyDH]: "Dealer Media House", [OPT.verified]: "Verified", [OPT.pending]: "Pending Verification", [OPT.dup]: "Potential Duplicate", [OPT.error]: "Automation Error",
};

export function makeTask(over: { gid?: string; name?: string; selection?: string | null; month?: string | null; newClient?: { name?: string; site?: string; city?: string; state?: string }; parent?: boolean; projects?: string[]; createdAt?: string } = {}): AsanaTask {
  const cf: AsanaCustomFieldValue[] = [
    { gid: F.selection, name: "Client Selection - TEST", resource_subtype: "enum", display_value: null, enum_value: over.selection === null ? null : { gid: over.selection ?? OPT.horne, name: enumNames[over.selection ?? OPT.horne], enabled: true } },
    { gid: F.month, name: "Campaign Month", resource_subtype: "date", display_value: null, date_value: over.month === null ? null : { date: over.month ?? "2027-01-01", date_time: null } },
    { gid: F.code, name: "Client Code", resource_subtype: "text", display_value: null, text_value: null },
    { gid: F.official, name: "Official Client Name", resource_subtype: "text", display_value: null, text_value: null },
    { gid: F.agency, name: "Agency", resource_subtype: "enum", display_value: null, enum_value: null },
    { gid: F.verification, name: "Client Verification", resource_subtype: "enum", display_value: null, enum_value: null },
    { gid: F.record, name: "Client Record", resource_subtype: "reference", display_value: null, reference_value: [] },
    { gid: F.newName, name: "New Client Name", resource_subtype: "text", display_value: over.newClient?.name ?? null, text_value: over.newClient?.name ?? null },
    { gid: F.newSite, name: "New Client Website", resource_subtype: "text", display_value: over.newClient?.site ?? null, text_value: over.newClient?.site ?? null },
    { gid: F.newCity, name: "New Client City", resource_subtype: "text", display_value: over.newClient?.city ?? null, text_value: over.newClient?.city ?? null },
    { gid: F.newState, name: "New Client State", resource_subtype: "text", display_value: over.newClient?.state ?? null, text_value: over.newClient?.state ?? null },
  ];
  return {
    gid: over.gid ?? "t1",
    name: over.name ?? "Horne Kia January HOT",
    created_at: over.createdAt ?? "2026-12-01T00:00:00Z",
    modified_at: "2026-12-01T00:00:00Z",
    parent: over.parent ? { gid: "parent" } : null,
    memberships: (over.projects ?? [PROJECT]).map((p) => ({ project: { gid: p } })),
    custom_fields: cf,
  };
}

/** In-memory Asana that applies updates the way Asana would, so re-runs see the new state. */
export class FakeAsana implements AsanaTaskApi {
  tasks = new Map<string, AsanaTask>();
  updates: { gid: string; data: Record<string, unknown> }[] = [];
  failNext: Error[] = [];
  add(t: AsanaTask) {
    this.tasks.set(t.gid, structuredClone(t));
  }
  async getTask(gid: string) {
    const t = this.tasks.get(gid);
    return t ? structuredClone(t) : null;
  }
  async updateTask(gid: string, data: Record<string, unknown>) {
    const err = this.failNext.shift();
    if (err) throw err;
    this.updates.push({ gid, data });
    const t = this.tasks.get(gid)!;
    if (typeof data.name === "string") t.name = data.name;
    for (const [fg, v] of Object.entries((data.custom_fields as Record<string, unknown>) ?? {})) {
      const f = t.custom_fields!.find((c) => c.gid === fg)!;
      if (f.resource_subtype === "enum") f.enum_value = v ? { gid: v as string, name: enumNames[v as string] ?? String(v), enabled: true } : null;
      else if (f.resource_subtype === "reference") f.reference_value = (v as string[]).map((g) => ({ gid: g }));
      else f.text_value = f.display_value = v as string;
    }
    t.modified_at = new Date().toISOString();
    return { modified_at: t.modified_at };
  }
}

export class FakeRepo implements AutomationRepo {
  paused = false;
  configs: ProjectConfig[] = [projectConfig()];
  relationships: RelationshipView[] = [
    { id: "r1", entityId: "e1", code: "TDH-00001", officialName: "Horne Kia", status: "active", agencyPrefix: "DH", environment: "test", directoryTaskGid: "dir-1", optionGid: OPT.horne },
    { id: "r2", entityId: "e2", code: "TDH-00002", officialName: "Horne Honda", status: "inactive", agencyPrefix: "DH", environment: "test", directoryTaskGid: "dir-2", optionGid: OPT.hondaInactive },
  ];
  signals: Record<string, ClientSignal> = { r1: { name: "Horne Kia", domain: "hornekia.com", city: "Phoenix", state: "AZ" }, r2: { name: "Horne Honda", city: "Phoenix", state: "AZ" } };
  registrations: { id: string; key: string; tasks: string[]; name: string }[] = [];
  registeredTaskRel = new Map<string, string>();
  states = new Map<string, ProcessingState>();
  reviews: ReviewRequest[] = [];
  audits: AuditEntry[] = [];
  jobs: { taskGid: string; relationshipId: string }[] = [];

  async isPaused() { return this.paused; }
  async getNamingSettings() { return { task_template: "{code} - {name} - {month}", suffix_separator: " - " }; }
  async getProjectConfigs(gids: string[]) { return this.configs.filter((c) => gids.includes(c.projectGid)); }
  async getRelationshipByOptionGid(g: string) { return this.relationships.find((r) => r.optionGid === g) ?? null; }
  async getRelationshipForRegisteredTask(t: string) {
    const id = this.registeredTaskRel.get(t);
    return id ? this.relationships.find((r) => r.id === id) ?? null : null;
  }
  async getProcessingState(t: string) { return this.states.get(t) ?? null; }
  async saveProcessingState(s: ProcessingState) { this.states.set(s.taskGid, s); }
  async findClientCandidates(): Promise<MatchCandidate[]> {
    return this.relationships.map((r) => ({ relationship: r, signal: this.signals[r.id] ?? { name: r.officialName } }));
  }
  async upsertPendingRegistration(i: { agencyPrefix: string; name: string; domain?: string; taskGid: string }) {
    // Mirrors the partial unique index on (agency, env, normalized_name, domain) where status = pending
    const key = `${i.agencyPrefix}|${basicNormalize(i.name)}|${i.domain ?? ""}`;
    let r = this.registrations.find((x) => x.key === key);
    const created = !r;
    if (!r) {
      r = { id: `reg${this.registrations.length + 1}`, key, tasks: [], name: i.name };
      this.registrations.push(r);
    }
    if (!r.tasks.includes(i.taskGid)) r.tasks.push(i.taskGid);
    return { registrationId: r.id, created };
  }
  async linkCampaignJob(i: { taskGid: string; relationshipId: string }) {
    this.jobs = this.jobs.filter((j) => j.taskGid !== i.taskGid);
    this.jobs.push(i);
  }
  async openReview(r: ReviewRequest) {
    if (!this.reviews.some((x) => x.dedupeKey === r.dedupeKey)) this.reviews.push(r);
  }
  async audit(e: AuditEntry) { this.audits.push(e); }
}
