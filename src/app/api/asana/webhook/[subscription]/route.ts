import { NextResponse } from "next/server";
import { q, q1 } from "@/lib/db/pool";
import { enqueue } from "@/lib/db/queue";
import { eventKey, taskGidFromEvent, verifySignature } from "@/lib/automation/webhook";
import type { AsanaWebhookEvent } from "@/lib/asana/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Asana webhook receiver. One URL per subscription so the right secret is used.
 * Responds quickly: events are only recorded and queued; processing happens in the worker.
 */
export async function POST(req: Request, ctx: { params: Promise<{ subscription: string }> }) {
  const { subscription } = await ctx.params;
  if (!/^[0-9a-f-]{36}$/i.test(subscription)) return new NextResponse(null, { status: 404 });
  const sub = await q1<{ id: string; secret: string | null; active: boolean; resource_gid: string }>("select id, secret, active, resource_gid from webhook_subscriptions where id = $1", [subscription]);
  if (!sub) return new NextResponse(null, { status: 410 }); // tells Asana to delete an orphaned webhook

  // Handshake: accept only while we are expecting one (no secret stored yet).
  const handshake = req.headers.get("x-hook-secret");
  if (handshake) {
    if (sub.secret) return new NextResponse(null, { status: 403 });
    await q("update webhook_subscriptions set secret = $2, active = true, last_heartbeat_at = now() where id = $1 and secret is null", [sub.id, handshake]);
    return new NextResponse(null, { status: 200, headers: { "X-Hook-Secret": handshake } });
  }

  const raw = await req.text();
  if (!sub.secret || !verifySignature(raw, req.headers.get("x-hook-signature"), sub.secret)) {
    return new NextResponse(null, { status: 401 });
  }
  let events: AsanaWebhookEvent[] = [];
  try {
    events = (JSON.parse(raw) as { events?: AsanaWebhookEvent[] }).events ?? [];
  } catch {
    return new NextResponse(null, { status: 400 });
  }
  await q("update webhook_subscriptions set last_heartbeat_at = now(), last_event_at = case when $2 then now() else last_event_at end where id = $1", [sub.id, events.length > 0]);

  for (const e of events) {
    const key = eventKey(sub.id, e);
    const inserted = await q("insert into webhook_events (subscription_id, event_key, payload) values ($1,$2,$3) on conflict (event_key) do nothing returning id", [sub.id, key, JSON.stringify(e)]);
    if (!inserted.length) continue; // duplicate delivery
    const gid = taskGidFromEvent(e);
    // A short delay lets a burst of edits (form submission writes several fields) collapse into one job.
    if (gid) await enqueue("process_task", `process_task:${gid}`, { taskGid: gid, projectGid: sub.resource_gid, delaySeconds: 20 });
  }
  return new NextResponse(null, { status: 200 });
}
