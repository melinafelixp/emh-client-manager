import { basicNormalize, brandsInName, comparisonKey, normalizeCity, normalizeState } from "./normalize";

/**
 * Explainable client matching. Every score comes with the reasons that produced it,
 * so a reviewer can see *why* two records were suggested as the same client.
 *
 * Nothing in this module merges anything. It only scores. Callers decide what
 * needs human review (see thresholds below), and the review UI does the merging.
 */

export interface ClientSignal {
  name: string;
  aliases?: string[];
  domain?: string;
  city?: string;
  state?: string;
  oem?: string;
  agencyPrefix?: string;
  street?: string;
}

export interface MatchReason {
  code: string;
  label: string;
  points: number;
}

export interface MatchResult {
  score: number; // 0-100
  band: "strong" | "likely" | "possible" | "weak";
  reasons: MatchReason[];
  /** Hard conflicts that mean "do not merge without a human deciding". */
  conflicts: string[];
}

export const THRESHOLDS = { strong: 90, likely: 75, possible: 55 } as const;

/** Optimal string alignment distance: Levenshtein plus adjacent transpositions ("Sampel" vs "Sample" = 1). */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  const range = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const aM = new Array(a.length).fill(false);
  const bM = new Array(b.length).fill(false);
  let matches = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - range); j < Math.min(b.length, i + range + 1); j++) {
      if (bM[j] || a[i] !== b[j]) continue;
      aM[i] = bM[j] = true;
      matches++;
      break;
    }
  }
  if (!matches) return 0;
  let t = 0;
  let k = 0;
  for (let i = 0; i < a.length; i++) {
    if (!aM[i]) continue;
    while (!bM[k]) k++;
    if (a[i] !== b[k]) t++;
    k++;
  }
  const jaro = (matches / a.length + matches / b.length + (matches - t / 2) / matches) / 3;
  let prefix = 0;
  while (prefix < 4 && a[prefix] === b[prefix]) prefix++;
  return jaro + prefix * 0.1 * (1 - jaro);
}

/** Similarity of two names in 0..1, tolerant of token order and small typos. */
export function nameSimilarity(a: string, b: string): number {
  const ka = comparisonKey(a);
  const kb = comparisonKey(b);
  if (!ka || !kb) return 0;
  if (ka === kb) return 1;
  const sortTokens = (s: string) => s.split(" ").sort().join(" ");
  const sa = sortTokens(ka);
  const sb = sortTokens(kb);
  const lev = 1 - levenshtein(sa, sb) / Math.max(sa.length, sb.length);
  const jw = jaroWinkler(sa.replace(/ /g, ""), sb.replace(/ /g, ""));
  // Token overlap where tokens may differ by one edit ("horn" ~ "horne")
  const ta = ka.split(" ");
  const tb = kb.split(" ");
  const close = (x: string, y: string) => x === y || (Math.min(x.length, y.length) >= 4 && levenshtein(x, y) <= 1);
  const matched = ta.filter((x) => tb.some((y) => close(x, y))).length;
  const overlap = (2 * matched) / (ta.length + tb.length);
  return Math.max(lev, overlap * 0.97, jw * 0.95);
}

function bestNameSimilarity(a: ClientSignal, b: ClientSignal) {
  const namesA = [a.name, ...(a.aliases ?? [])];
  const namesB = [b.name, ...(b.aliases ?? [])];
  let best = { sim: 0, viaAlias: false, exact: false };
  for (const [i, x] of namesA.entries()) {
    for (const [j, y] of namesB.entries()) {
      const exact = basicNormalize(x) === basicNormalize(y) || comparisonKey(x) === comparisonKey(y);
      const sim = exact ? 1 : nameSimilarity(x, y);
      if (sim > best.sim) best = { sim, viaAlias: i > 0 || j > 0, exact };
    }
  }
  return best;
}

