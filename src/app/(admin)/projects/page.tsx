import Link from "next/link";
import { listProjects } from "@/lib/db/queries";
import { Badge, Empty, PageHeader } from "@/components/ui";
import { can, currentUser } from "@/lib/auth";
import { refreshCatalogue } from "@/app/actions";

export default async function Projects() {
  const [rows, user] = await Promise.all([listProjects(), currentUser()]);
  return (
    <>
      <PageHeader title="Project Configuration" sub="Only projects you validate, approve and enable are ever processed. Names are cached from Asana; GIDs are the keys."
        actions={can(user, "admin") && <form action={refreshCatalogue}><button className="btn primary">Discover projects from Asana (read-only)</button></form>} />
      <div className="table-wrap">
        {rows.length === 0 ? <Empty>No projects yet. Use “Discover projects from Asana”.</Empty> : (
          <table>
            <thead><tr><th>Project</th><th>GID</th><th>Role</th><th>Environment</th><th>Agency</th><th>Product</th><th className="num">Mapped fields</th><th>Validated</th><th>Approved</th><th>Automation</th></tr></thead>
            <tbody>{rows.map((p) => (
              <tr key={p.id}>
                <td><Link href={`/projects/${p.id}`}>{p.name}</Link> {p.archived && <Badge value="inactive" label="archived" />}</td>
                <td className="mono small">{p.project_gid}</td>
                <td className="small">{p.role.replace(/_/g, " ")}</td>
                <td><Badge value={p.environment} /></td>
                <td>{p.prefix ?? <span className="muted">-</span>}</td>
                <td className="small">{p.product_label ?? ""}</td>
                <td className="num">{p.mappings}</td>
                <td>{p.config_validated_at ? <Badge value="ok" label="yes" /> : <span className="muted">no</span>}</td>
                <td>{p.approved_at ? <Badge value="ok" label="yes" /> : <span className="muted">no</span>}</td>
                <td>{p.automation_enabled ? <Badge value="active" label="enabled" /> : <span className="muted">off</span>}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
    </>
  );
}
