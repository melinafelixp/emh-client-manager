import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { AsanaClient, AsanaWriteBlockedError } from "@/lib/asana/client";
import { verifySignature, eventKey, taskGidFromEvent } from "@/lib/automation/webhook";
import { planDropdownSync } from "@/lib/automation/dropdownSync";
import { diffDirectory, diffDropdown } from "@/lib/automation/reconcile";
import { buildDropdownLabel, buildTaskName, formatClientCode, parseDropdownLabel } from "@/lib/naming";
import { effectiveWriteMode } from "@/lib/env";

function fakeFetch(responses: { status: number; body?: unknown; headers?: Record<string, string> }[]) {
  const calls: { url: string; method: string }[] = [];
  const fn = (async (url: URL, init: RequestInit) => {
    calls.push({ url: String(url), method: init.method ?? "GET" });
    const r = responses.shift()!;
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: r.headers });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe("AsanaClient safety", () => {
  it("blocks every write in read-only mode without making a request", async () => {
    const f = fakeFetch([]);
    const c = new AsanaClient({ token: "x".repeat(20), fetchImpl: f.fn });
    await expect(c.updateTask("1", { name: "x" }, { projectGids: ["p"], purpose: "t" })).rejects.toBeInstanceOf(AsanaWriteBlockedError);
    await expect(c.createEnumOption("f", { name: "x" }, { projectGids: ["p"], purpose: "t" })).rejects.toBeInstanceOf(AsanaWriteBlockedError);
    expect(f.calls).toHaveLength(0);
  });
  it("blocks writes to projects that are not approved", async () => {
    const c = new AsanaClient({ token: "x".repeat(20), writeMode: "test_only", writableProjectGids: ["test"], fetchImpl: fakeFetch([]).fn });
    await expect(c.updateTask("1", {}, { projectGids: ["production"], purpose: "t" })).rejects.toThrow(/not approved/);
    await expect(c.createEnumOption("dmh-field", { name: "x" }, { projectGids: ["test"], purpose: "t" })).rejects.toThrow(/field dmh-field/);
  });
  it("honours Retry-After on 429 and then succeeds", async () => {
    const waits: number[] = [];
    const f = fakeFetch([{ status: 429, headers: { "retry-after": "7" }, body: {} }, { status: 200, body: { data: { gid: "1" } } }]);
    const c = new AsanaClient({ token: "x".repeat(20), fetchImpl: f.fn, sleep: async (ms) => void waits.push(ms) });
    expect(await c.get("/tasks/1")).toEqual({ gid: "1" });
    expect(waits).toEqual([7000]);
  });
  it("paginates until next_page is null", async () => {
    const f = fakeFetch([{ status: 200, body: { data: [{ gid: "a" }], next_page: { offset: "o2" } } }, { status: 200, body: { data: [{ gid: "b" }], next_page: null } }]);
    const c = new AsanaClient({ token: "x".repeat(20), fetchImpl: f.fn });
    expect((await c.getAll<{ gid: string }>("/tasks", { project: "p" })).map((t) => t.gid)).toEqual(["a", "b"]);
    expect(f.calls[1].url).toContain("offset=o2");
  });
  it("never serializes the token", () => {
    const c = new AsanaClient({ token: "secret-token-value-123" });
    expect(JSON.stringify(c)).not.toContain("secret-token");
  });
  it("uses the stricter of env and app write mode", () => {
    expect(effectiveWriteMode("off", "production")).toBe("off");
    expect(effectiveWriteMode("production", "test_only")).toBe("test_only");
  });
});

describe("webhooks", () => {
  it("verifies HMAC-SHA256 signatures over the raw body", () => {
    const body = JSON.stringify({ events: [] });
    const sig = createHmac("sha256", "s3cret").update(body).digest("hex");
    expect(verifySignature(body, sig, "s3cret")).toBe(true);
    expect(verifySignature(body + " ", sig, "s3cret")).toBe(false);
    expect(verifySignature(body, sig, "other")).toBe(false);
    expect(verifySignature(body, null, "s3cret")).toBe(false);
  });
  it("dedupes identical events and extracts task gids", () => {
    const e = { action: "changed", resource: { gid: "t1", resource_type: "task", resource_subtype: "default_task" }, created_at: "2026-12-01T00:00:00Z" };
    expect(eventKey("w", e)).toBe(eventKey("w", { ...e }));
    expect(taskGidFromEvent(e)).toBe("t1");
    expect(taskGidFromEvent({ ...e, resource: { gid: "s", resource_type: "story" } })).toBeNull();
    expect(taskGidFromEvent({ ...e, action: "deleted" })).toBeNull();
  });
});

describe("naming", () => {
  it("formats codes, labels and task names", () => {
    expect(formatClientCode("DH", 1)).toBe("DH-001");
    expect(formatClientCode("TDH", 12)).toBe("TDH-012");
    expect(buildDropdownLabel("DH-001", "Horne Kia")).toBe("DH-001 - Horne Kia");
    expect(buildTaskName({ code: "DH-001", name: "Horne Kia", campaignMonthDate: "2027-01-01" })).toBe("DH-001 - Horne Kia - January 2027");
    expect(buildTaskName({ code: "DH-001", name: "Horne Kia", campaignMonthDate: "2027-01-15", suffixEnabled: true, suffix: "Direct Mail" })).toBe("DH-001 - Horne Kia - January 2027 - Direct Mail");
    expect(buildTaskName({ code: "DH-001", name: "Horne Kia", campaignMonthDate: "2027-01-01", suffixEnabled: false, suffix: "Direct Mail" })).toBe("DH-001 - Horne Kia - January 2027");
    expect(() => buildTaskName({ code: "DH-001", name: "x", campaignMonthDate: null })).toThrow();
    expect(parseDropdownLabel("DH-001 - Horne Kia")).toEqual({ code: "DH-001", name: "Horne Kia" });
  });
});

describe("dropdown sync planning", () => {
  const cap = { limit: 500, warn_at: 425, block_at: 490 };
  const newClient = { gid: "nc", name: "New Client / Not Listed", enabled: true };
  it("creates before the New Client option", () => {
    const p = planDropdownSync({ code: "DH-001", officialName: "Horne Kia", status: "active", mappedOptionGid: null, fieldOptions: [newClient], newClientOptionGid: "nc", capacity: cap });
    expect(p.action).toEqual({ kind: "create", label: "DH-001 - Horne Kia", insertBefore: "nc" });
  });
  it("adopts an existing option with the same label instead of duplicating", () => {
    const p = planDropdownSync({ code: "DH-001", officialName: "Horne Kia", status: "active", mappedOptionGid: null, fieldOptions: [{ gid: "o1", name: "DH-001 - Horne Kia", enabled: true }, newClient], newClientOptionGid: "nc", capacity: cap });
    expect(p.action).toEqual({ kind: "adopt", optionGid: "o1", label: "DH-001 - Horne Kia" });
  });
  it("disables on inactive, re-enables on return, renames on name change", () => {
    const opts = [{ gid: "o1", name: "DH-001 - Horne Kia", enabled: true }, newClient];
    expect(planDropdownSync({ code: "DH-001", officialName: "Horne Kia", status: "inactive", mappedOptionGid: "o1", fieldOptions: opts, newClientOptionGid: "nc", capacity: cap }).action).toMatchObject({ kind: "update", enabled: false });
    const off = [{ ...opts[0], enabled: false }, newClient];
    expect(planDropdownSync({ code: "DH-001", officialName: "Horne Kia", status: "active", mappedOptionGid: "o1", fieldOptions: off, newClientOptionGid: "nc", capacity: cap }).action).toMatchObject({ kind: "update", enabled: true });
    expect(planDropdownSync({ code: "DH-001", officialName: "Horne Kia North", status: "active", mappedOptionGid: "o1", fieldOptions: opts, newClientOptionGid: "nc", capacity: cap }).action).toMatchObject({ kind: "update", name: "DH-001 - Horne Kia North" });
  });
  it("blocks near capacity and warns earlier, counting disabled options", () => {
    const many = Array.from({ length: 490 }, (_, i) => ({ gid: `o${i}`, name: `DH-${String(i + 10).padStart(5, "0")} - X`, enabled: i % 2 === 0 }));
    const p = planDropdownSync({ code: "DH-9999", officialName: "New", status: "active", mappedOptionGid: null, fieldOptions: many, newClientOptionGid: null, capacity: cap });
    expect(p.action.kind).toBe("blocked");
    expect(p.capacityWarning).toBeDefined();
  });
  it("flags a mapped option that disappeared (missing dropdown option)", () => {
    expect(planDropdownSync({ code: "DH-001", officialName: "Horne Kia", status: "active", mappedOptionGid: "gone", fieldOptions: [newClient], newClientOptionGid: "nc", capacity: cap }).action.kind).toBe("conflict");
  });
});

describe("reconciliation", () => {
  const db = [
    { relationshipId: "r1", code: "DH-001", officialName: "Horne Kia", status: "active" as const, directoryTaskGid: "d1", optionGid: "o1", lastPushed: { name: "Horne Kia", client_code: "DH-001", status: "Active" } },
    { relationshipId: "r2", code: "DH-002", officialName: "Sunrise Ford", status: "active" as const, directoryTaskGid: null, optionGid: null },
  ];
  it("reports directory drift without fixing it, and marks edits made in Asana", () => {
    const d = diffDirectory(db, [{ gid: "d1", name: "Horne KIA (edited)", values: { client_code: "DH-001", status: "Active" } }, { gid: "d9", name: "Stray", values: { client_code: null } }]);
    expect(d.map((x) => x.type).sort()).toEqual(["directory_value_differs", "missing_directory_task", "unknown_directory_task"]);
    expect(d.find((x) => x.type === "directory_value_differs")).toMatchObject({ editedInAsana: true, field: "name" });
  });
  it("reports dropdown drift", () => {
    const d = diffDropdown(db, [{ gid: "o1", name: "DH-001 - Horne Kia", enabled: false }, { gid: "nc", name: "New Client / Not Listed", enabled: true }, { gid: "ox", name: "DH-TEST - Example Kia", enabled: true }]);
    expect(d.map((x) => x.type).sort()).toEqual(["dropdown_enabled_differs", "missing_dropdown_option", "unmapped_dropdown_option"]);
  });
});

describe("3-digit codes", () => {
  it("pads to 3 and grows past 999 without truncating", () => {
    expect(formatClientCode("DH", 7)).toBe("DH-007");
    expect(formatClientCode("DH", 1234)).toBe("DH-1234");
    expect(parseDropdownLabel("DH-1234 - Big Store")).toEqual({ code: "DH-1234", name: "Big Store" });
  });
});

describe("reconciliation of address fields (Stage 2 finding)", () => {
  it("reports a city edited by hand in the Asana directory", () => {
    const db = [{ relationshipId: "r2", code: "TDH-002", officialName: "TEST Riverbend Hyundai", status: "active" as const, directoryTaskGid: "d2", optionGid: "o2", lastPushed: { directory_city: "Austin" }, expected: { directory_city: "Austin", directory_street: null } }];
    const d = diffDirectory(db, [{ gid: "d2", name: "TEST Riverbend Hyundai", values: { client_code: "TDH-002", status: "Active", directory_city: "Houston" } }]);
    expect(d).toEqual([expect.objectContaining({ type: "directory_value_differs", field: "directory_city", db: "Austin", asana: "Houston", editedInAsana: true })]);
  });
  it("ignores fields that are not mapped on the directory", () => {
    const db = [{ relationshipId: "r2", code: "TDH-002", officialName: "X", status: "active" as const, directoryTaskGid: "d2", optionGid: "o2", expected: { directory_dealer_group: "Group" } }];
    expect(diffDirectory(db, [{ gid: "d2", name: "X", values: { client_code: "TDH-002", status: "Active" } }])).toEqual([]);
  });
});
