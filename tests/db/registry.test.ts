import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { readFileSync } from "node:fs";
import { setPoolForTests, q, q1 } from "@/lib/db/pool";
import { createClient, decideRegistration, renameClient, setClientStatus } from "@/lib/services/clients";
import { PgAutomationRepo } from "@/lib/db/automationRepo";
import { claimJobs, enqueue } from "@/lib/db/queue";

/**
 * Requires TEST_DATABASE_URL pointing at a disposable database. The schema is
 * dropped and recreated. Never point this at Supabase production.
 */
const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a disposable Postgres database");
if (/supabase\.co/.test(url)) throw new Error("Refusing to run destructive tests against a Supabase host");
const pool = new Pool({ connectionString: url, max: 20 });
const USER = "00000000-0000-0000-0000-000000000001";

beforeAll(async () => {
  await pool.query("drop schema public cascade; create schema public;");
  await pool.query(readFileSync("supabase/migrations/0001_init.sql", "utf8"));
  await pool.query("insert into app_users (id, email, role) values ($1, 'admin@example.com', 'owner')", [USER]);
  setPoolForTests(pool);
});
afterAll(() => pool.end());

describe("code allocation", () => {
  it("refuses production codes until the sequence is unlocked", async () => {
    await expect(createClient({ agencyPrefix: "DH", environment: "production", officialName: "X", entity: { name: "X" } }, USER)).rejects.toThrow(/locked/);
  });

  it("gives 50 simultaneous registrations 50 unique, gap-free codes", async () => {
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => createClient({ agencyPrefix: "DH", environment: "test", officialName: `Dealer ${i}`, entity: { name: `Dealer ${i}` } }, USER)));
    const codes = results.map((r) => r.client_code).sort();
    expect(new Set(codes).size).toBe(50);
    expect(codes[0]).toBe("TDH-001");
    expect(codes[49]).toBe("TDH-050");
  });

  it("keeps independent sequences per agency", async () => {
    const r = await createClient({ agencyPrefix: "DN", environment: "test", officialName: "Noble Client", entity: { name: "Noble Client" } }, USER);
    expect(r.client_code).toBe("TDN-001");
  });

  it("returns the existing relationship instead of a second code for the same business and agency", async () => {
    const a = await createClient({ agencyPrefix: "DD", environment: "test", officialName: "Same Store", entity: { name: "Same Store" } }, USER);
    const [b, c] = await Promise.all([
      createClient({ agencyPrefix: "DD", environment: "test", officialName: "Same Store", entityId: a.entity_id }, USER),
      createClient({ agencyPrefix: "DD", environment: "test", officialName: "Same Store", entityId: a.entity_id }, USER),
    ]);
    expect(b.client_code).toBe(a.client_code);
    expect(c.client_code).toBe(a.client_code);
    const seq = await q1<{ next_value: string }>("select next_value from code_sequences where display_prefix = 'TDD'");
    expect(Number(seq!.next_value)).toBe(2);
  });

  it("lets one dealership have separate codes with two agencies", async () => {
    const dh = await createClient({ agencyPrefix: "DH", environment: "test", officialName: "Shared Kia", entity: { name: "Shared Kia" } }, USER);
    const de = await createClient({ agencyPrefix: "DE", environment: "test", officialName: "Shared Kia", entityId: dh.entity_id }, USER);
    expect(dh.entity_id).toBe(de.entity_id);
    expect(de.client_code).toMatch(/^TDE-/);
  });

  it("supports a dealer group with separate locations", async () => {
    const group = await q1<{ id: string }>("insert into business_entities (kind, name) values ('dealer_group', 'Horne Auto Group') returning id");
    const kia = await createClient({ agencyPrefix: "DH", environment: "test", officialName: "Horne Kia", entity: { name: "Horne Kia", parentEntityId: group!.id } }, USER);
    const honda = await createClient({ agencyPrefix: "DH", environment: "test", officialName: "Horne Honda", entity: { name: "Horne Honda", parentEntityId: group!.id } }, USER);
    expect(kia.client_code).not.toBe(honda.client_code);
  });

  it("makes codes permanent: no edits, no deletes, no sequence rewind", async () => {
    const r = await q1<{ id: string }>("select id from client_relationships limit 1");
    await expect(q("update client_relationships set client_code = 'TDH-999999' where id = $1", [r!.id])).rejects.toThrow(/permanent/);
    await expect(q("delete from client_relationships where id = $1", [r!.id])).rejects.toThrow(/cannot be deleted/);
    await expect(q("update code_sequences set next_value = 1 where display_prefix = 'TDH'")).rejects.toThrow(/backwards/);
  });
});

