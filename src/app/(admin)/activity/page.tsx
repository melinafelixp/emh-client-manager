import { listActivity } from "@/lib/db/queries";
import { Badge, Empty, Json, PageHeader, TaskLink, When } from "@/components/ui";
import { can, currentUser } from "@/lib/auth";
import { reprocessTask, retryJobAction, retryAllFailed } from "@/app/actions";

export default async function Activity({ searchParams }: { searchParams: Promise<{ outcome?: string; task?: string }> }) {
  const sp = await searchParams;
  const [{ audit, jobs }, user] = await Promise.all([listActivity(sp), currentUser()]);
  const admin = can(user, "admin");
  return (
    <>
      <PageHeader title="Automation Activity" sub="Every change the system makes, with before and after values." actions={can(user, "admin") ? <form action={retryAllFailed}><button className="btn small">Retry all failed jobs</button></form> : undefined} />
      <div className="grid c2">
        <div className="card">
          <h2>Queue</h2>
          {jobs.length === 0 ? <Empty>The queue is empty.</Empty> : (
            <table><thead><tr><th>Job</th><th>Task</th><th>Status</th><th className="num">Tries</th><th>Last error</th><th></th></tr></thead><tbody>
              {jobs.map((j) => (
                <tr key={j.id}><td className="small">{j.kind}<div className="muted"><When at={j.updated_at} /></div></td><td><TaskLink gid={j.task_gid} /></td><td><Badge value={j.status} /></td><td className="num">{j.attempts}</td><td className="small">{j.last_error ?? ""}</td>
                  <td>{admin && ["failed", "dead"].includes(j.status) && <form action={retryJobAction}><input type="hidden" name="id" value={j.id} /><button className="btn small">Retry</button></form>}</td></tr>
              ))}
            </tbody></table>
          )}
        </div>
        <div className="card">
          <h2>Tools</h2>
          {admin && (
            <form action={reprocessTask} className="row"><input type="text" name="task" placeholder="Asana task GID" /><button className="btn">Re-process task</button></form>
          )}
          <p className="muted small">Re-processing is safe: the processor compares the task with what it should look like and only writes the differences.</p>
          <form className="row" style={{ marginTop: 12 }}>
            <select key={String(sp.outcome ?? "")} name="outcome" defaultValue={sp.outcome ?? ""}><option value="">All outcomes</option><option value="ok">OK</option><option value="skipped">Skipped</option><option value="error">Errors</option></select>
            <input type="text" name="task" placeholder="Filter by task GID" defaultValue={sp.task} />
            <button className="btn">Filter log</button>
          </form>
        </div>
      </div>
      <div className="table-wrap" style={{ marginTop: 14 }}>
        {audit.length === 0 ? <Empty>No activity yet.</Empty> : (
          <table><thead><tr><th>When</th><th>Action</th><th>Actor</th><th>Task</th><th>Outcome</th><th>Before</th><th>After</th></tr></thead><tbody>
            {audit.map((a) => (
              <tr key={a.id}><td className="small"><When at={a.occurred_at} /></td><td>{a.action}{a.error && <div className="small" style={{ color: "var(--bad)" }}>{a.error}</div>}</td><td className="small">{a.actor_type}</td>
                <td><TaskLink gid={a.asana_task_gid} /></td><td><Badge value={a.outcome} /></td><td><Json value={a.before} /></td><td><Json value={a.after} /></td></tr>
            ))}
          </tbody></table>
        )}
      </div>
    </>
  );
}
