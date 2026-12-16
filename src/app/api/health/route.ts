import { NextResponse } from "next/server";
import { q1 } from "@/lib/db/pool";

import { recentErrors } from "@/lib/errors/record";

export const dynamic = "force-dynamic";

/** Unauthenticated liveness check for uptime monitors. Returns counts only, no client data. */
/** Shape checks on configuration. Reports true/false only, never values. */
function configChecks() {
  const e = process.env;
  const db = e.DATABASE_URL ?? "";
  return {
    DATABASE_URL_set: !!db,
    DATABASE_URL_looks_like_postgres: /^postgres(ql)?:\/\//.test(db),
    DATABASE_URL_password_filled_in: !!db && !/\[YOUR-PASSWORD\]/i.test(db),
    SUPABASE_URL_looks_right: /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/.test(e.NEXT_PUBLIC_SUPABASE_URL ?? ""),
    SUPABASE_ANON_KEY_set: (e.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "").length > 20,
    ASANA_ACCESS_TOKEN_set: !!e.ASANA_ACCESS_TOKEN,
    ASANA_WRITE_MODE: ["off", "test_only", "production"].includes(e.ASANA_WRITE_MODE ?? "off") ? (e.ASANA_WRITE_MODE ?? "off (default)") : "INVALID",
    CRON_SECRET_set: (e.CRON_SECRET ?? "").length >= 16,
    ...dbShape(db),
  };
}

/** Which kind of Supabase connection string this is (no values). */
function dbShape(db: string) {
  try {
    const u = new URL(db);
    return {
      DB_host_kind: u.hostname.endsWith("pooler.supabase.com") ? "pooler" : u.hostname.startsWith("db.") ? "direct" : "other",
      DB_port: u.port || "5432",
      DB_user_has_project_ref: /^postgres\.[a-z0-9]+$/.test(decodeURIComponent(u.username)),
      DB_password_length: decodeURIComponent(u.password).length,
      DB_password_has_brackets: /[\[\]]/.test(decodeURIComponent(u.password)),
      DB_password_has_spaces: /\s/.test(decodeURIComponent(u.password)),
      DB_extra_text_after_url: /\s/.test(db.trim()),
    };
  } catch {
    return { DB_url_parse_error: true };
  }
}

export async function GET() {
  const config = configChecks();
  try {
    const r = await q1<{ failed: number; oldest_queued_minutes: number | null; last_poll_minutes: number | null }>(
      `select (select count(*) from processing_jobs where status in ('failed','dead'))::int as failed,
              (select extract(epoch from now() - min(run_after)) / 60 from processing_jobs where status = 'queued' and run_after < now())::int as oldest_queued_minutes,
              (select extract(epoch from now() - max(finished_at)) / 60 from sync_runs where kind = 'poll_projects')::int as last_poll_minutes`,
    );
    const errs = await recentErrors(5);
    const recent_errors = errs.map((x) => ({ at: x.at, ref: x.digest, path: x.path, method: x.method, kind: x.kind, route: x.action, name: x.name, code: x.code, message: x.message, where: x.stack }));
    const healthy = (r?.oldest_queued_minutes ?? 0) < 15 && (r?.last_poll_minutes ?? 0) < 20;
    return NextResponse.json({ ok: healthy, ...r, recent_errors, config }, { status: healthy ? 200 : 503 });
  } catch (e) {
    // Error codes only (never messages), so nothing sensitive is exposed.
    const err = e as { code?: string; message?: string };
    const hints: Record<string, string> = {
      "28P01": "database password rejected (check DATABASE_URL)",
      "42P01": "tables missing (run supabase/migrations/0001_init.sql in the Supabase SQL editor)",
      "3D000": "database name not found (check DATABASE_URL)",
      ENOTFOUND: "database host not found (use the Session pooler connection string)",
      ECONNREFUSED: "database refused the connection",
      ETIMEDOUT: "database connection timed out (use the Session pooler connection string)",
      SELF_SIGNED_CERT_IN_CHAIN: "TLS certificate rejected",
      XX000: "pooler rejected the user (the user should look like postgres.<project-ref>)",
    };
    const code = err.code ?? (process.env.DATABASE_URL ? "unknown" : "DATABASE_URL missing");
    return NextResponse.json({ ok: false, error: "database unavailable", code, hint: /max clients|too many clients/i.test(err.message ?? "") ? "database connection limit reached (pooler session mode)" : hints[code] ?? null,
      // Pooler (XX000) messages are generic, e.g. "Tenant or user not found"; strip anything URL-like just in case.
      detail: code === "XX000" ? (err.message ?? "").replace(/\S*[@:/]\S*/g, "[..]").slice(0, 120) : undefined, config }, { status: 503 });
  }
}
