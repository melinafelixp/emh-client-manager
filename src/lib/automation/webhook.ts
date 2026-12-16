import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { AsanaWebhookEvent } from "@/lib/asana/types";

/**
 * Asana webhook helpers.
 * Docs: https://developers.asana.com/docs/webhooks-guide
 *  - Handshake: Asana sends X-Hook-Secret; echo it back with 200/204 and store it.
 *  - Every later delivery carries X-Hook-Signature = hex HMAC-SHA256(secret, raw body).
 *  - Delivery is at-most-once, so a polling sweep backs this up (see reconcile/poll).
 */

export function verifySignature(rawBody: string, signature: string | null, secret: string): boolean {
  if (!signature || !secret) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature.trim(), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Stable key for event de-duplication (Asana can deliver the same event more than once on retry). */
export function eventKey(webhookId: string, e: AsanaWebhookEvent): string {
  return createHash("sha256")
    .update(JSON.stringify([webhookId, e.resource?.gid, e.resource?.resource_type, e.action, e.created_at, e.parent?.gid ?? null, e.change?.field ?? null, e.user?.gid ?? null]))
    .digest("hex");
}

/**
 * Which task (if any) an event asks us to look at. Task "added" to a project and
 * task "changed" both lead to (re)processing; the processor itself decides whether
 * anything needs to change, so over-triggering is harmless.
 */
export function taskGidFromEvent(e: AsanaWebhookEvent): string | null {
  if (e.resource?.resource_type !== "task") return null;
  if (e.resource.resource_subtype && e.resource.resource_subtype !== "default_task") return null;
  if (!["added", "changed", "undeleted"].includes(e.action)) return null;
  return e.resource.gid;
}

/** Filters to register on project webhooks so we only receive task activity. */
export const PROJECT_WEBHOOK_FILTERS = [
  { resource_type: "task", action: "added" },
  { resource_type: "task", action: "changed" },
  { resource_type: "task", action: "undeleted" },
];
