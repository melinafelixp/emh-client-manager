import { notFound } from "next/navigation";
import { agencies, cachedFields, projectDetail } from "@/lib/db/queries";
import { Badge, PageHeader, When } from "@/components/ui";
import { can, currentUser } from "@/lib/auth";
import { approveProject, loadProjectFields, registerWebhook, saveMapping, saveProject, setAutomation, validateProject } from "@/app/actions";

const INTAKE_ROLES: [string, string, string][] = [
  ["client_selection", "Client Selection (agency dropdown)", "enum"],
  ["campaign_month", "Campaign Month", "date"],
  ["client_code", "Client Code", "text"],
  ["official_client_name", "Official Client Name", "text"],
  ["agency", "Agency", "enum"],
  ["client_verification", "Client Verification", "enum"],
  ["client_record", "Client Record (reference, optional)", "reference"],
  ["new_client_name", "New Client Name", "text"],
  ["new_client_website", "New Client Website", "text"],
  ["new_client_city", "New Client City", "text"],
  ["new_client_state", "New Client State", "text"],
  ["product", "Product / campaign type (optional suffix)", "enum"],
];
const DIRECTORY_ROLES: [string, string, string][] = [
  ["directory_client_code", "Client Code", "text"], ["directory_agency", "Agency", "enum"], ["directory_status", "Client Status", "enum"],
  ["directory_industry", "Industry", "enum"], ["directory_tier", "Automotive Tier", "enum"], ["directory_website", "Client Website", "text"],
  ["directory_street", "Client Street Address", "text"], ["directory_city", "Client City", "text"], ["directory_state", "Client State", "text"],
  ["directory_dealer_group", "Dealer Group", "text"], ["directory_oem", "OEM", "enum"], ["directory_sales_rep", "Sales Representative", "people"],
  ["directory_aliases", "Client Aliases", "text"], ["directory_date_added", "Client Date Added", "date"],
];
const OPTION_HINT: Record<string, string> = {
  client_verification: '{"pending_verification":"<gid>","verified":"<gid>","potential_duplicate":"<gid>","automation_error":"<gid>"}',
  agency: '{"DH":"<gid of Dealer Media House option>"}',
  directory_agency: '{"DH":"<gid>","DN":"<gid>","DD":"<gid>","DE":"<gid>","EH":"<gid>"}',
  directory_status: '{"pending_verification":"<gid>","active":"<gid>","inactive":"<gid>"}',
};

