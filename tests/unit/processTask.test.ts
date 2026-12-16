import { beforeEach, describe, expect, it } from "vitest";
import { processTask } from "@/lib/automation/processTask";
import { AsanaApiError } from "@/lib/asana/client";
import { FakeAsana, FakeRepo, makeTask, OPT, F, projectConfig, PROJECT } from "./fakes";

let asana: FakeAsana;
let repo: FakeRepo;
const run = (gid = "t1", now = new Date("2026-12-01T01:00:00Z")) => processTask(gid, { asana, repo, now: () => now });

beforeEach(() => {
  asana = new FakeAsana();
  repo = new FakeRepo();
});

describe("existing client", () => {
  it("populates client fields and renames using the campaign month", async () => {
    asana.add(makeTask({ month: "2027-01-01" }));
    const out = await run();
    expect(out.kind).toBe("updated");
    const t = (await asana.getTask("t1"))!;
    expect(t.name).toBe("TDH-00001 - Horne Kia - January 2027");
    const val = (g: string) => t.custom_fields!.find((c) => c.gid === g)!;
    expect(val(F.code).text_value).toBe("TDH-00001");
    expect(val(F.official).text_value).toBe("Horne Kia");
    expect(val(F.agency).enum_value?.gid).toBe(OPT.agencyDH);
    expect(val(F.verification).enum_value?.gid).toBe(OPT.verified);
    expect(val(F.record).reference_value?.map((r) => r.gid)).toEqual(["dir-1"]);
    expect(repo.jobs).toEqual([expect.objectContaining({ taskGid: "t1", relationshipId: "r1" })]);
    expect(repo.audits.some((a) => a.action === "task.processed")).toBe(true);
  });

  it("uses the campaign month, not the creation date", async () => {
    asana.add(makeTask({ month: "2027-03-01", createdAt: "2026-12-01T00:00:00Z" }));
    await run();
    expect((await asana.getTask("t1"))!.name).toBe("TDH-00001 - Horne Kia - March 2027");
  });

  it("is idempotent: retrying an already processed task writes nothing", async () => {
    asana.add(makeTask());
    await run();
    const writes = asana.updates.length;
    expect(await run()).toEqual({ kind: "no_change" });
    expect(await run()).toEqual({ kind: "no_change" });
    expect(asana.updates.length).toBe(writes);
  });

  it("does not loop when its own update triggers another webhook event", async () => {
    asana.add(makeTask());
    await run(); // our write -> Asana fires "changed" -> job re-enqueued
    for (let i = 0; i < 5; i++) expect((await run()).kind).toBe("no_change");
    expect(asana.updates).toHaveLength(1);
  });

  it("only writes the fields that actually differ", async () => {
    asana.add(makeTask());
    await run();
    // Someone changes the campaign month afterwards
    const t = asana.tasks.get("t1")!;
    t.custom_fields!.find((c) => c.gid === F.month)!.date_value = { date: "2027-02-01", date_time: null };
    await run();
    expect(asana.updates[1].data).toEqual({ name: "TDH-00001 - Horne Kia - February 2027" });
  });

  it("does nothing while automation is paused", async () => {
    repo.paused = true;
    asana.add(makeTask());
    expect(await run()).toEqual({ kind: "paused" });
    expect(asana.updates).toHaveLength(0);
  });
});

describe("eligibility", () => {
  it("waits when campaign month is missing, then opens a review after the grace period", async () => {
    asana.add(makeTask({ month: null, createdAt: "2026-12-01T00:50:00Z" }));
    expect((await run()).kind).toBe("waiting");
    expect(repo.reviews).toHaveLength(0);
    const later = await run("t1", new Date("2026-12-01T02:00:00Z"));
    expect(later.kind).toBe("review");
    expect(repo.reviews[0].kind).toBe("missing_information");
    expect(asana.updates).toHaveLength(0);
  });

  it("waits when client selection is missing", async () => {
    asana.add(makeTask({ selection: null, createdAt: "2026-12-01T00:59:00Z" }));
    const out = await run();
    expect(out.kind).toBe("waiting");
    expect(asana.updates).toHaveLength(0);
  });

  it("ignores subtasks and tasks in projects without automation", async () => {
    asana.add(makeTask({ parent: true }));
    expect((await run()).kind).toBe("not_eligible");
    asana.add(makeTask({ gid: "t2", projects: ["other-project"] }));
    expect((await run("t2")).kind).toBe("not_eligible");
    expect(asana.updates).toHaveLength(0);
  });

  it("waits for the settle period so form values can finish arriving", async () => {
    repo.configs = [projectConfig({ eligibility: { ...projectConfig().eligibility, settle_seconds: 120 } })];
    asana.add(makeTask({ createdAt: "2026-12-01T00:59:30Z" }));
    expect((await run()).kind).toBe("waiting");
  });

  it("never processes tasks created before automation was enabled", async () => {
    repo.configs = [projectConfig({ eligibility: { ...projectConfig().eligibility, created_after: "2026-12-15T00:00:00Z" } })];
    asana.add(makeTask());
    expect((await run()).kind).toBe("not_eligible");
  });

  it("processes a multi-homed task once using the enabled project", async () => {
    asana.add(makeTask({ projects: ["unrelated", PROJECT] }));
    expect((await run()).kind).toBe("updated");
    expect(asana.updates).toHaveLength(1);
  });

  it("flags a task that sits in projects for two different agencies", async () => {
    repo.configs = [projectConfig(), projectConfig({ id: "cfg2", projectGid: "p-noble", agencyPrefix: "DN" })];
    asana.add(makeTask({ projects: [PROJECT, "p-noble"] }));
    expect((await run()).kind).toBe("review");
    expect(asana.updates).toHaveLength(0);
  });
});

