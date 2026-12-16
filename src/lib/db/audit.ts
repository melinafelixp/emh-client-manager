import { q, type Db } from "./pool";
import type { AuditEntry } from "@/lib/automation/types";

export async function writeAudit(e: AuditEntry & { actorType?: "user" | "automation" | "system"; actorId?: string | null; jobId?: number }, db?: Db) {
  await q(
    `insert into audit_log (actor_type, actor_id, action, entity_type, entity_id, asana_task_gid, asana_project_gid, before, after, outcome, error, job_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [e.actorType ?? "automation", e.actorId ?? null, e.action, e.entityType ?? null, e.entityId ?? null, e.taskGid ?? null, e.projectGid ?? null,
     e.before === undefined ? null : JSON.stringify(e.before), e.after === undefined ? null : JSON.stringify(e.after), e.outcome ?? "ok", e.error ?? null, e.jobId ?? null],
    db,
  );
}
