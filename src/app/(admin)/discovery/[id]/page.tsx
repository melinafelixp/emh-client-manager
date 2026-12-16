import { notFound } from "next/navigation";
import { q1 } from "@/lib/db/pool";
import { agencies, scanGroups } from "@/lib/db/queries";
import { Badge, Empty, PageHeader, TaskLink, When } from "@/components/ui";
import { can, currentUser } from "@/lib/auth";
import { bulkApproveClean, cancelScan, rebuildGroups, registerApprovedGroups, resumeScan, updateGroup } from "@/app/actions";

const FILTERS = [
  { v: "review", l: "Needs review" },
  { v: "clean", l: "Single spelling, no match" },
  { v: "approved", l: "Approved" },
  { v: "rejected", l: "Rejected" },
  { v: "registered", l: "Registered" },
  { v: "all", l: "All" },
];

export default async function ScanPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ f?: string }> }) {
  const { id } = await params;
  const f = (await searchParams).f ?? "review";
  const scan = await q1<{ id: string; status: string; stats: Record<string, number>; created_at: string; finished_at: string | null; error: string | null }>("select id, status, stats, created_at, finished_at, error from discovery_scans where id = $1", [id]);
  if (!scan) notFound();
  const [groups, ags, user] = await Promise.all([scanGroups(id, f), agencies(), currentUser()]);
  const reviewer = can(user, "reviewer");
  const running = ["queued", "running", "paused"].includes(scan.status);
  return (
    <>
      <PageHeader
        title="Discovery scan"
        sub={<>Started <When at={scan.created_at} /> <Badge value={scan.status} /> {scan.stats.tasks_scanned ?? 0} tasks scanned, {scan.stats.asana_requests ?? 0} Asana requests</>}
        actions={reviewer && (
          <>
            {running && <form action={cancelScan}><input type="hidden" name="id" value={id} /><button className="btn danger">Cancel</button></form>}
            {["failed", "cancelled"].includes(scan.status) && <form action={resumeScan}><input type="hidden" name="id" value={id} /><button className="btn">Resume</button></form>}
            {scan.status === "completed" && <form action={rebuildGroups}><input type="hidden" name="id" value={id} /><button className="btn">Rebuild unreviewed groups</button></form>}
          </>
        )}
      />
      {scan.error && <div className="banner bad">{scan.error}</div>}
      {running && <div className="banner info">This scan is in progress. Refresh to see progress; candidate groups appear when it finishes.</div>}
      <div className="grid k4">
        {[["Tasks scanned", "tasks_scanned"], ["Potential clients", "potential_clients"], ["Existing directory matches", "existing_matches"], ["Groups with spelling variants", "groups_with_variants"], ["Unresolved tasks", "unresolved"]].map(([l, k]) => (
          <div className="card stat" key={k}><div className="label">{l}</div><div className="value">{scan.stats[k] ?? "-"}</div></div>
        ))}
      </div>

      <div className="spread" style={{ margin: "16px 0 10px" }}>
        <div className="row">{FILTERS.map((x) => <a key={x.v} href={`?f=${x.v}`} className={`btn small ${f === x.v ? "primary" : ""}`}>{x.l}</a>)}</div>
        {reviewer && f === "clean" && groups.length > 0 && (
          <form action={bulkApproveClean} className="row"><input type="hidden" name="scan" value={id} /><input type="text" name="confirm" placeholder='Type "reviewed"' /><button className="btn">Approve all {groups.length} listed</button></form>
        )}
        {can(user, "owner") && f === "approved" && groups.length > 0 && (
          <form action={registerApprovedGroups} className="row"><input type="hidden" name="scan" value={id} /><input type="number" name="limit" defaultValue={25} min={1} max={100} style={{ width: 80 }} /><button className="btn primary">Register next batch (creates permanent codes)</button></form>
        )}
      </div>
      <p className="muted small">Approving a group only marks it reviewed. Permanent codes are created later, in batches, by an owner, and only after the production code sequence is unlocked in Settings. Historical Asana tasks are linked in this registry but never renamed here.</p>

      {groups.length === 0 ? <Empty>No groups in this view.</Empty> : groups.map((g) => (
        <div className="card" key={g.id} style={{ marginBottom: 10 }}>
          <div className="spread">
            <div>
              <strong style={{ fontSize: 15 }}>{g.proposed_name}</strong> <Badge value={g.status} /> <span className="badge">{g.prefix ?? "no agency"}</span>{" "}
              <span className="badge info">{g.members?.length ?? 0} jobs</span>{" "}
              <span className={`badge ${Number(g.confidence) >= 90 ? "ok" : Number(g.confidence) >= 75 ? "info" : "warn"}`}>confidence {Math.round(Number(g.confidence))}%</span>
              {g.matched_code && <> <span className="badge warn">matches {g.matched_code} - {g.matched_name}</span></>}
              <div className="small muted">{[g.website_domain, g.city, g.state].filter(Boolean).join(" · ")}{g.aliases.length ? ` · spellings: ${g.aliases.join("; ")}` : ""}</div>
              <span className="small muted mono">group {g.id.slice(0, 8)}</span>
            </div>
            {reviewer && g.status !== "registered" && (
              <div className="row">
                {g.status === "proposed" ? (
                  <>
                    <form action={updateGroup} className="row"><input type="hidden" name="id" value={g.id} /><input type="hidden" name="scan" value={id} /><input type="hidden" name="op" value="approve" /><input type="text" name="name" defaultValue={g.proposed_name} style={{ width: 220 }} /><button className="btn small primary">Approve</button></form>
                    <form action={updateGroup}><input type="hidden" name="id" value={g.id} /><input type="hidden" name="scan" value={id} /><input type="hidden" name="op" value="reject" /><button className="btn small">Reject</button></form>
                  </>
                ) : (
                  <form action={updateGroup}><input type="hidden" name="id" value={g.id} /><input type="hidden" name="scan" value={id} /><input type="hidden" name="op" value="reopen" /><button className="btn small">Reopen</button></form>
                )}
              </div>
            )}
          </div>
          {g.reasons.length > 0 && <ul className="reasons">{g.reasons.map((r, i) => <li key={i} className={r.points < 0 ? "neg" : ""}>{r.label}</li>)}</ul>}
          <details style={{ marginTop: 8 }}>
            <summary>Source tasks and edit tools</summary>
            <table style={{ marginTop: 8 }}><thead><tr><th>Task</th><th>Original name</th><th>Created</th><th className="num">Match</th><th></th></tr></thead><tbody>
              {(g.members ?? []).map((m) => (
                <tr key={m.id}><td><TaskLink gid={m.task_gid} /></td><td>{m.task_name}</td><td className="small">{m.created}</td><td className="num">{Math.round(m.score)}%</td>
                  <td>{reviewer && g.status === "proposed" && (g.members?.length ?? 0) > 1 && <form action={updateGroup}><input type="hidden" name="id" value={g.id} /><input type="hidden" name="scan" value={id} /><input type="hidden" name="op" value="split" /><input type="hidden" name="member" value={m.id} /><button className="btn small">Split out</button></form>}</td></tr>
              ))}
            </tbody></table>
            {reviewer && g.status === "proposed" && (
              <div className="row" style={{ marginTop: 10 }}>
                <form action={updateGroup} className="row"><input type="hidden" name="id" value={g.id} /><input type="hidden" name="scan" value={id} /><input type="hidden" name="op" value="agency" /><select key={String(g.prefix ?? "")} name="agency" defaultValue={g.prefix ?? ""}>{ags.map((a) => <option key={a.code_prefix} value={a.code_prefix}>{a.code_prefix}</option>)}</select><button className="btn small">Set agency</button></form>
                <form action={updateGroup} className="row"><input type="hidden" name="id" value={g.id} /><input type="hidden" name="scan" value={id} /><input type="hidden" name="op" value="alias" /><input type="text" name="alias" placeholder="Add alias" /><button className="btn small">Add</button></form>
                <form action={updateGroup} className="row"><input type="hidden" name="id" value={g.id} /><input type="hidden" name="scan" value={id} /><input type="hidden" name="op" value="assign_existing" /><input type="text" name="code" placeholder="Existing code, e.g. DH-012" /><button className="btn small">Assign existing client</button></form>
                <form action={updateGroup} className="row"><input type="hidden" name="id" value={g.id} /><input type="hidden" name="scan" value={id} /><input type="hidden" name="op" value="merge" /><input type="text" name="others" placeholder="Group ids to merge in (comma separated)" style={{ width: 280 }} /><button className="btn small">Merge into this group</button></form>
              </div>
            )}
          </details>
        </div>
      ))}
    </>
  );
}
