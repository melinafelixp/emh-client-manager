import { describe, expect, it } from "vitest";
import { cleanClientName, extractDomain, normalizeState } from "@/lib/dedupe/normalize";
import { isConfirmedExisting, scoreMatch, THRESHOLDS } from "@/lib/dedupe/match";
import { clusterIdentities, relatedGroupPairs } from "@/lib/dedupe/cluster";

describe("cleanClientName", () => {
  it.each([
    ["Horne Kia", "Horne Kia"],
    ["HORNE KIA HOT", "Horne Kia"],
    ["Horne Kia - January 2027", "Horne Kia"],
    ["Horne Kia - Jan 2027 - Direct Mail", "Horne Kia"],
    ["Horne Kia | DM | 01/2027", "Horne Kia"],
    ["Horne Kia #48213", "Horne Kia"],
    ["Hot Springs Ford", "Hot Springs Ford"],
    ["Kia of Hot Springs", "Kia of Hot Springs"],
    ["Direct Auto Sales", "Direct Auto Sales"],
    ["DH-001 - Horne Kia - January 2027", "Horne Kia"],
  ])("%s -> %s", (raw, expected) => {
    const r = cleanClientName(raw.replace(/^DH-\d+ - /, ""));
    expect(r.cleaned).toBe(expected);
  });

  it("detects the campaign month", () => {
    expect(cleanClientName("Horne Kia - January 2027").month).toEqual({ month: 1, year: 2027 });
    expect(cleanClientName("Horne Kia | 03/2027").month).toEqual({ month: 3, year: 2027 });
  });
});

describe("helpers", () => {
  it("extracts domains and ignores generic platforms", () => {
    expect(extractDomain("https://www.HorneKia.com/inventory")).toBe("hornekia.com");
    expect(extractDomain("https://app.asana.com/0/123")).toBeUndefined();
  });
  it("normalizes states", () => {
    expect(normalizeState("Arizona")).toBe("AZ");
    expect(normalizeState("az")).toBe("AZ");
  });
});

describe("scoreMatch", () => {
  it("treats spelling variations of the same dealership as a strong match", () => {
    for (const v of ["Horn Kia", "Horne of Kia", "HORN KIA", "horne kia"]) {
      const m = scoreMatch({ name: "Horne Kia" }, { name: v });
      expect(m.score, v).toBeGreaterThanOrEqual(75);
      expect(m.conflicts).toEqual([]);
    }
  });
  it("keeps different brands of one dealer group apart", () => {
    const m = scoreMatch({ name: "Horne Kia" }, { name: "Horne Honda" });
    expect(m.conflicts).toContain("different_brand");
    expect(m.score).toBeLessThan(55);
  });
  it("keeps same-named stores in different cities apart", () => {
    const m = scoreMatch({ name: "Sunrise Ford", city: "Fresno", state: "CA" }, { name: "Sunrise Ford", city: "Tulsa", state: "OK" });
    expect(m.conflicts).toContain("different_state");
    expect(m.band).not.toBe("strong");
  });
  it("does not call similar but different businesses strong", () => {
    const m = scoreMatch({ name: "Smith Chevrolet" }, { name: "Smithson Chevrolet", domain: "smithsonchevy.com" });
    expect(m.band).not.toBe("strong");
  });
  it("only confirms an existing client with corroborating evidence", () => {
    const exactOnly = scoreMatch({ name: "Horne Kia" }, { name: "Horne Kia" });
    expect(isConfirmedExisting(exactOnly, true)).toBe(false);
    const withSite = scoreMatch({ name: "Horne Kia", domain: "hornekia.com" }, { name: "Horne Kia", domain: "hornekia.com" });
    expect(isConfirmedExisting(withSite, true)).toBe(true);
    expect(isConfirmedExisting(withSite, false)).toBe(false);
  });
  it("explains itself", () => {
    const m = scoreMatch({ name: "Horne Kia", domain: "hornekia.com" }, { name: "Horn Kia", domain: "hornekia.com" });
    expect(m.reasons.map((r) => r.code)).toContain("domain_match");
    expect(m.reasons.every((r) => r.label.length > 0)).toBe(true);
  });
});

describe("clusterIdentities", () => {
  it("groups the Horne Kia variants and keeps Horne Honda separate", () => {
    const names = ["Horne Kia", "Horn Kia", "Horne of Kia", "Horne Kia", "HORN KIA", "Horne Honda", "Horne Honda"];
    const groups = clusterIdentities(names.map((n, i) => ({ ref: i, signal: { name: cleanClientName(n).cleaned } })));
    const kia = groups.find((g) => g.proposedName === "Horne Kia")!;
    expect(kia.members).toHaveLength(5);
    expect(kia.aliases.sort()).toEqual(["Horn Kia", "Horne of Kia"].sort());
    expect(groups.find((g) => g.proposedName === "Horne Honda")!.members).toHaveLength(2);
    expect(relatedGroupPairs(groups).filter((p) => !p.conflicts.length)).toHaveLength(0);
  });
  it("matches a group to an existing directory client", () => {
    const groups = clusterIdentities([{ ref: 1, signal: { name: "Horn Kia" } }], [{ relationshipId: "r1", code: "DH-001", signal: { name: "Horne Kia" } }]);
    expect(groups[0].existingMatch?.code).toBe("DH-001");
  });
});

describe("typos and exact matches", () => {
  it("treats a transposed-letter typo as the same name", () => {
    expect(scoreMatch({ name: "Sample Kia" }, { name: "Sampel Kia" }).score).toBeGreaterThanOrEqual(75);
  });
  it("scores an exact normalized match as strong", () => {
    expect(scoreMatch({ name: "Sample Kia" }, { name: "SAMPLE KIA" }).band).toBe("strong");
  });
});

describe("typo safety net (Stage 2 finding)", () => {
  it("treats a one-letter website typo as nearly identical, not a conflict", () => {
    const m = scoreMatch({ name: "Riverbend Kai", domain: "riverbendkai.com", city: "Austin", state: "TX" }, { name: "Riverbend Kia", domain: "riverbendkia.com", city: "Austin", state: "Texas" });
    expect(m.conflicts).toEqual([]);
    expect(m.score).toBeGreaterThanOrEqual(THRESHOLDS.possible);
    expect(isConfirmedExisting(m, true)).toBe(false);
  });
  it("still sends a near-identical name in the same city to review when websites truly differ", () => {
    const m = scoreMatch({ name: "Riverbend Kai", domain: "totallydifferent.com", city: "Austin", state: "TX" }, { name: "Riverbend Kia", domain: "riverbendkia.com", city: "Austin", state: "TX" });
    expect(m.score).toBeGreaterThanOrEqual(THRESHOLDS.possible);
  });
  it("does not apply the safety net across states", () => {
    const m = scoreMatch({ name: "Riverbend Kai", city: "Austin", state: "TX" }, { name: "Riverbend Kia", city: "Tulsa", state: "OK" });
    expect(m.score).toBeLessThan(THRESHOLDS.possible);
  });
});