describe("lifecycle", () => {
  it("records renames as history and aliases, and queues Asana syncs", async () => {
    const r = await createClient({ agencyPrefix: "EH", environment: "test", officialName: "Old Name LLC", entity: { name: "Old Name LLC", kind: "business" } }, USER);
    await renameClient(r.id, "New Name LLC", USER);
    const hist = await q("select * from client_name_history where relationship_id = $1", [r.id]);
    expect(hist).toHaveLength(1);
    const aliases = await q<{ alias: string }>("select alias from client_aliases where relationship_id = $1", [r.id]);
    expect(aliases.map((a) => a.alias)).toContain("Old Name LLC");
    await setClientStatus(r.id, "inactive", USER);
    await setClientStatus(r.id, "active", USER);
    const jobs = await q("select * from processing_jobs where dedupe_key = $1 and status = 'queued'", [`sync_dropdown:${r.id}`]);
    expect(jobs).toHaveLength(1); // deduped while still queued
  });

  it("keeps the audit log append-only", async () => {
    await expect(q("update audit_log set action = 'x'")).rejects.toThrow(/append-only/);
    await expect(q("delete from audit_log")).rejects.toThrow(/append-only/);
  });
});

describe("new client registrations", () => {
  it("collapses simultaneous submissions into one pending registration, then resolves all tasks to one code", async () => {
    const repo = new PgAutomationRepo(pool);
    const subs = ["task-a", "task-b", "task-c"].map((t, i) =>
      repo.upsertPendingRegistration({ agencyPrefix: "DH", environment: "test", name: i === 1 ? "SUNRISE  TOYOTA" : "Sunrise Toyota", domain: "sunrisetoyota.com", taskGid: t, projectGid: "p", suggestions: [] }),
    );
    const out = await Promise.all(subs);
    expect(new Set(out.map((o) => o.registrationId)).size).toBe(1);
    expect(out.filter((o) => o.created)).toHaveLength(1);

    const res = await decideRegistration(out[0].registrationId, { action: "create", officialName: "Sunrise Toyota" }, USER);
    expect(res.status).toBe("approved");
    const jobs = await q<{ task_gid: string }>("select task_gid from processing_jobs where kind = 'process_task' order by task_gid");
    expect(jobs.map((j) => j.task_gid)).toEqual(["task-a", "task-b", "task-c"]);
    await expect(decideRegistration(out[0].registrationId, { action: "reject", reason: "x" }, USER)).rejects.toThrow(/already/);
  });

  it("finds spelling variants through trigram and alias search", async () => {
    const repo = new PgAutomationRepo(pool);
    const c = await repo.findClientCandidates("DH", "test", { name: "Horn Kia" });
    expect(c.map((x) => x.relationship.officialName)).toContain("Horne Kia");
  });
});

describe("queue", () => {
  it("lets concurrent workers claim each job exactly once", async () => {
    await pool.query("update processing_jobs set status = 'skipped' where status in ('queued','waiting')");
    for (let i = 0; i < 30; i++) await enqueue("process_task", `claim-test:${i}`, { taskGid: `ct${i}` });
    const batches = await Promise.all(Array.from({ length: 6 }, (_, i) => claimJobs(`w${i}`, 10, pool)));
    const ids = batches.flat().filter((j) => j.dedupe_key.startsWith("claim-test")).map((j) => j.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(30);
  });
});

describe("code width", () => {
  it("does not truncate numbers above 999", async () => {
    await pool.query("update code_sequences set next_value = 1000 where display_prefix = 'TEH'");
    const r = await createClient({ agencyPrefix: "EH", environment: "test", officialName: "Thousandth", entity: { name: "Thousandth", kind: "business" } }, USER);
    expect(r.client_code).toBe("TEH-1000");
  });
});
