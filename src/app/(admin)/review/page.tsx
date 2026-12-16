import { listReview } from "@/lib/db/queries";
import { Badge, Empty, Json, PageHeader, TaskLink, When } from "@/components/ui";
import { can, currentUser } from "@/lib/auth";
import { decideRegistrationAction, resolveReview, retryAllFailed } from "@/app/actions";

const KINDS = [
  ["", "All"], ["new_client_registration", "New clients"], ["duplicate_candidate", "Potential duplicates"], ["sync_conflict", "Sync differences"],
  ["missing_information", "Missing information"], ["automation_failure", "Automation failures"], ["capacity_warning", "Capacity"],
];

type Suggestion = { code: string; name: string; agency: string; score: number; reasons: string[]; conflicts: string[] };

export default async function Review({ searchParams }: { searchParams: Promise<{ kind?: string; status?: string }> }) {
  const sp = await searchParams;
  const [items, user] = await Promise.all([listReview(sp.kind, sp.status ?? "open"), currentUser()]);
  const reviewer = can(user, "reviewer");
  return (
    <>
      <PageHeader title="Review Queue" sub="Everything the automation will not decide on its own." actions={can(user, "admin") ? <form action={retryAllFailed}><button className="btn small">Retry all failed jobs</button></form> : undefined} />
      <div className="row" style={{ marginBottom: 12 }}>
        {KINDS.map(([v, l]) => <a key={v} href={`?kind=${v}`} className={`btn small ${(sp.kind ?? "") === v ? "primary" : ""}`}>{l}</a>)}
        <a href={`?kind=${sp.kind ?? ""}&status=${sp.status === "resolved" ? "open" : "resolved"}`} className="btn small">{sp.status === "resolved" ? "Show open" : "Show resolved"}</a>
      </div>
      {items.length === 0 ? <div className="card"><Empty>Nothing to review.</Empty></div> : items.map((it) => {
        const p = it.payload as { submitted?: { name: string; domain?: string; city?: string; state?: string }; suggestions?: Suggestion[]; missing?: string[] };
        const isRegistration = !!it.registration_id && (it.kind === "new_client_registration" || it.kind === "duplicate_candidate");
        return (
          <div className="card" key={it.id} style={{ marginBottom: 10 }}>
            <div className="spread">
              <div><Badge value={it.kind} /> <strong>{it.title}</strong></div>
              <div className="small muted"><When at={it.created_at} /> {it.task_gid && <>· task <TaskLink gid={it.task_gid} /></>}</div>
            </div>
            {p.submitted && <div className="small" style={{ marginTop: 6 }}>Submitted: <strong>{p.submitted.name}</strong> {[p.submitted.domain, p.submitted.city, p.submitted.state].filter(Boolean).join(" · ")}</div>}
            {p.suggestions && p.suggestions.length > 0 && (
              <table style={{ marginTop: 8 }}><thead><tr><th>Possible match</th><th className="num">Score</th><th>Why</th></tr></thead><tbody>
                {p.suggestions.map((s) => <tr key={s.code}><td className="mono">{s.code} <span style={{ fontFamily: "inherit" }}>{s.name}</span> <span className="badge">{s.agency}</span></td><td className="num">{s.score}%</td><td><ul className="reasons">{s.reasons.map((r, i) => <li key={i}>{r}</li>)}{s.conflicts.map((c) => <li key={c} className="neg">{c.replace(/_/g, " ")}</li>)}</ul></td></tr>)}
              </tbody></table>
            )}
            {!isRegistration && it.kind !== "duplicate_candidate" && <div style={{ marginTop: 6 }}><Json value={it.payload} /></div>}
            {reviewer && it.status === "open" && (
              <div className="row" style={{ marginTop: 10 }}>
                {isRegistration ? (
                  <>
                    <form action={decideRegistrationAction} className="row"><input type="hidden" name="registration" value={it.registration_id!} /><input type="hidden" name="action" value="create" /><input type="text" name="name" defaultValue={p.submitted?.name} style={{ width: 220 }} /><button className="btn small primary">Approve as new client</button></form>
                    <form action={decideRegistrationAction} className="row"><input type="hidden" name="registration" value={it.registration_id!} /><input type="hidden" name="action" value="use_existing" /><input type="text" name="code" placeholder="Existing code" defaultValue={p.suggestions?.[0]?.code} style={{ width: 130 }} /><button className="btn small">Use existing client</button></form>
                    <form action={decideRegistrationAction} className="row"><input type="hidden" name="registration" value={it.registration_id!} /><input type="hidden" name="action" value="reject" /><input type="text" name="reason" placeholder="Reason" /><button className="btn small danger">Reject</button></form>
                  </>
                ) : (
                  <form action={resolveReview} className="row"><input type="hidden" name="id" value={it.id} /><input type="text" name="note" placeholder="Resolution note" style={{ width: 260 }} />
                    {it.task_gid && <label className="small row"><input type="checkbox" name="reprocess" value="true" defaultChecked /> re-process task</label>}
                    <button className="btn small primary">Mark resolved</button></form>
                )}
              </div>
            )}
            {it.resolution != null && <div className="small muted" style={{ marginTop: 6 }}>Resolution: <Json value={it.resolution} /></div>}
          </div>
        );
      })}
    </>
  );
}
