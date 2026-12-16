import { notFound } from "next/navigation";
import { clientDetail } from "@/lib/db/queries";
import { Badge, Empty, Json, PageHeader, TaskLink, When } from "@/components/ui";
import { can, currentUser } from "@/lib/auth";
import { clientAction } from "@/app/actions";

export default async function ClientPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [d, user] = await Promise.all([clientDetail(id), currentUser()]);
  if (!d) notFound();
  const c = d.c as Record<string, string | boolean | null>;
  const admin = can(user, "admin");
  return (
    <>
      <PageHeader title={`${c.code} - ${c.name}`} sub={<>{String(c.agency)} <Badge value={String(c.status)} /> {c.environment === "test" && <Badge value="test" />}</>} />
      <div className="grid c2">
        <div className="card">
          <h2>Client record</h2>
          <dl className="kv">
            <dt>Client code</dt><dd className="mono">{c.code} <span className="muted small">(permanent)</span></dd>
            <dt>Business</dt><dd>{c.entity_name} <span className="muted small">({String(c.kind).replace(/_/g, " ")})</span></dd>
            <dt>Dealer group</dt><dd>{c.group_name ?? <span className="muted">-</span>}</dd>
            <dt>Website</dt><dd>{c.website_domain ?? <span className="muted">-</span>}</dd>
            <dt>Address</dt><dd>{[c.street, c.city, c.state].filter(Boolean).join(", ") || <span className="muted">-</span>}</dd>
            <dt>Industry / tier / OEM</dt><dd>{[c.industry, c.automotive_tier, c.oem].filter(Boolean).join(" / ") || <span className="muted">-</span>}</dd>
            <dt>Date added</dt><dd>{new Date(String(c.date_added)).toISOString().slice(0, 10)}</dd>
            <dt>Directory task</dt><dd>{c.dir_gid ? <><TaskLink gid={String(c.dir_gid)} /> <span className="muted small">synced <When at={c.dir_synced as string} /></span></> : <Badge value="pending" label="not created yet" />}</dd>
            <dt>Dropdown option</dt><dd>{c.option_gid ? <><span className="mono">{c.option_gid}</span> {c.option_label} {c.option_enabled ? <Badge value="active" label="enabled" /> : <Badge value="inactive" label="disabled" />}</> : <Badge value="pending" label="not created yet" />}</dd>
          </dl>
          {d.siblings.length > 0 && (<><h3>Same business, other agencies</h3>{d.siblings.map((s) => <div key={s.id}><a href={`/clients/${s.id}`} className="mono">{s.code}</a> {s.agency} <Badge value={s.status} /></div>)}</>)}
        </div>
        <div className="card">
          <h2>Aliases and name history</h2>
          <div className="row">{d.aliases.map((a) => <span key={a.alias} className="badge" title={a.source}>{a.alias}</span>)}</div>
          {d.history.length > 0 && (<><h3>Renamed</h3>{d.history.map((h, i) => <div key={i} className="small">{h.old_name} → {h.new_name} <span className="muted"><When at={h.changed_at} /></span></div>)}</>)}
          {admin && (
            <div className="stack" style={{ marginTop: 14 }}>
              <form action={clientAction} className="row"><input type="hidden" name="id" value={id} /><input type="hidden" name="op" value="group" /><input type="text" name="group" defaultValue={String(c.group_name ?? "")} placeholder="Dealer group (blank = none)" style={{ minWidth: 240 }} /><button className="btn small">Set dealer group</button></form>
              <form action={clientAction} className="row"><input type="hidden" name="id" value={id} /><input type="hidden" name="op" value="alias" /><input type="text" name="alias" placeholder="Add alias" required /><button className="btn small">Add alias</button></form>
              <form action={clientAction} className="row"><input type="hidden" name="id" value={id} /><input type="hidden" name="op" value="rename" /><input type="text" name="name" defaultValue={String(c.name)} required style={{ minWidth: 240 }} /><button className="btn small">Rename (code stays)</button></form>
              <form action={clientAction} className="row"><input type="hidden" name="id" value={id} /><input type="hidden" name="op" value="status" />
                <select key={String(String(c.status))} name="status" defaultValue={String(c.status)}><option value="active">Active</option><option value="pending_verification">Pending verification</option><option value="inactive">Inactive</option></select>
                <button className="btn small">Change status</button></form>
              <form action={clientAction}><input type="hidden" name="id" value={id} /><input type="hidden" name="op" value="resync" /><button className="btn small">Re-sync directory and dropdown</button></form>
              <p className="muted small">Changes are saved here first, then pushed to the Asana directory and dropdown by the background worker. If someone edited the same value in Asana, the push stops and a conflict appears in the Review Queue.</p>
            </div>
          )}
        </div>
      </div>
      <div className="card" style={{ marginTop: 14 }}>
        <h2>Campaign jobs ({d.jobs.length})</h2>
        {d.jobs.length === 0 ? <Empty>No jobs linked yet.</Empty> : (
          <table><thead><tr><th>Task</th><th>Name</th><th>Campaign month</th><th>Linked by</th></tr></thead>
            <tbody>{d.jobs.map((j) => <tr key={j.task_gid}><td><TaskLink gid={j.task_gid} /></td><td>{j.current_name ?? j.original_name}</td><td>{j.campaign_month ?? <span className="muted">-</span>}</td><td><Badge value={j.source} /></td></tr>)}</tbody></table>
        )}
      </div>
      <div className="card" style={{ marginTop: 14 }}>
        <h2>History</h2>
        <table><tbody>{d.audit.map((a, i) => <tr key={i}><td className="small muted"><When at={a.occurred_at} /></td><td>{a.action}</td><td>{a.actor_type}</td><td><Json value={a.after} /></td></tr>)}</tbody></table>
      </div>
    </>
  );
}
