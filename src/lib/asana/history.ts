import { AsanaApiError, AsanaClient } from "./client";
import type { AsanaTask } from "./types";

/**
 * Read-only historical scan of one or more projects.
 *
 *  - Pages through GET /tasks?project=... (100 per page), including completed tasks.
 *  - Uses modified_since=<dateFrom> as a safe server-side pre-filter (a task created
 *    after dateFrom was necessarily modified after it), then filters created_at locally.
 *  - Skips subtasks; only top-level tasks are campaign jobs.
 *  - Multi-homed tasks are reported once (first project wins; all project GIDs are kept).
 *  - Resumable: the caller persists `cursor` after every page. If Asana rejects a stale
 *    offset, that project restarts from the beginning; tasks already stored are
 *    de-duplicated by (scan_id, task_gid) in the database.
 *  - Description text is requested only so the extractor can look for a website;
 *    callers must not store it. Attachments are never requested.
 */

export const SCAN_TASK_FIELDS = [
  "name", "created_at", "modified_at", "completed", "completed_at", "notes", "parent", "permalink_url",
  "memberships.project.name", "memberships.section.name",
  "custom_fields.name", "custom_fields.resource_subtype", "custom_fields.display_value", "custom_fields.text_value",
  "custom_fields.enum_value.name", "custom_fields.enum_value.enabled", "custom_fields.date_value",
].join(",");

export interface ScanCursor {
  [projectGid: string]: { offset?: string; done: boolean; seen: number };
}

export interface ScanParams {
  projectGids: string[];
  dateFrom?: string; // YYYY-MM-DD inclusive
  dateTo?: string; // YYYY-MM-DD inclusive
  includeCompleted: boolean;
}

export interface ScanCallbacks {
  onTask: (task: AsanaTask, projectGid: string) => Promise<void>;
  saveCursor: (cursor: ScanCursor) => Promise<void>;
  shouldStop?: () => Promise<boolean>;
  onProgress?: (p: { projectGid: string; seen: number; kept: number }) => void;
}

export function inDateRange(createdAt: string | undefined, from?: string, to?: string): boolean {
  if (!createdAt) return true;
  const day = createdAt.slice(0, 10);
  if (from && day < from) return false;
  if (to && day > to) return false;
  return true;
}

export async function scanProjects(client: AsanaClient, params: ScanParams, cursor: ScanCursor, cb: ScanCallbacks): Promise<{ completed: boolean; cursor: ScanCursor; kept: number }> {
  if (client.writeMode !== "off") throw new Error("Historical discovery must use a read-only Asana client");
  const seenTasks = new Set<string>();
  let kept = 0;

  for (const projectGid of params.projectGids) {
    const state = (cursor[projectGid] ??= { done: false, seen: 0 });
    if (state.done) continue;

    const query: Record<string, string> = { project: projectGid, opt_fields: SCAN_TASK_FIELDS };
    if (params.dateFrom) query.modified_since = `${params.dateFrom}T00:00:00Z`;
    if (!params.includeCompleted) query.completed_since = "now";

    let restarted = false;
    for (;;) {
      try {
        let pageCount = 0;
        for await (const { item: task, offset } of client.paginate<AsanaTask>("/tasks", query, state.offset)) {
          state.seen++;
          pageCount++;
          if (!task.parent && !seenTasks.has(task.gid) && inDateRange(task.created_at, params.dateFrom, params.dateTo)) {
            seenTasks.add(task.gid);
            kept++;
            await cb.onTask(task, projectGid);
          }
          // Persist after each full page (offset changes once per page)
          if (offset !== state.offset && pageCount % 100 === 0) {
            state.offset = offset;
            await cb.saveCursor(cursor);
            cb.onProgress?.({ projectGid, seen: state.seen, kept });
            if (cb.shouldStop && (await cb.shouldStop())) return { completed: false, cursor, kept };
          }
        }
        break;
      } catch (e) {
        if (!restarted && e instanceof AsanaApiError && e.status === 400 && state.offset) {
          // Offset expired or invalid: restart this project; DB uniqueness handles repeats.
          restarted = true;
          state.offset = undefined;
          continue;
        }
        throw e;
      }
    }
    state.done = true;
    state.offset = undefined;
    await cb.saveCursor(cursor);
    cb.onProgress?.({ projectGid, seen: state.seen, kept });
  }
  return { completed: true, cursor, kept };
}