export function scoreMatch(a: ClientSignal, b: ClientSignal): MatchResult {
  const reasons: MatchReason[] = [];
  const conflicts: string[] = [];
  const add = (code: string, label: string, points: number) => reasons.push({ code, label, points });

  const n = bestNameSimilarity(a, b);
  if (n.exact) add(n.viaAlias ? "alias_exact" : "name_exact", n.viaAlias ? "Matches a known alias exactly" : "Same name after removing case, spacing and punctuation", 80);
  else if (n.sim >= 0.95) add("name_nearly_identical", `Names differ only by a minor spelling variation (${Math.round(n.sim * 100)}%)${n.viaAlias ? " via an alias" : ""}`, 72);
  else if (n.sim >= 0.9) add("name_very_similar", `Names are very similar (${Math.round(n.sim * 100)}%)${n.viaAlias ? " via an alias" : ""}`, 58);
  else if (n.sim >= 0.8) add("name_similar", `Names are similar (${Math.round(n.sim * 100)}%)${n.viaAlias ? " via an alias" : ""}`, 42);
  else if (n.sim >= 0.65) add("name_somewhat_similar", `Names are somewhat similar (${Math.round(n.sim * 100)}%)`, 20);

  // Brands named in the client name. "Horne Kia" vs "Horne Honda" are separate stores.
  const brandsA = new Set([...brandsInName(a.name), ...(a.oem ? [a.oem] : [])]);
  const brandsB = new Set([...brandsInName(b.name), ...(b.oem ? [b.oem] : [])]);
  if (brandsA.size && brandsB.size) {
    const shared = [...brandsA].some((x) => brandsB.has(x));
    if (shared) add("oem_match", `Same brand (${[...brandsA].filter((x) => brandsB.has(x)).join(", ")})`, 5);
    else {
      add("oem_conflict", `Different brands (${[...brandsA].join("/")} vs ${[...brandsB].join("/")}), likely separate locations`, -60);
      conflicts.push("different_brand");
    }
  }

  if (a.domain && b.domain) {
    if (a.domain === b.domain) add("domain_match", `Same website (${a.domain})`, 30);
    else if (a.domain.split(".").slice(-2).join(".") === b.domain.split(".").slice(-2).join(".")) add("domain_related", "Websites share a root domain", 10);
    else if (levenshtein(a.domain.split(".")[0], b.domain.split(".")[0]) <= 2) {
      // e.g. riverbendkai-test.com vs riverbendkia-test.com: almost always a typo, not a different business.
      add("domain_similar", `Websites are nearly identical, possibly a typo (${a.domain} vs ${b.domain})`, 10);
    } else {
      add("domain_conflict", `Different websites (${a.domain} vs ${b.domain})`, -30);
      conflicts.push("different_website");
    }
  }

  const sa = normalizeState(a.state);
  const sb = normalizeState(b.state);
  const ca = normalizeCity(a.city);
  const cb = normalizeCity(b.city);
  if (sa && sb && sa !== sb) {
    add("state_conflict", `Different states (${sa} vs ${sb})`, -35);
    conflicts.push("different_state");
  } else if (ca && cb) {
    if (ca === cb) add("city_match", `Same city${sa && sb ? " and state" : ""}`, 10);
    else {
      add("city_conflict", `Different cities (${a.city} vs ${b.city})`, -20);
      conflicts.push("different_city");
    }
  } else if (sa && sb && sa === sb) add("state_match", "Same state", 3);

  if (a.street && b.street) {
    if (basicNormalize(a.street) === basicNormalize(b.street)) add("address_match", "Same street address", 15);
    else conflicts.push("different_address");
  }

  if (a.agencyPrefix && b.agencyPrefix && a.agencyPrefix !== b.agencyPrefix) {
    add("agency_differs", `Different agencies (${a.agencyPrefix} vs ${b.agencyPrefix}); may be the same business with separate relationships`, 0);
  }

  const raw = reasons.reduce((s, r) => s + r.points, 0);
  // Name evidence is required: website/location alone never produce a strong match.
  let score = Math.max(0, Math.min(100, n.sim < 0.65 ? Math.min(raw, 40) : raw + (n.exact ? 10 : 0)));
  // Safety net: a near-identical name in the same area always goes to a human, even if the websites differ.
  // A wrong "review this" costs a click; a missed duplicate creates a second permanent code.
  const locationConflict = conflicts.includes("different_state") || conflicts.includes("different_city") || conflicts.includes("different_brand");
  if (n.sim >= 0.9 && !locationConflict && score < THRESHOLDS.possible) {
    add("near_identical_name", "Near-identical name with no location or brand conflict: review to be safe", 0);
    score = THRESHOLDS.possible;
  }
  const band = score >= THRESHOLDS.strong && !conflicts.length ? "strong" : score >= THRESHOLDS.likely ? "likely" : score >= THRESHOLDS.possible ? "possible" : "weak";
  return { score, band, reasons, conflicts };
}

/**
 * Is this match safe to apply automatically to a *new-client submission*?
 * Requires an exact name/alias match plus a corroborating website or city/state,
 * no conflicts, and the same agency. Everything else goes to review.
 */
export function isConfirmedExisting(m: MatchResult, sameAgency: boolean): boolean {
  if (!sameAgency || m.conflicts.length) return false;
  const exact = m.reasons.some((r) => r.code === "name_exact" || r.code === "alias_exact");
  const corroborated = m.reasons.some((r) => r.code === "domain_match" || r.code === "city_match" || r.code === "address_match");
  return exact && corroborated && m.score >= THRESHOLDS.strong;
}
