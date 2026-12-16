import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { attachDatabasePool } from "@vercel/functions";

/**
 * Server-only Postgres access (Supabase connection string). Using pg directly
 * gives real transactions, which supabase-js does not offer.
 */
let pool: Pool | null = null;

export function getPool(): Pool {
  if (!pool) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not configured");
    // Supabase presents a certificate from its own CA, which Node does not trust by default.
    // node-postgres treats sslmode=require as "verify the certificate", which then fails.
    // For remote hosts we always encrypt; certificate verification is on only when DATABASE_CA_CERT is provided.
    const u = new URL(url);
    const local = ["localhost", "127.0.0.1", "::1", ""].includes(u.hostname);
    u.searchParams.delete("sslmode");
    // Supabase's pooler on port 5432 is "session mode", which allows only ~15 clients in total.
    // Serverless functions open many short-lived connections, so we always use "transaction mode"
    // (port 6543), which is built for this. Our queries don't rely on session state.
    if (u.hostname.endsWith(".pooler.supabase.com") && (u.port === "5432" || u.port === "") && process.env.DB_KEEP_SESSION_MODE !== "true") {
      u.port = "6543";
    }
    const ca = process.env.DATABASE_CA_CERT?.replace(/\\n/g, "\n");
    pool = new Pool({
      connectionString: u.toString(),
      max: Number(process.env.DB_POOL_MAX ?? 3),
      idleTimeoutMillis: 5_000,
      connectionTimeoutMillis: 10_000,
      ssl: local ? undefined : ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: false },
    });
    pool.on("error", (e) => console.error("[db] idle client error", e.message));
    // Lets Vercel close idle connections before a function instance is frozen.
    if (process.env.VERCEL) attachDatabasePool(pool);
  }
  return pool;
}

export function setPoolForTests(p: Pool) {
  pool = p;
}

export type Db = Pick<PoolClient, "query">;

/** True for errors raised while *opening* a connection, i.e. before any SQL ran, so retrying is safe. */
export function isConnectError(e: unknown): boolean {
  const m = String((e as { message?: string })?.message ?? "");
  const code = (e as { code?: string })?.code;
  return code === "53300" || code === "ECONNREFUSED" || /max clients reached|too many clients|remaining connection slots|timeout exceeded when trying to connect|Connection terminated due to connection timeout/i.test(m);
}

async function withConnectRetry<T>(run: () => Promise<T>): Promise<T> {
  let delay = 200;
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (e) {
      if (attempt >= 5 || !isConnectError(e)) throw e;
      await new Promise((r) => setTimeout(r, delay + Math.random() * 100));
      delay *= 2;
    }
  }
}

export async function q<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = [], db?: Db): Promise<T[]> {
  if (db && !(db instanceof Pool)) return (await db.query<T>(sql, params)).rows;
  const target = (db as Pool | undefined) ?? getPool();
  return withConnectRetry(async () => (await target.query<T>(sql, params)).rows);
}

export async function q1<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = [], db?: Db): Promise<T | null> {
  return (await q<T>(sql, params, db))[0] ?? null;
}

export async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await withConnectRetry(() => getPool().connect());
  try {
    await c.query("begin");
    const out = await fn(c);
    await c.query("commit");
    return out;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
