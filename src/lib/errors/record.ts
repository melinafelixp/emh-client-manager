import { q } from "@/lib/db/pool";

/** Strips anything that could carry client data from an error message before it is stored. */
export function sanitizeError(message: string): string {
  return message
    .replace(/Key \(.*$/s, "Key (…)")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
    .replace(/postgres(ql)?:\/\/\S+/gi, "<db-url>")
    .replace(/(token|secret|password|authorization)\S*/gi, "<redacted>")
    .slice(0, 400);
}

let ensured = false;
async function ensureTable() {
  if (ensured) return;
  await q(`create table if not exists app_errors (
    id bigserial primary key,
    at timestamptz not null default now(),
    digest text, path text, method text, kind text, action text, name text, code text, message text, stack text
  )`);
  await q("alter table app_errors enable row level security");
  ensured = true;
}

export async function recordError(e: unknown, info: { digest?: string; path?: string; method?: string; kind?: string; action?: string }) {
  try {
    await ensureTable();
    const err = e as { name?: string; message?: string; code?: string; stack?: string; digest?: string } | null;
    await q(
      "insert into app_errors (digest, path, method, kind, action, name, code, message, stack) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [
        info.digest ?? err?.digest ?? null,
        (info.path ?? "").split("?")[0].slice(0, 200),
        info.method ?? null,
        info.kind ?? null,
        info.action ?? null,
        err?.name ?? null,
        err?.code ?? null,
        sanitizeError(String(err?.message ?? e)),
        sanitizeError((err?.stack ?? "").split("\n").slice(1, 8).join("\n")),
      ],
    );
    await q("delete from app_errors where at < now() - interval '30 days'");
  } catch (inner) {
    console.error("[recordError] could not store error", inner);
  }
}

export async function recentErrors(limit = 5) {
  try {
    await ensureTable();
    return await q<{ at: string; digest: string | null; path: string; method: string | null; kind: string | null; action: string | null; name: string | null; code: string | null; message: string; stack: string }>(
      "select at, digest, path, method, kind, action, name, code, message, stack from app_errors order by at desc limit $1",
      [limit],
    );
  } catch {
    return [];
  }
}
