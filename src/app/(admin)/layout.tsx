import { requireUser } from "@/lib/auth";
import { navCounts } from "@/lib/db/queries";
import { getSettings } from "@/lib/db/settings";
import { effectiveWriteMode, serverEnv } from "@/lib/env";
import { Nav } from "@/components/Nav";
import { setPaused } from "@/app/actions";
import { ActionError } from "@/components/ActionError";
import { Suspense } from "react";

export const dynamic = "force-dynamic";

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  const [counts, settings] = await Promise.all([navCounts(), getSettings()]);
  const mode = effectiveWriteMode(serverEnv().ASANA_WRITE_MODE, settings.asana_write_mode);
  return (
    <div className="shell">
      <aside className="side">
        <div className="logo">
          EMH Client Manager
          <small>Elevate Media House / Dealer Media House</small>
        </div>
        <Nav counts={counts} />
        <div className="foot">
          <div>{user.displayName ?? user.email}</div>
          <div>Role: {user.role}</div>
          <div>Asana writes: {mode === "off" ? "read-only" : mode.replace("_", " ")}</div>
        </div>
      </aside>
      <main className="main">
        {settings.automation_paused ? (
          <div className="banner warn spread">
            <span><strong>Automation is paused.</strong> New jobs are queued but nothing is written to Asana.</span>
            {user.role !== "viewer" && user.role !== "reviewer" && (
              <form action={setPaused}><input type="hidden" name="paused" value="false" /><button className="btn small">Resume automation</button></form>
            )}
          </div>
        ) : (
          <div className="banner info spread">
            <span>Automation is running.</span>
            {user.role !== "viewer" && user.role !== "reviewer" && (
              <form action={setPaused}><input type="hidden" name="paused" value="true" /><button className="btn small danger">Pause all automation</button></form>
            )}
          </div>
        )}
        <Suspense fallback={null}><ActionError /></Suspense>
        {children}
      </main>
    </div>
  );
}
