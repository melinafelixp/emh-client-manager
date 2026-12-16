import { getSettings } from "@/lib/db/settings";
import { agencies, cachedFields, selectionFields, sequences, users } from "@/lib/db/queries";
import { q1 } from "@/lib/db/pool";
import { effectiveWriteMode, serverEnv } from "@/lib/env";
import { renderReportMarkdown, type DiscoveryReport } from "@/lib/asana/discovery";
import { Badge, PageHeader } from "@/components/ui";
import { can, currentUser } from "@/lib/auth";
import { addUser, registerSelectionField, saveSettingsJson, setPaused, setUserRole, setWriteMode, unlockProductionSequence } from "@/app/actions";

function JsonSettingForm({ k, value, disabled }: { k: string; value: Record<string, unknown>; disabled: boolean }) {
  return (
    <form action={saveSettingsJson} className="form-grid">
      <input type="hidden" name="key" value={k} />
      {Object.entries(value).map(([f, v]) => (
        <label className="field" key={f}>{f.replace(/_/g, " ")}
          {typeof v === "boolean" ? (
            <select key={String(String(v))} name={`v.${f}`} defaultValue={String(v)} disabled={disabled}><option value="true">Yes</option><option value="false">No</option></select>
          ) : (
            <input type={typeof v === "number" ? "number" : "text"} name={`v.${f}`} defaultValue={Array.isArray(v) ? v.join(", ") : String(v)} disabled={disabled} />
          )}
        </label>
      ))}
      {!disabled && <div className="row" style={{ alignSelf: "end" }}><button className="btn">Save</button></div>}
    </form>
  );
}