describe("problem selections", () => {
  it("flags an unmapped dropdown option instead of guessing from its label", async () => {
    asana.add(makeTask({ selection: OPT.unmapped }));
    expect((await run()).kind).toBe("review");
    expect(repo.reviews[0].dedupeKey).toBe(`unmapped-option:${OPT.unmapped}`);
    expect(asana.updates[0].data).toEqual({ custom_fields: { [F.verification]: OPT.error } });
  });

  it("does not process jobs for an inactive client", async () => {
    asana.add(makeTask({ selection: OPT.hondaInactive }));
    expect((await run()).kind).toBe("review");
    expect(asana.tasks.get("t1")!.name).toBe("Horne Kia January HOT");
  });

  it("processes normally once an inactive client returns", async () => {
    repo.relationships[1].status = "active";
    asana.add(makeTask({ selection: OPT.hondaInactive }));
    expect((await run()).kind).toBe("updated");
    expect(asana.tasks.get("t1")!.name).toBe("TDH-00002 - Horne Honda - January 2027");
  });

  it("renames future jobs after a client name change", async () => {
    asana.add(makeTask());
    await run();
    repo.relationships[0].officialName = "Horne Kia of Avondale";
    expect((await run()).kind).toBe("updated");
    expect(asana.tasks.get("t1")!.name).toBe("TDH-00001 - Horne Kia of Avondale - January 2027");
  });

  it("propagates Asana rate-limit errors so the queue retries later", async () => {
    asana.add(makeTask());
    asana.failNext.push(new AsanaApiError("rate limited", 429, true, "/tasks/t1"));
    await expect(run()).rejects.toMatchObject({ status: 429, retryable: true });
    expect((await run()).kind).toBe("updated");
  });
});

describe("new clients", () => {
  it("creates a pending registration for a genuinely new client", async () => {
    asana.add(makeTask({ selection: OPT.newClient, newClient: { name: "Sunrise Toyota", site: "sunrisetoyota.com", city: "Mesa", state: "Arizona" } }));
    const out = await run();
    expect(out.kind).toBe("registration_pending");
    expect(repo.reviews[0].kind).toBe("new_client_registration");
    expect(asana.updates[0].data).toEqual({ custom_fields: { [F.verification]: OPT.pending } });
  });

  it("collapses simultaneous submissions of the same new client into one registration", async () => {
    asana.add(makeTask({ gid: "a", selection: OPT.newClient, newClient: { name: "Sunrise Toyota", site: "https://www.sunrisetoyota.com" } }));
    asana.add(makeTask({ gid: "b", selection: OPT.newClient, newClient: { name: "SUNRISE TOYOTA", site: "sunrisetoyota.com/" } }));
    await Promise.all([run("a"), run("b")]);
    expect(repo.registrations).toHaveLength(1);
    expect(repo.registrations[0].tasks.sort()).toEqual(["a", "b"]);
    expect(repo.reviews.filter((r) => r.kind === "new_client_registration")).toHaveLength(1);
  });

  it("flags a spelling variation of an existing client as a potential duplicate", async () => {
    asana.add(makeTask({ selection: OPT.newClient, newClient: { name: "Horn Kia", city: "Phoenix", state: "AZ" } }));
    expect((await run()).kind).toBe("review");
    expect(repo.reviews[0].kind).toBe("duplicate_candidate");
    expect(asana.updates[0].data).toEqual({ custom_fields: { [F.verification]: OPT.dup } });
    expect(asana.tasks.get("t1")!.name).toBe("Horne Kia January HOT");
  });

  it("associates an exact, corroborated match with the existing client", async () => {
    asana.add(makeTask({ selection: OPT.newClient, newClient: { name: "Horne Kia", site: "hornekia.com", city: "Phoenix", state: "AZ" } }));
    expect((await run()).kind).toBe("updated");
    const t = asana.tasks.get("t1")!;
    expect(t.custom_fields!.find((c) => c.gid === F.selection)!.enum_value!.gid).toBe(OPT.horne);
    expect(t.name).toBe("TDH-00001 - Horne Kia - January 2027");
  });

  it("does not merge similarly named but different clients", async () => {
    asana.add(makeTask({ selection: OPT.newClient, newClient: { name: "Horne Hyundai", city: "Phoenix", state: "AZ" } }));
    expect((await run()).kind).toBe("registration_pending");
  });

  it("after approval, replaces New Client with the new option and renames", async () => {
    asana.add(makeTask({ selection: OPT.newClient, newClient: { name: "Sunrise Toyota" } }));
    await run();
    repo.relationships.push({ id: "r9", entityId: "e9", code: "TDH-00009", officialName: "Sunrise Toyota", status: "active", agencyPrefix: "DH", environment: "test", directoryTaskGid: "dir-9", optionGid: null });
    repo.registeredTaskRel.set("t1", "r9");
    expect((await run()).kind).toBe("waiting"); // option not created yet
    repo.relationships.at(-1)!.optionGid = "o-sunrise";
    expect((await run()).kind).toBe("updated");
    const t = asana.tasks.get("t1")!;
    expect(t.custom_fields!.find((c) => c.gid === F.selection)!.enum_value!.gid).toBe("o-sunrise");
    expect(t.name).toBe("TDH-00009 - Sunrise Toyota - January 2027");
  });

  it("reports a missing new client name", async () => {
    asana.add(makeTask({ selection: OPT.newClient }));
    expect((await run()).kind).toBe("review");
    expect(repo.reviews[0].kind).toBe("missing_information");
  });
});
