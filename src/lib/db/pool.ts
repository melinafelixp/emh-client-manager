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
    // Supabase presents a certificate from its own CA, which Node does not trust by default.
    // node-postgres treats sslmode=require as "verify the certificate", which then fails.
    // For remote hosts we always encrypt; certificate verification is on only when DATABASE_CA_CERT is provided.
    const u = new URL(url);
    const local = ["localhost", "127.0.0.1", "::1", ""].includes(u.hostname);
    u.searchParams.delete("sslmode");
    const ca = process.env.DATABASE_CA_CERT?.replace(/\\n/g, "\n");
    pool = new Pool({
      connectionString: u.toString(),
      max: Number(process.env.DB_POOL_MAX ?? 5),
      ssl: local ? undefined : ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: false },
    });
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
