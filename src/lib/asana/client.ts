import type { WriteMode } from "@/lib/env";

/**
 * Server-only Asana REST client.
 *
 * Safety properties:
 *  - The token is held privately and is never included in errors or logs.
 *  - Every non-GET request passes through `assertWriteAllowed`. In `off` mode
 *    (the default) any write throws AsanaWriteBlockedError before a request is made.
 *  - In `test_only` / `production` mode a write must name the project(s) it affects,
 *    and each must be on the allowlist supplied by the caller (approved projects).
 *  - 429 responses honour Retry-After; 5xx and network errors back off exponentially.
 *  - Concurrency is capped below Asana's documented in-flight limits
 *    (50 GET / 15 write per token).
 *
 * Docs: https://developers.asana.com/docs/rate-limits , https://developers.asana.com/docs/pagination
 */

export const ASANA_BASE_URL = "https://app.asana.com/api/1.0";

export class AsanaApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
    readonly path: string,
    readonly asanaErrors?: unknown,
  ) {
    super(message);
    this.name = "AsanaApiError";
  }
}

export class AsanaWriteBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AsanaWriteBlockedError";
  }
}

export interface WriteTarget {
  /** Projects whose tasks/fields this write affects. Required for every write. */
  projectGids: string[];
  /** Custom fields whose definitions this write changes (enum option writes). */
  fieldGids?: string[];
  /** Human-readable purpose, recorded in error messages. */
  purpose: string;
}

export interface AsanaClientOptions {
  token: string;
  /** When an outbound proxy injects the Authorization header itself (credential never in this process). */
  authViaProxy?: boolean;
  writeMode?: WriteMode;
  /** Project GIDs that writes may touch. Ignored in `off` mode. */
  writableProjectGids?: Iterable<string>;
  /** Custom field GIDs whose enum options may be created/updated. */
  writableFieldGids?: Iterable<string>;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  onRequest?: (info: { method: string; path: string; status: number; ms: number; attempt: number }) => void;
}

type Method = "GET" | "POST" | "PUT" | "DELETE";

