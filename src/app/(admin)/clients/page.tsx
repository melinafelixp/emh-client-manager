import Link from "next/link";
import { agencies, listClients } from "@/lib/db/queries";
import { Badge, Empty, PageHeader, TaskLink } from "@/components/ui";
import { can, currentUser } from "@/lib/auth";
import { createTestClient } from "@/app/actions";

export default async function Clients({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const [rows, ags, user] = await Promise.all([listClients(sp), agencies(), currentUser()]);
  return (
    <>
      <PageHeader title="Client Directory" sub="One row per agency relationship. Codes are permanent and never reused." />
      <form className="filters">
        <input type="search" name="q" placeholder="Search name, code, alias, city or dealer group" defaultValue={sp.q} style={{ minWidth: 320 }} />
        <select key={String(sp.agency ?? "")} name="agency" defaultValue={sp.agency ?? ""}><option value="">All agencies</option>{ags.map((a) => <option key={a.code_prefix} value={a.code_prefix}>{a.code_prefix} - {a.name}</option>)}</select>
        <select key={String(sp.status ?? "")} name="status" defaultValue={sp.status ?? ""}><option value="">Any status</option><option value="active">Active</option><option value="pending_verification">Pending verification</option><option value="inactive">Inactive</option></select>
        <select key={String(sp.env ?? "")} name="env" defaultValue={sp.env ?? ""}><option value="">Production and test</option><option value="production">Production</option><option value="test">Test</option></select>
        <input type="text" name="industry" placeholder="Industry" defaultValue={sp.industry} />
        <input type="text" name="state" placeholder="State (AZ)" defaultValue={sp.state} style={{ width: 110 }} />
        <button className="btn">Filter</button>
      </form>
      <div className="table-wrap">
        {rows.length === 0 ? <Empty>No clients match. Clients are created from approved discovery groups or new-client registrations.</Empty> : (
          <table>
            <thead><tr><th>Code</th><th>Official name</th><th>Agency</th><th>Status</th><th>Location</th><th>Industry / tier</th><th>Dealer group</th><th>Aliases</th><th className="num">Jobs</th><th>Directory</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="mono"><Link href={`/clients/${r.id}`}>{r.code}</Link> {r.environment === "test" && <Badge value="test" />}</td>
                  <td><Link href={`/clients/${r.id}`}>{r.name}</Link></td>
                  <td>{r.prefix}</td>
                  <td><Badge value={r.status} /></td>
                  <td>{[r.city, r.state].filter(Boolean).join(", ") || <span className="muted">-</span>}</td>
                  <td className="small">{[r.industry, r.tier, r.oem].filter(Boolean).join(" / ") || <span className="muted">-</span>}</td>
                  <td className="small">{r.group_name ?? <span className="muted">-</span>}</td>
                  <td className="small muted">{(r.aliases ?? []).slice(0, 3).join("; ")}{(r.aliases?.length ?? 0) > 3 ? ` +${r.aliases!.length - 3}` : ""}</td>
                  <td className="num">{r.jobs}</td>
                  <td>{r.dir_gid ? <TaskLink gid={r.dir_gid} label="open" /> : <Badge value="pending" label="not synced" />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {can(user, "admin") && (
        <div className="card" style={{ marginTop: 16 }}>
          <h2>Create a synthetic test client</h2>
          <p className="muted small">Uses the separate test sequence (TDH-001, TDN-001 and so on) and never consumes production codes.</p>
          <form action={createTestClient} className="form-grid">
            <label className="field">Agency<select name="agency">{ags.map((a) => <option key={a.code_prefix} value={a.code_prefix}>{a.code_prefix} - {a.name}</option>)}</select></label>
            <label className="field">Name<input type="text" name="name" required placeholder="Example Kia" /></label>
            <label className="field">Website<input type="text" name="website" placeholder="examplekia.com" /></label>
            <label className="field">Street address<input type="text" name="street" /></label>
            <label className="field">City<input type="text" name="city" /></label>
            <label className="field">State<input type="text" name="state" /></label>
            <label className="field">Dealer group (optional)<input type="text" name="group" placeholder="Example Auto Group" /></label>
            <div className="row" style={{ alignSelf: "end" }}><button className="btn primary">Create test client</button></div>
          </form>
        </div>
      )}
    </>
  );
}
