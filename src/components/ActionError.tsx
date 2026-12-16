"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";

export function ActionError() {
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const error = sp.get("error");
  if (!error) return null;
  const dismiss = () => {
    const next = new URLSearchParams(sp.toString());
    next.delete("error");
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname);
  };
  return (
    <div className="banner bad spread" role="alert">
      <span><strong>That didn&apos;t save.</strong> {error}</span>
      <button type="button" className="btn small" onClick={dismiss}>Dismiss</button>
    </div>
  );
}
