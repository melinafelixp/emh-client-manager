import { NextResponse } from "next/server";
import { q1 } from "@/lib/db/pool";

export const dynamic = "force-dynamic";

/** Unauthenticated liveness check for uptime monitors. Returns counts only, no client data. */
export async function GET() {
  try {
    const r = await q1<{ failed: number; oldest_queued_minutes: number | null; last_poll_minutes: number | null }>(
      `select (select count(*) from processing_jobs where status in ('failed','dead'))::int as failed,
              (select extract(epoch from now() - min(run_after)) / 60 from processing_jobs where status = 'queued' and run_after < now())::int as oldest_queued_minutes,
              (select extract(epoch from now() - max(finished_at)) / 60 from sync_runs where kind = 'poll_projects')::int as last_poll_minutes`,
    );
    const healthy = (r?.oldest_queued_minutes ?? 0) < 15 && (r?.last_poll_minutes ?? 0) < 20;
    return NextResponse.json({ ok: healthy, ...r }, { status: healthy ? 200 : 503 });
  } catch (e) {
    // Error codes only (never messages), so nothing sensitive is exposed.
    const err = e as { code?: string };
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
    return NextResponse.json({ ok: false, error: "database unavailable", code, hint: hints[code] ?? null }, { status: 503 });
  }
}
