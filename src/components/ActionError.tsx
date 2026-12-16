"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";

/** Shows the result of the last form save: red if it failed, green if it saved. */
export function ActionError() {
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const error = sp.get("error");
  const saved = sp.get("saved");
  if (!error && !saved) return null;
  const dismiss = () => {
    const next = new URLSearchParams(sp.toString());
    next.delete("error");
    next.delete("saved");
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };
  return (
    <div className={`banner ${error ? "bad" : "ok"} spread`} role={error ? "alert" : "status"} style={{ position: "sticky", top: 8, zIndex: 10 }}>
      <span>{error ? <><strong>Not saved.</strong> {error}</> : <><strong>Saved.</strong> {saved}</>}</span>
      <button type="button" className="btn small" onClick={dismiss}>Dismiss</button>
    </div>
  );
}
