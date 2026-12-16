import { overview } from "@/lib/db/queries";
import { Badge, Empty, Meter, PageHeader, Stat, TaskLink, When } from "@/components/ui";
import { runReconcileNow } from "@/app/actions";

export default async function Overview() {
  const { counts: c, lastRuns, webhooks, recent, capacity } = await overview();
  const poll = lastRuns.find((r) => r.kind === "poll_projects");
  const recon = lastRuns.find((r) => r.kind === "reconcile");
  const pollStale = !poll?.finished_at || Date.now() - new Date(poll.finished_at).getTime() > 15 * 60_000;
  return (
    <>
      <PageHeader title="Overview" sub="Client identity registry and Asana automation health" actions={<form action={runReconcileNow}><button className="btn">Run reconciliation now</button></form>} />
      <div className="grid k4">
        <Stat label="Active clients" value={c.active_clients} sub={`${c.all_clients} production relationships, ${c.test_clients} test`} href="/clients" />
        <Stat label="Connected projects" value={c.enabled_projects} sub={`${c.known_projects} discovered in Asana`} href="/projects" />
        <Stat label="Pending verification" value={c.pending_registrations} sub="New client registrations" href="/review?kind=new_client_registration" />
        <Stat label="Potential duplicates" value={c.potential_duplicates} href="/review?kind=duplicate_candidate" />
        <Stat label="Jobs processed (30 days)" value={c.processed_30d} sub={`${c.queued_jobs} queued or waiting`} href="/activity" />
        <Stat label="Failed jobs" value={c.failed_jobs} sub={c.failed_jobs ? "Needs attention" : "None"} href="/activity?outcome=error" />
        <Stat label="Sync differences" value={c.sync_conflicts} sub="Registry vs Asana" href="/review?kind=sync_conflict" />
        <Stat label="Open review items" value={c.open_reviews} href="/review" />
      </div>

      <div className="grid c2" style={{ marginTop: 14 }}>
        <div className="card">
          <h2>Synchronization health</h2>
          <dl className="kv">
            <dt>Polling sweep</dt>
            <dd>{poll ? <><When at={poll.finished_at} /> {pollStale ? <Badge value="failed" label="stale" /> : <Badge value="ok" />}</> : <span className="muted">not run yet</span>}</dd>
            <dt>Reconciliation</dt>
            <dd>{recon ? <><When at={recon.finished_at} /> <span className="muted">({String(recon.summary?.differences ?? 0)} differences)</span></> : <span className="muted">not run yet</span>}</dd>
            <dt>Webhooks</dt>
            <dd>
              {webhooks.length === 0 ? <span className="muted">none registered (polling only)</span> : webhooks.map((w) => (
                <div key={w.resource_gid}><span className="mono">{w.resource_gid}</span> {w.active ? <Badge value="ok" label="active" /> : <Badge value="failed" label="inactive" />} <span className="muted small">heartbeat <When at={w.last_heartbeat_at} /></span></div>
              ))}
            </dd>
          </dl>
          <h3>Dropdown capacity</h3>
          {capacity.length === 0 ? <p className="muted small">No selection dropdowns registered yet.</p> : (
            <table><tbody>{capacity.map((f) => (
              <tr key={f.field_name}><td>{f.field_name}</td><td className="num">{f.total} / {f.limit}</td><td><Meter value={f.total} max={f.limit} /></td></tr>
            ))}</tbody></table>
          )}
        </div>
        <div className="card">
          <h2>Recent activity <a className="small" href="/activity">View all</a></h2>
          {recent.length === 0 ? <Empty>No activity yet.</Empty> : (
            <table><tbody>{recent.map((r, i) => (
              <tr key={i}><td className="small muted"><When at={r.occurred_at} /></td><td>{r.action}</td><td><TaskLink gid={r.asana_task_gid} /></td><td><Badge value={r.outcome} /></td></tr>
            ))}</tbody></table>
          )}
        </div>
      </div>
    </>
  );
}
