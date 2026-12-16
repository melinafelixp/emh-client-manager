"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/", label: "Overview" },
  { href: "/clients", label: "Client Directory" },
  { href: "/discovery", label: "Historical Discovery" },
  { href: "/review", label: "Review Queue", count: "review" as const },
  { href: "/projects", label: "Project Configuration" },
  { href: "/activity", label: "Automation Activity", count: "failed" as const },
  { href: "/settings", label: "Settings" },
];

export function Nav({ counts }: { counts: { review: number; failed: number } }) {
  const path = usePathname();
  return (
    <>
      {LINKS.map((l) => {
        const active = l.href === "/" ? path === "/" : path.startsWith(l.href);
        const n = l.count ? counts[l.count] : 0;
        return (
          <Link key={l.href} href={l.href} className={active ? "active" : ""}>
            <span>{l.label}</span>
            {n > 0 && <span className="count">{n}</span>}
          </Link>
        );
      })}
    </>
  );
}