export default async function Settings() {
  const [s, seqs, us, sfs, ags, fields, user, reportRow] = await Promise.all([getSettings(), sequences(), users(), selectionFields(), agencies(), cachedFields(), currentUser(), q1<{ value: DiscoveryReport }>("select value from app_settings where key = 'last_discovery_report'")]);
  const admin = can(user, "admin");
  const owner = can(user, "owner");
  const envMode = serverEnv().ASANA_WRITE_MODE;
  const mode = effectiveWriteMode(envMode, s.asana_write_mode);
  return (
    <>
      <PageHeader title="Settings" />
      <div className="grid c2">
        <div className="card">
          <h2>Automation switches</h2>
          <div className="spread">
            <span className="switch">Global automation: {s.automation_paused ? <Badge value="paused" /> : <Badge value="active" label="running" />}</span>
            {admin && <form action={setPaused}><input type="hidden" name="paused" value={s.automation_paused ? "false" : "true"} /><button className={`btn ${s.automation_paused ? "primary" : "danger"}`}>{s.automation_paused ? "Resume" : "Pause all automation"}</button></form>}
          </div>
          <h3>Asana write mode</h3>
          <p className="small">Effective: <strong>{mode.replace("_", " ")}</strong>. Deployment ceiling (ASANA_WRITE_MODE): <span className="mono">{envMode}</span>. In-app setting: <span className="mono">{s.asana_write_mode}</span>. The stricter of the two always wins.</p>
          {owner && (
            <form action={setWriteMode} className="row">
              <select key={String(s.asana_write_mode)} name="mode" defaultValue={s.asana_write_mode}><option value="off">Off (read-only)</option><option value="test_only">Test projects only</option><option value="production">Approved production projects</option></select>
              <button className="btn">Save write mode</button>
            </form>
          )}
          <h3>New client approval</h3>
          <p className="small">Automatic approval: <strong>{s.new_client_auto_approval ? "on" : "off"}</strong>. Every new client code currently needs an administrator’s approval. Automatic approval stays off until duplicate detection has been validated on real submissions.</p>
        </div>

        <div className="card">
          <h2>Client code sequences</h2>
          <table><thead><tr><th>Prefix</th><th>Agency</th><th>Env</th><th className="num">Issued</th><th className="num">Next</th><th>Status</th></tr></thead><tbody>
            {seqs.map((q) => (
              <tr key={q.id}><td className="mono">{q.display_prefix}</td><td className="small">{q.agency}</td><td><Badge value={q.environment} /></td><td className="num">{q.issued}</td>
                <td className="num mono">{q.display_prefix}-{String(q.next_value).padStart(q.pad_width, "0")}</td>
                <td>{q.environment === "test" ? <span className="muted small">always open</span> : q.production_unlocked ? <Badge value="active" label="unlocked" /> : owner ? (
                  <form action={unlockProductionSequence} className="row"><input type="hidden" name="id" value={q.id} /><input type="text" name="confirm" placeholder={`Type ${q.display_prefix}`} style={{ width: 90 }} /><button className="btn small">Unlock</button></form>
                ) : <Badge value="paused" label="locked" />}</td></tr>
            ))}
          </tbody></table>
          <p className="muted small">Production sequences stay locked until you approve the naming convention. Numbers only move forward and are never reused, even if a client becomes inactive.</p>
        </div>
      </div>

      <div className="grid c2" style={{ marginTop: 14 }}>
        <div className="card"><h2>Naming conventions</h2><JsonSettingForm k="naming" value={s.naming} disabled={!admin} /><p className="muted small">Tokens: {"{code}"}, {"{name}"}, {"{month}"}. Month comes from Campaign Month, never the creation date.</p></div>
        <div className="card"><h2>Dropdown capacity</h2><JsonSettingForm k="dropdown_capacity" value={s.dropdown_capacity} disabled={!admin} /><p className="muted small">Asana allows 500 options per field, and disabled options still count.</p></div>
        <div className="card"><h2>Synchronization schedule</h2><JsonSettingForm k="reconciliation" value={s.reconciliation} disabled={!admin} /></div>
        <div className="card"><h2>Notifications</h2><JsonSettingForm k="notifications" value={s.notifications} disabled={!admin} /><p className="muted small">Alerts are also posted to NOTIFY_WEBHOOK_URL (for example a Slack or Teams incoming webhook) if it is set.</p></div>
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <h2>Selection dropdowns</h2>
        <table><thead><tr><th>Field</th><th>Agency</th><th>Env</th><th>New Client option</th><th className="num">Mapped options</th></tr></thead><tbody>
          {sfs.map((f) => <tr key={f.id}><td>{f.field_name} <span className="mono small muted">{f.field_gid}</span></td><td>{f.agency}</td><td><Badge value={f.environment} /></td><td className="mono small">{f.new_client_option_gid ?? <Badge value="failed" label="missing" />}</td><td className="num">{f.options}</td></tr>)}
        </tbody></table>
        {admin && (
          <form action={registerSelectionField} className="row" style={{ marginTop: 10 }}>
            <select name="field_gid">{fields.filter((f) => f.resource_subtype === "enum").map((f) => <option key={f.field_gid} value={f.field_gid}>{f.name} · {f.field_gid}</option>)}</select>
            <select name="agency">{ags.map((a) => <option key={a.code_prefix} value={a.code_prefix}>{a.code_prefix}</option>)}</select>
            <select name="environment"><option value="test">test</option><option value="production">production</option></select>
            <button className="btn">Register dropdown</button>
          </form>
        )}
        <p className="muted small">Use a separate, isolated test dropdown (for example “Client Selection - TEST”) for Stage 2. The live “Client Selection - DMH” field is global and its options appear on every form that uses it.</p>
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <h2>Users and roles</h2>
        <table><thead><tr><th>Email</th><th>Role</th><th>Active</th><th></th></tr></thead><tbody>
          {us.map((u) => (
            <tr key={u.id}><td>{u.email}</td><td colSpan={3}>
              <form action={setUserRole} className="row"><input type="hidden" name="id" value={u.id} />
                <select key={String(u.role)} name="role" defaultValue={u.role} disabled={!owner}><option value="viewer">viewer</option><option value="reviewer">reviewer</option><option value="admin">admin</option><option value="owner">owner</option></select>
                <select key={String(String(u.active))} name="active" defaultValue={String(u.active)} disabled={!owner}><option value="true">active</option><option value="false">disabled</option></select>
                {owner && <button className="btn small">Save</button>}</form></td></tr>
          ))}
        </tbody></table>
        {owner && (
          <form action={addUser} className="row" style={{ marginTop: 10 }}>
            <input type="text" name="id" placeholder="Supabase Auth user ID" style={{ width: 300 }} /><input type="email" name="email" placeholder="email" />
            <select name="role"><option value="viewer">viewer</option><option value="reviewer">reviewer</option><option value="admin">admin</option></select>
            <button className="btn">Add user</button>
          </form>
        )}
        <p className="muted small">viewer: read only. reviewer: decide review items and approve candidate groups. admin: edit clients, mappings and settings. owner: write mode, project approval and enablement, code sequences, users.</p>
      </div>

      {reportRow && (
        <div className="card" style={{ marginTop: 14 }}>
          <h2>Latest Asana configuration report</h2>
          <details><summary>Show report ({reportRow.value.generatedAt})</summary><pre className="json" style={{ maxHeight: 600, whiteSpace: "pre-wrap" }}>{renderReportMarkdown(reportRow.value)}</pre></details>
        </div>
      )}
    </>
  );
}
