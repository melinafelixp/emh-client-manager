import type { AsanaTask } from "@/lib/asana/types";
import type { ClientSignal } from "@/lib/dedupe/match";

export type FieldRole =
  | "client_selection" | "client_code" | "official_client_name" | "agency" | "campaign_month"
  | "client_verification" | "client_record" | "new_client_name" | "new_client_website"
  | "new_client_city" | "new_client_state" | "product";

export type VerificationState = "pending_verification" | "verified" | "potential_duplicate" | "automation_error";

export interface EligibilityRules {
  top_level_only: boolean;
  require_fields: FieldRole[];
  created_after: string | null; // ISO; tasks created earlier are historical and never auto-processed
  section_gids: string[]; // empty = any section
  exclude_name_patterns: string[];
  settle_seconds: number; // wait after creation so the form has finished writing values
  missing_info_grace_minutes?: number; // after this, missing values become a review item
}

export interface ProjectConfig {
  id: string;
  projectGid: string;
  name: string;
  environment: "production" | "test";
  agencyPrefix: string;
  agencyName: string;
  automationEnabled: boolean;
  namingTemplate: string | null;
  suffixEnabled: boolean;
  suffixFieldRole: FieldRole | null;
  eligibility: EligibilityRules;
  fields: Partial<Record<FieldRole, { gid: string; optionMap?: Record<string, string> }>>;
  /** Shared dropdown used by this project for client selection */
  selectionField?: { id: string; fieldGid: string; newClientOptionGid: string | null };
}

export interface RelationshipView {
  id: string;
  entityId: string;
  code: string;
  officialName: string;
  status: "pending_verification" | "active" | "inactive";
  agencyPrefix: string;
  environment: "production" | "test";
  directoryTaskGid: string | null;
  optionGid: string | null;
}

export interface ProcessingState {
  taskGid: string;
  inputHash: string | null;
  appliedHash: string | null;
  appliedName: string | null;
  modifiedAtAfterWrite: string | null;
}

export interface AuditEntry {
  action: string;
  entityType?: string;
  entityId?: string;
  taskGid?: string;
  projectGid?: string;
  before?: unknown;
  after?: unknown;
  outcome?: "ok" | "skipped" | "error";
  error?: string;
}

export interface ReviewRequest {
  kind: "duplicate_candidate" | "new_client_registration" | "sync_conflict" | "missing_information" | "automation_failure" | "capacity_warning";
  title: string;
  dedupeKey: string;
  payload: Record<string, unknown>;
  taskGid?: string;
  relationshipId?: string;
  registrationId?: string;
}

export interface MatchCandidate {
  relationship: RelationshipView;
  signal: ClientSignal;
}

/** Everything processTask needs from the database. Implemented by src/lib/db/automationRepo.ts and by test fakes. */
export interface AutomationRepo {
  isPaused(): Promise<boolean>;
  getNamingSettings(): Promise<{ task_template: string; suffix_separator: string }>;
  getProjectConfigs(projectGids: string[]): Promise<ProjectConfig[]>;
  getRelationshipByOptionGid(optionGid: string): Promise<RelationshipView | null>;
  getRelationshipForRegisteredTask(taskGid: string): Promise<RelationshipView | null>;
  getProcessingState(taskGid: string): Promise<ProcessingState | null>;
  saveProcessingState(s: ProcessingState & { relationshipId: string | null; outcome: string; appliedValues?: unknown }): Promise<void>;
  findClientCandidates(agencyPrefix: string, environment: "production" | "test", signal: ClientSignal): Promise<MatchCandidate[]>;
  /** Creates or joins the single pending registration for this business; idempotent per task. */
  upsertPendingRegistration(input: { agencyPrefix: string; environment: "production" | "test"; name: string; domain?: string; city?: string; state?: string; taskGid: string; projectGid: string; suggestions: unknown[] }): Promise<{ registrationId: string; created: boolean }>;
  linkCampaignJob(input: { taskGid: string; relationshipId: string; projectGids: string[]; name: string; campaignMonth: string | null; createdAt?: string }): Promise<void>;
  openReview(r: ReviewRequest): Promise<void>;
  audit(e: AuditEntry): Promise<void>;
}

export interface AsanaTaskApi {
  getTask(taskGid: string): Promise<AsanaTask | null>;
  updateTask(taskGid: string, data: Record<string, unknown>, projectGids: string[]): Promise<{ modified_at?: string } | void>;
}

export type ProcessOutcome =
  | { kind: "paused" }
  | { kind: "not_found" }
  | { kind: "not_eligible"; reason: string }
  | { kind: "waiting"; reason: string; retryInSeconds: number }
  | { kind: "no_change" }
  | { kind: "updated"; changes: string[] }
  | { kind: "registration_pending"; registrationId: string }
  | { kind: "review"; reason: string };
