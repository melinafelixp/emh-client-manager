import { comparisonKey } from "./normalize";
import { scoreMatch, THRESHOLDS, type ClientSignal, type MatchReason } from "./match";

/**
 * Groups extracted identities into proposed clients for review.
 *
 * Greedy, representative-based clustering: each record joins the group whose
 * *representative* it matches best (score >= joinThreshold and no hard conflicts).
 * Comparing against the representative rather than any member prevents chaining
 * ("Horne Kia" -> "Horne Kia North" -> "Horne Honda North").
 *
 * Every group is a *proposal*; nothing is merged until a person approves it.
 */

export interface ClusterInput<T> {
  ref: T;
  signal: ClientSignal;
}

export interface ExistingClient {
  relationshipId: string;
  code: string;
  signal: ClientSignal;
}

export interface ProposedGroup<T> {
  representative: ClientSignal;
  proposedName: string;
  members: { ref: T; signal: ClientSignal; score: number; reasons: MatchReason[] }[];
  aliases: string[];
  confidence: number;
  reasons: MatchReason[];
  existingMatch?: { relationshipId: string; code: string; score: number; reasons: MatchReason[] };
  needsReview: boolean;
}

export function clusterIdentities<T>(
  inputs: ClusterInput<T>[],
  existing: ExistingClient[] = [],
  joinThreshold: number = THRESHOLDS.likely,
): ProposedGroup<T>[] {
  // Most common spellings first, so the representative is the most-used name.
  const freq = new Map<string, number>();
  for (const i of inputs) freq.set(comparisonKey(i.signal.name), (freq.get(comparisonKey(i.signal.name)) ?? 0) + 1);
  const ordered = [...inputs].sort((a, b) => (freq.get(comparisonKey(b.signal.name)) ?? 0) - (freq.get(comparisonKey(a.signal.name)) ?? 0) || a.signal.name.localeCompare(b.signal.name));

  const groups: ProposedGroup<T>[] = [];
  for (const input of ordered) {
    let best: { g: ProposedGroup<T>; score: number; reasons: MatchReason[] } | undefined;
    for (const g of groups) {
      const m = scoreMatch(g.representative, input.signal);
      if (m.conflicts.length || m.score < joinThreshold) continue;
      if (!best || m.score > best.score) best = { g, score: m.score, reasons: m.reasons };
    }
    if (best) {
      best.g.members.push({ ref: input.ref, signal: input.signal, score: best.score, reasons: best.reasons });
      // Fill gaps in the representative from later members (website, location)
      const r = best.g.representative;
      r.domain ??= input.signal.domain;
      r.city ??= input.signal.city;
      r.state ??= input.signal.state;
      r.oem ??= input.signal.oem;
    } else {
      groups.push({
        representative: { ...input.signal, aliases: [] },
        proposedName: input.signal.name,
        members: [{ ref: input.ref, signal: input.signal, score: 100, reasons: [{ code: "representative", label: "Most common spelling in this group", points: 0 }] }],
        aliases: [],
        confidence: 100,
        reasons: [],
        needsReview: false,
      });
    }
  }

  for (const g of groups) {
    const spellings = new Set(g.members.map((m) => m.signal.name));
    spellings.delete(g.proposedName);
    g.aliases = [...spellings];
    g.confidence = Math.min(...g.members.map((m) => m.score));
    const reasonSet = new Map<string, MatchReason>();
    for (const m of g.members.slice(1)) for (const r of m.reasons) reasonSet.set(r.code, r);
    g.reasons = [...reasonSet.values()];

    let bestExisting: ProposedGroup<T>["existingMatch"];
    for (const e of existing) {
      const m = scoreMatch({ ...g.representative, aliases: g.aliases }, e.signal);
      if (m.score >= THRESHOLDS.possible && (!bestExisting || m.score > bestExisting.score)) {
        bestExisting = { relationshipId: e.relationshipId, code: e.code, score: m.score, reasons: m.reasons };
      }
    }
    g.existingMatch = bestExisting;
    g.needsReview = g.members.length > 1 || !!bestExisting || g.confidence < THRESHOLDS.strong;
  }

  return groups.sort((a, b) => b.members.length - a.members.length);
}

/** Pairs of separate groups that look related (shown as "possible duplicates" to merge manually). */
export function relatedGroupPairs<T>(groups: ProposedGroup<T>[], min = THRESHOLDS.possible) {
  const out: { a: number; b: number; score: number; reasons: MatchReason[]; conflicts: string[] }[] = [];
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      const m = scoreMatch(groups[i].representative, groups[j].representative);
      if (m.score >= min) out.push({ a: i, b: j, score: m.score, reasons: m.reasons, conflicts: m.conflicts });
    }
  }
  return out.sort((x, y) => y.score - x.score);
}
