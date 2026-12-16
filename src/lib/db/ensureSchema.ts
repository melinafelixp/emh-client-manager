import { q } from "@/lib/db/pool";

/**
 * Additive schema changes applied automatically on first use, so no manual SQL step is needed.
 * Each statement is idempotent. Mirrors supabase/migrations/0002_*.sql.
 */
let done = false;
export async function ensureSchema() {
  if (done) return;
  await q("alter table asana_projects add column if not exists field_gids text[]");
  done = true;
}