class Semaphore {
  private active = 0;
  private queue: (() => void)[] = [];
  constructor(private readonly max: number) {}
  async acquire(): Promise<() => void> {
    if (this.active >= this.max) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    return () => {
      this.active--;
      this.queue.shift()?.();
    };
  }
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class AsanaClient {
  readonly writeMode: WriteMode;
  private readonly token: string;
  private readonly authViaProxy: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly writableProjects: Set<string>;
  private readonly writableFields: Set<string>;
  private readonly readGate = new Semaphore(40);
  private readonly writeGate = new Semaphore(10);
  private readonly onRequest?: AsanaClientOptions["onRequest"];
  /** Count of requests made, for scan statistics. */
  requestCount = 0;

  constructor(opts: AsanaClientOptions) {
    if (!opts.token && !opts.authViaProxy) throw new Error("Asana token is required");
    this.token = opts.token;
    this.authViaProxy = opts.authViaProxy ?? false;
    this.writeMode = opts.writeMode ?? "off";
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.maxRetries = opts.maxRetries ?? 6;
    this.sleep = opts.sleep ?? defaultSleep;
    this.writableProjects = new Set(opts.writableProjectGids ?? []);
    this.writableFields = new Set(opts.writableFieldGids ?? []);
    this.onRequest = opts.onRequest;
  }

  /** Never print the token. */
  toJSON() {
    return { writeMode: this.writeMode, token: "[redacted]" };
  }

  assertWriteAllowed(method: Method, path: string, target?: WriteTarget): void {
    if (method === "GET") return;
    if (this.writeMode === "off") {
      throw new AsanaWriteBlockedError(
        `Asana is in read-only mode; blocked ${method} ${path}${target ? ` (${target.purpose})` : ""}`,
      );
    }
    if (!target || target.projectGids.length === 0) {
      throw new AsanaWriteBlockedError(`Write ${method} ${path} did not declare which project it affects`);
    }
    const notAllowed = target.projectGids.filter((g) => !this.writableProjects.has(g));
    if (notAllowed.length) {
      throw new AsanaWriteBlockedError(
        `Write ${method} ${path} (${target.purpose}) touches project(s) not approved for writes: ${notAllowed.join(", ")}`,
      );
    }
    for (const f of target.fieldGids ?? []) {
      if (!this.writableFields.has(f)) {
        throw new AsanaWriteBlockedError(`Write ${method} ${path} (${target.purpose}) changes field ${f}, which is not approved for writes`);
      }
    }
  }

  async request<T>(method: Method, path: string, opts: { query?: Record<string, string | number | boolean | undefined>; body?: unknown; target?: WriteTarget } = {}): Promise<{ data: T; next_page?: { offset: string } | null }> {
    this.assertWriteAllowed(method, path, opts.target);

    const url = new URL(ASANA_BASE_URL + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));

    const gate = method === "GET" ? this.readGate : this.writeGate;
    let attempt = 0;
    for (;;) {
      attempt++;
      const release = await gate.acquire();
      const started = Date.now();
      let res: Response;
      try {
        this.requestCount++;
        res = await this.fetchImpl(url, {
          method,
          headers: {
            ...(this.authViaProxy ? {} : { Authorization: `Bearer ${this.token}` }),
            Accept: "application/json",
            ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          body: opts.body !== undefined ? JSON.stringify({ data: opts.body }) : undefined,
        });
      } catch (err) {
        release();
        if (attempt > this.maxRetries) {
          throw new AsanaApiError(`Network error calling ${method} ${path}: ${(err as Error).message}`, 0, true, path);
        }
        await this.sleep(backoffMs(attempt));
        continue;
      }
      release();
      this.onRequest?.({ method, path, status: res.status, ms: Date.now() - started, attempt });

      if (res.ok) {
        if (res.status === 204) return { data: undefined as T };
        const json = (await res.json()) as { data: T; next_page?: { offset: string } | null };
        return json;
      }

      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt <= this.maxRetries) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const wait = res.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoffMs(attempt);
        await res.body?.cancel().catch(() => {});
        await this.sleep(wait);
        continue;
      }

      let errors: unknown;
      try {
        errors = ((await res.json()) as { errors?: unknown }).errors;
      } catch {
        errors = undefined;
      }
      const msg = Array.isArray(errors) && errors[0] && typeof errors[0] === "object" && "message" in errors[0] ? String((errors[0] as { message: unknown }).message) : res.statusText;
      throw new AsanaApiError(`Asana ${method} ${path} failed with ${res.status}: ${msg}`, res.status, retryable, path, errors);
    }
  }

  async get<T>(path: string, query?: Record<string, string | number | boolean | undefined>): Promise<T> {
    return (await this.request<T>("GET", path, { query })).data;
  }

  /** Iterate every item of a paginated collection (limit 100 per page). */
  async *paginate<T>(path: string, query: Record<string, string | number | boolean | undefined> = {}, startOffset?: string): AsyncGenerator<{ item: T; offset: string | undefined }> {
    let offset: string | undefined = startOffset;
    for (;;) {
      const page = await this.request<T[]>("GET", path, { query: { ...query, limit: 100, offset } });
      const next = page.next_page?.offset;
      for (const item of page.data) yield { item, offset: next };
      if (!next) return;
      offset = next;
    }
  }

  async getAll<T>(path: string, query: Record<string, string | number | boolean | undefined> = {}): Promise<T[]> {
    const out: T[] = [];
    for await (const { item } of this.paginate<T>(path, query)) out.push(item);
    return out;
  }

  // ---- Write helpers (all guarded) --------------------------------------

  updateTask(taskGid: string, data: Record<string, unknown>, target: WriteTarget) {
    return this.request<unknown>("PUT", `/tasks/${taskGid}`, { body: data, target });
  }

  createTask(data: Record<string, unknown>, target: WriteTarget) {
    return this.request<{ gid: string }>("POST", `/tasks`, { body: data, target });
  }

  createEnumOption(fieldGid: string, data: { name: string; insert_before?: string; insert_after?: string; color?: string }, target: WriteTarget) {
    return this.request<{ gid: string; name: string; enabled: boolean }>("POST", `/custom_fields/${fieldGid}/enum_options`, { body: data, target: { ...target, fieldGids: [fieldGid] } });
  }

  updateEnumOption(fieldGid: string, optionGid: string, data: { name?: string; enabled?: boolean }, target: WriteTarget) {
    return this.request<{ gid: string; name: string; enabled: boolean }>("PUT", `/enum_options/${optionGid}`, { body: data, target: { ...target, fieldGids: [fieldGid] } });
  }
}

export function backoffMs(attempt: number): number {
  const base = Math.min(60_000, 1000 * 2 ** (attempt - 1));
  return Math.round(base / 2 + Math.random() * (base / 2));
}

export function isRetryable(err: unknown): boolean {
  return err instanceof AsanaApiError && err.retryable;
}
