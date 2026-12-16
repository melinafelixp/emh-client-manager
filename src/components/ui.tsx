import type { ReactNode } from "react";

export function PageHeader({ title, sub, actions }: { title: string; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="topbar">
      <div>
        <h1>{title}</h1>
        {sub && <p>{sub}</p>}
      </div>
      {actions && <div className="row">{actions}</div>}
    </div>
  );
}

export function Stat({ label, value, sub, href }: { label: string; value: ReactNode; sub?: ReactNode; href?: string }) {
  const body = (
    <div className="card stat">
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {sub && <div className="sub">{sub}</div>}
    </div>
  );
  return href ? <a href={href} style={{ color: "inherit", textDecoration: "none" }}>{body}</a> : body;
}

const TONES: Record<string, string> = {
  active: "ok", verified: "ok", succeeded: "ok", ok: "ok", completed: "ok", approved: "ok", registered: "ok", resolved: "ok", strong: "ok",
  pending_verification: "warn", pending: "warn", waiting: "warn", queued: "info", running: "info", paused: "warn", proposed: "info", likely: "info", skipped: "",
  inactive: "", rejected: "", cancelled: "", merged: "",
  failed: "bad", dead: "bad", error: "bad", automation_failure: "bad", sync_conflict: "warn", duplicate_candidate: "warn", new_client_registration: "info",
  missing_information: "warn", capacity_warning: "bad", test: "info", production: "",
};

export function Badge({ value, label }: { value: string | null | undefined; label?: string }) {
  if (!value) return null;
  return <span className={`badge ${TONES[value] ?? ""}`}>{label ?? value.replace(/_/g, " ")}</span>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function TaskLink({ gid, label }: { gid: string | null; label?: string }) {
  if (!gid) return <span className="muted">-</span>;
  return (
    <a href={`https://app.asana.com/0/0/${gid}`} target="_blank" rel="noreferrer" className="mono">
      {label ?? gid}
    </a>
  );
}

export function Meter({ value, max }: { value: number; max: number }) {
  const pct = Math.min(100, Math.round((value / Math.max(1, max)) * 100));
  return (
    <div className={`meter ${pct >= 98 ? "bad" : pct >= 85 ? "warn" : ""}`} title={`${value} of ${max}`}>
      <span style={{ width: `${pct}%` }} />
    </div>
  );
}

export function When({ at }: { at: string | Date | null | undefined }) {
  if (!at) return <span className="muted">never</span>;
  const d = new Date(at);
  return <span title={d.toISOString()}>{d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>;
}

export function Json({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="muted">-</span>;
  return (
    <details>
      <summary>view</summary>
      <pre className="json">{JSON.stringify(value, null, 2)}</pre>
    </details>
  );
}
