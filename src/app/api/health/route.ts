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
  } catch {
    return NextResponse.json({ ok: false, error: "database unavailable" }, { status: 503 });
  }
}
