/**
 * Long-running worker for hosts that keep a process alive (Railway, Fly.io, Render, a VM).
 * Equivalent to calling /api/cron/worker every 15 seconds. Safe to run more than one.
 */
import { loadEnv } from "./load-env";
loadEnv();

async function main() {
  const { runWorkerOnce, scheduleRecurring } = await import("../src/lib/automation/runner");
  const id = `worker-${process.pid}`;
  let stopping = false;
  process.on("SIGTERM", () => (stopping = true));
  process.on("SIGINT", () => (stopping = true));
  console.log(`${id} started`);
  while (!stopping) {
    try {
      await scheduleRecurring();
      const r = await runWorkerOnce({ workerId: id, deadlineMs: 45_000 });
      if (Object.keys(r.summary).length) console.log(new Date().toISOString(), JSON.stringify(r.summary));
    } catch (e) {
      console.error(new Date().toISOString(), "worker error:", e instanceof Error ? e.message : e);
    }
    await new Promise((r) => setTimeout(r, 15_000));
  }
  console.log(`${id} stopped`);
  process.exit(0);
}
main();
