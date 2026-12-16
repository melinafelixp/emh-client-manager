import Link from "next/link";
import { listProjects, listScans } from "@/lib/db/queries";
import { Badge, Empty, PageHeader, When } from "@/components/ui";
import { can, currentUser } from "@/lib/auth";
import { startScanAction } from "@/app/actions";

export default async function Discovery() {
  const [scans, projects, user] = await Promise.all([listScans(), listProjects(), currentUser()]);
  const names = new Map(projects.map((p) => [p.project_gid, p.name]));
  const scannable = projects.filter((p) => p.role !== "client_directory");
  return (
    <>
      <PageHeader title="Historical Discovery" sub="Read-only scans of past Asana jobs. Nothing in Asana is changed." />
      {can(user, "reviewer") && (
        <div className="card">
          <h2>New scan</h2>
          {scannable.length === 0 ? <p className="muted">No projects yet. Open Project Configuration and choose “Discover projects from Asana”.</p> : (
            <form action={startScanAction} className="stack">
              <div className="table-wrap" style={{ maxHeight: 300, overflowY: "auto" }}>
                <table><thead><tr><th></th><th>Project</th><th>Agency</th><th>Archived</th></tr></thead><tbody>
                  {scannable.map((p) => (
                    <tr key={p.project_gid}><td><input type="checkbox" name="projects" value={p.project_gid} defaultChecked={p.discovery_enabled} /></td><td>{p.name}</td><td>{p.prefix ?? <span className="muted">not set</span>}</td><td>{p.archived ? "yes" : ""}</td></tr>
                  ))}
                </tbody></table>
              </div>
              <div className="row">
                <label className="field">Created from<input type="date" name="from" /></label>
                <label className="field">Created to<input type="date" name="to" /></label>
                <label className="field">Include completed tasks<select name="completed" defaultValue="true"><option value="true">Yes</option><option value="false">No</option></select></label>
              </div>
              <p className="muted small">Set each project’s agency first so candidates are grouped per agency. Scans run in the background, can be cancelled, and resume where they stopped. Task descriptions are read only to find a website and are never stored; attachments are never downloaded.</p>
              <div><button className="btn primary">Start read-only scan</button></div>
            </form>
          )}
        </div>
      )}
      <div className="table-wrap" style={{ marginTop: 14 }}>
        {scans.length === 0 ? <Empty>No scans yet.</Empty> : (
          <table>
            <thead><tr><th>Started</th><th>Status</th><th>Projects</th><th>Date range</th><th className="num">Tasks scanned</th><th className="num">Potential clients</th><th className="num">Existing matches</th><th className="num">Groups with variants</th><th className="num">Unresolved</th></tr></thead>
            <tbody>{scans.map((s) => (
              <tr key={s.id}>
                <td><Link href={`/discovery/${s.id}`}><When at={s.created_at} /></Link></td>
                <td><Badge value={s.status} /></td>
                <td className="small">{s.project_gids.map((g) => names.get(g) ?? g).join(", ")}</td>
                <td className="small">{s.date_from ?? "any"} to {s.date_to ?? "any"}</td>
                <td className="num">{s.stats.tasks_scanned ?? 0}</td>
                <td className="num">{s.stats.potential_clients ?? "-"}</td>
                <td className="num">{s.stats.existing_matches ?? "-"}</td>
                <td className="num">{s.stats.groups_with_variants ?? "-"}</td>
                <td className="num">{s.stats.unresolved ?? "-"}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
    </>
  );
}
