import { q, q1, type Db } from "./pool";
import type { WriteMode } from "@/lib/env";

export interface AppSettings {
  automation_paused: boolean;
  asana_write_mode: WriteMode;
  new_client_auto_approval: boolean;
  naming: { task_template: string; suffix_enabled: boolean; suffix_separator: string; month_format: string; dropdown_template: string };
  reconciliation: { interval_minutes: number; full_directory_sync_hours: number };
  dropdown_capacity: { limit: number; warn_at: number; block_at: number };
  notifications: { email_recipients: string[]; notify_on: string[] };
}

export async function getSettings(db?: Db): Promise<AppSettings> {
  const rows = await q<{ key: string; value: unknown }>("select key, value from app_settings", [], db);
  return Object.fromEntries(rows.map((r) => [r.key, r.value])) as unknown as AppSettings;
}

export async function setSetting(key: keyof AppSettings, value: unknown, userId: string | null, db?: Db) {
  const before = await q1<{ value: unknown }>("select value from app_settings where key = $1", [key], db);
  await q("insert into app_settings (key, value, updated_by, updated_at) values ($1, $2, $3, now()) on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()", [key, JSON.stringify(value), userId], db);
  await q("insert into audit_log (actor_type, actor_id, action, entity_type, entity_id, before, after) values ('user', $1, 'settings.update', 'setting', $2, $3, $4)", [userId, key, JSON.stringify(before?.value ?? null), JSON.stringify(value)], db);
}
