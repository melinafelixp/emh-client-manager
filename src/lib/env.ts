import { z } from "zod";

export const WRITE_MODES = ["off", "test_only", "production"] as const;
export type WriteMode = (typeof WRITE_MODES)[number];

const schema = z.object({
  ASANA_ACCESS_TOKEN: z.string().min(10).optional(),
  ASANA_WORKSPACE_GID: z.string().optional(),
  ASANA_WRITE_MODE: z.enum(WRITE_MODES).default("off"),
  DATABASE_URL: z.string().optional(),
  NEXT_PUBLIC_SUPABASE_URL: z.string().optional(),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().optional(),
  CRON_SECRET: z.string().optional(),
  APP_BASE_URL: z.string().optional(),
  NOTIFY_WEBHOOK_URL: z.string().optional(),
  DEV_AUTH_BYPASS: z.string().optional(),
  NODE_ENV: z.string().optional(),
});

export type ServerEnv = z.infer<typeof schema>;

let cached: ServerEnv | null = null;

/** Server-side environment. Never import this from a client component. */
export function serverEnv(): ServerEnv {
  if (!cached) cached = schema.parse(process.env);
  return cached;
}

export function requireEnv<K extends keyof ServerEnv>(key: K): NonNullable<ServerEnv[K]> {
  const v = serverEnv()[key];
  if (v === undefined || v === null || v === "") throw new Error(`Missing required environment variable ${String(key)}`);
  return v as NonNullable<ServerEnv[K]>;
}

/** The effective write mode is the stricter of the env ceiling and the in-app setting. */
export function effectiveWriteMode(envMode: WriteMode, appSetting: WriteMode): WriteMode {
  const rank: Record<WriteMode, number> = { off: 0, test_only: 1, production: 2 };
  return rank[envMode] <= rank[appSetting] ? envMode : appSetting;
}
