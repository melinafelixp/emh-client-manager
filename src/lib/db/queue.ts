import { q, q1, type Db } from "./pool";

export type JobKind = "process_task" | "sync_dropdown" | "sync_directory" | "poll_projects" | "reconcile" | "discovery_scan";

export interface Job {
  id: number;
  kind: JobKind;
  dedupe_key: string;
  task_gid: string | null;
  project_gid: string | null;
  payload: Record<string, unknown>;
  attempts: number;
  max_attempts: number;
}

/** Enqueue unless an identical job is already queued/running/waiting (dedupe by key). */
export async function enqueue(kind: JobKind, dedupeKey: string, opts: { taskGid?: string; projectGid?: string; payload?: unknown; delaySeconds?: number } = {}, db?: Db): Promise<boolean> {
  const rows = await q(
    `insert into processing_jobs (kind, dedupe_key, task_gid, project_gid, payload, run_after)
     values ($1,$2,$3,$4,$5, now() + make_interval(secs => $6))
     on conflict (dedupe_key) where status in ('queued','running','waiting') do nothing
     returning id`,
    [kind, dedupeKey, opts.taskGid ?? null, opts.projectGid ?? null, JSON.stringify(opts.payload ?? {}), opts.delaySeconds ?? 0],
    db,
  );
  return rows.length > 0;
}

export function claimJobs(workerId: string, limit: number, db?: Db) {
  return q<Job>("select * from claim_jobs($1, $2)", [workerId, limit], db);
}

export async function finishJob(id: number, status: "succeeded" | "skipped" | "failed" | "dead", result: unknown, error: string | null, db?: Db) {
  await q("update processing_jobs set status = $2, result = $3, last_error = $4, locked_by = null where id = $1", [id, status, JSON.stringify(result ?? null), error], db);
}

export async function rescheduleJob(id: number, status: "queued" | "waiting", delaySeconds: number, error: string | null, db?: Db, opts: { resetAttempts?: boolean } = {}) {
  await q(
    `update processing_jobs set status = $2, run_after = now() + make_interval(secs => $3), last_error = $4, locked_by = null,
            attempts = case when $5 then 0 else attempts end where id = $1`,
    [id, status, delaySeconds, error, opts.resetAttempts ?? false],
    db,
  );
}

export async function retryJob(id: number, db?: Db) {
  return q1("update processing_jobs set status = 'queued', attempts = 0, run_after = now(), last_error = null where id = $1 and status in ('failed','dead') returning id", [id], db);
}