export default async function ProjectPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ problems?: string; validated?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  const [d, ags, fields, user] = await Promise.all([projectDetail(id), agencies(), cachedFields(), currentUser()]);
  if (!d) notFound();
  const p = d.p as Record<string, unknown> & { project_gid: string; eligibility: Record<string, unknown> };
  const admin = can(user, "admin");
  const owner = can(user, "owner");
  const roles = p.role === "client_directory" ? DIRECTORY_ROLES : INTAKE_ROLES;
  const byRole = new Map(d.mappings.map((m) => [m.role, m]));
  const problems: string[] = sp.problems ? JSON.parse(sp.problems) : [];
  return (
    <>
      <PageHeader title={String(p.name)} sub={<><span className="mono">{p.project_gid}</span> <Badge value={String(p.environment)} /> {p.automation_enabled ? <Badge value="active" label="automation enabled" /> : <Badge value="inactive" label="automation off" />}</>} />
      {problems.length > 0 && <div className="banner bad"><div><strong>Validation failed</strong><ul className="reasons">{problems.map((x) => <li key={x}>{x}</li>)}</ul></div></div>}
      {sp.validated && <div className="banner info">Configuration is valid.</div>}

      <div className="grid c2">
        <div className="card">
          <h2>Settings</h2>
          <form action={saveProject} className="stack">
            <input type="hidden" name="id" value={id} />
            <div className="form-grid">
              <label className="field">Role<select key={String(String(p.role))} name="role" defaultValue={String(p.role)} disabled={!admin}><option value="campaign_intake">Campaign intake</option><option value="test_intake">Test intake</option><option value="client_directory">Master Client Directory</option></select></label>
              <label className="field">Environment<select key={String(String(p.environment))} name="environment" defaultValue={String(p.environment)} disabled={!admin}><option value="test">Test (synthetic clients, test codes)</option><option value="production">Production</option></select></label>
              <label className="field">Agency<select key={String(String(p.prefix ?? ""))} name="agency" defaultValue={String(p.prefix ?? "")} disabled={!admin}><option value="">Not set</option>{ags.map((a) => <option key={a.code_prefix} value={a.code_prefix}>{a.code_prefix} - {a.name}</option>)}</select></label>
              <label className="field">Product / classification<input type="text" name="product_label" defaultValue={String(p.product_label ?? "")} placeholder="e.g. Direct Mail" /></label>
              <label className="field">Naming template (blank = global)<input type="text" name="naming_template" defaultValue={String(p.naming_template ?? "")} placeholder="{code} - {name} - {month}" /></label>
              <label className="field">Product suffix<select key={String(String(p.suffix_enabled))} name="suffix_enabled" defaultValue={String(p.suffix_enabled)}><option value="false">Off (default)</option><option value="true">On</option></select></label>
              <label className="field">Suffix comes from<select key={String(String(p.suffix_field_role ?? ""))} name="suffix_field_role" defaultValue={String(p.suffix_field_role ?? "")}><option value="">-</option><option value="product">Product field</option></select></label>
              <label className="field">Include in discovery<select key={String(String(p.discovery_enabled))} name="discovery_enabled" defaultValue={String(p.discovery_enabled)}><option value="false">No</option><option value="true">Yes</option></select></label>
            </div>
            <label className="field">Eligibility rules (which tasks count as campaign submissions)
              <textarea name="eligibility" defaultValue={JSON.stringify(p.eligibility, null, 2)} rows={9} className="mono" />
            </label>
            <p className="muted small">top_level_only skips subtasks. require_fields must all have values before processing. created_after is set automatically when automation is enabled so older tasks are never touched. section_gids limits processing to intake sections. settle_seconds waits for the form to finish writing values. missing_info_grace_minutes is how long to wait before flagging missing values.</p>
            {admin && <div><button className="btn primary">Save settings</button></div>}
          </form>
        </div>

        <div className="card">
          <h2>Enablement</h2>
          <dl className="kv">
            <dt>Validated</dt><dd>{p.config_validated_at ? <When at={p.config_validated_at as string} /> : <span className="muted">no</span>}</dd>
            <dt>Approved</dt><dd>{p.approved_at ? <When at={p.approved_at as string} /> : <span className="muted">no</span>}</dd>
            <dt>Automation</dt><dd>{p.automation_enabled ? "enabled" : "off"}</dd>
          </dl>
          <div className="row" style={{ marginTop: 12 }}>
            {admin && <form action={loadProjectFields}><input type="hidden" name="id" value={id} /><input type="hidden" name="project_gid" value={p.project_gid} /><button className="btn">Load fields from Asana</button></form>}
            {admin && <form action={validateProject}><input type="hidden" name="id" value={id} /><button className="btn">Validate configuration</button></form>}
            {owner && !p.approved_at && <form action={approveProject}><input type="hidden" name="id" value={id} /><button className="btn" disabled={!p.config_validated_at}>Approve configuration</button></form>}
            {owner && p.role !== "client_directory" && (
              <form action={setAutomation}><input type="hidden" name="id" value={id} /><input type="hidden" name="on" value={p.automation_enabled ? "false" : "true"} />
                <button className={`btn ${p.automation_enabled ? "danger" : "primary"}`} disabled={!p.automation_enabled && !p.approved_at}>{p.automation_enabled ? "Disable automation" : "Enable automation"}</button></form>
            )}
          </div>
          {owner && Boolean(p.automation_enabled) && (
            <form action={registerWebhook} style={{ marginTop: 10 }}><input type="hidden" name="id" value={id} /><button className="btn small">Register Asana webhook (optional, faster than polling)</button></form>
          )}
          <p className="muted small" style={{ marginTop: 10 }}>Order: load fields, map them, validate, approve (owner), then enable (owner). Changing settings or mappings clears validation. Writes also require the deployment write mode to allow this project’s environment.</p>
        </div>
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <h2>Field mappings</h2>
        {fields.length === 0 && <p className="muted">No fields cached yet. Use “Load fields from Asana”.</p>}
        <table>
          <thead><tr><th>Role</th><th>Asana field</th><th>Option map (enum roles)</th><th></th></tr></thead>
          <tbody>
            {roles.map(([role, label, type]) => {
              const m = byRole.get(role);
              const candidates = fields.filter((f) => f.resource_subtype === type || (type === "enum" && f.resource_subtype === "enum"));
              const mappedField = fields.find((f) => f.field_gid === m?.field_gid);
              return (
                <tr key={role}>
                  <td><strong>{label}</strong><div className="muted small">{type}</div></td>
                  <td colSpan={3}>
                    <form action={saveMapping} className="row">
                      <input type="hidden" name="id" value={id} /><input type="hidden" name="role" value={role} />
                      <select key={String(m?.field_gid ?? "")} name="field_gid" defaultValue={m?.field_gid ?? ""} style={{ maxWidth: 320 }}>
                        <option value="">Not mapped</option>
                        {candidates.map((f) => <option key={f.field_gid} value={f.field_gid}>{f.name}{f.is_global ? " (global)" : ""} · {f.field_gid}</option>)}
                      </select>
                      {type === "enum" && role !== "client_selection" && role !== "product" && (
                        <input type="text" name="option_map" className="mono" defaultValue={m ? JSON.stringify(m.option_map) : ""} placeholder={OPTION_HINT[role] ?? "{}"} style={{ minWidth: 360 }} />
                      )}
                      {admin && <button className="btn small">Save</button>}
                    </form>
                    {mappedField && type === "enum" && role !== "client_selection" && (
                      <div className="small muted" style={{ marginTop: 4 }}>Options: {mappedField.enum_options.map((o) => `${o.name} = ${o.gid}`).join(" · ")}</div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
