import { Pool, type PoolClient, type QueryResultRow } from "pg";

/**
 * Server-only Postgres access (Supabase connection string). Using pg directly
 * gives real transactions, which supabase-js does not offer.
 */
let pool: Pool | null = null;

export function getPool(): Pool {
  if (!pool) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not configured");
    // TLS is controlled by the connection string (append ?sslmode=require for Supabase).
    pool = new Pool({ connectionString: url, max: Number(process.env.DB_POOL_MAX ?? 5) });
  }
  return pool;
}

export function setPoolForTests(p: Pool) {
  pool = p;
}

export type Db = Pick<PoolClient, "query">;

export async function q<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = [], db: Db = getPool()): Promise<T[]> {
  return (await db.query<T>(sql, params)).rows;
}

export async function q1<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = [], db: Db = getPool()): Promise<T | null> {
  return (await db.query<T>(sql, params)).rows[0] ?? null;
}

export async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await getPool().connect();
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
