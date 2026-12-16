import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { runWorkerOnce, scheduleRecurring } from "@/lib/automation/runner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function authorized(req: Request) {
  const secret = process.env.CRON_SECRET;
  const got = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!secret || !got) return false;
  const a = Buffer.from(secret);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Called every minute by the scheduler (Vercel Cron, Supabase pg_cron + pg_net, or any HTTP cron). */
export async function GET(req: Request) {
  if (!authorized(req)) return new NextResponse(null, { status: 401 });
  try {
    await scheduleRecurring();
    const result = await runWorkerOnce({ workerId: `cron-${Date.now()}`, deadlineMs: 50_000 });
    return NextResponse.json(result);
  } catch (e) {
    // Jobs stay queued; the next run picks them up. The health endpoint reports a growing backlog.
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : "worker error" }, { status: 503 });
  }
}
