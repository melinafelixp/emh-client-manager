import "server-only";
import { redirect } from "next/navigation";
import { q1 } from "@/lib/db/pool";
import { supabaseServer } from "@/lib/supabase/server";

export type Role = "viewer" | "reviewer" | "admin" | "owner";
const RANK: Record<Role, number> = { viewer: 0, reviewer: 1, admin: 2, owner: 3 };

export interface AppUser {
  id: string;
  email: string;
  role: Role;
  displayName: string | null;
}

const DEV_USER_ID = "00000000-0000-0000-0000-00000000d0e5";

/**
 * Permissions:
 *  viewer   - read everything
 *  reviewer - decide review items, approve candidate groups and registrations
 *  admin    - edit clients, project mappings, settings (except the items below)
 *  owner    - Asana write mode, enable automation on a project, unlock production code sequences, manage users
 */
export async function currentUser(): Promise<AppUser | null> {
  if (process.env.DEV_AUTH_BYPASS === "true") {
    if (process.env.NODE_ENV === "production") throw new Error("DEV_AUTH_BYPASS is not allowed in production");
    await q1("insert into app_users (id, email, role, display_name) values ($1, 'dev@localhost', 'owner', 'Local developer') on conflict (id) do nothing", [DEV_USER_ID]);
    return { id: DEV_USER_ID, email: "dev@localhost", role: "owner", displayName: "Local developer" };
  }
  const sb = await supabaseServer();
  const { data } = await sb.auth.getUser();
  if (!data.user) return null;
  const row = await q1<{ id: string; email: string; role: Role; display_name: string | null; active: boolean }>("select id, email, role, display_name, active from app_users where id = $1", [data.user.id]);
  if (!row || !row.active) return null;
  return { id: row.id, email: row.email, role: row.role, displayName: row.display_name };
}

export async function requireUser(min: Role = "viewer"): Promise<AppUser> {
  const u = await currentUser();
  if (!u) redirect("/login");
  if (RANK[u.role] < RANK[min]) throw new Error(`This action needs the ${min} role`);
  return u;
}

export function can(u: AppUser | null, min: Role) {
  return !!u && RANK[u.role] >= RANK[min];
}
