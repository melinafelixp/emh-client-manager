import type { PoolClient } from "pg";
import { q, q1, tx } from "@/lib/db/pool";
import { writeAudit } from "@/lib/db/audit";
import { enqueue } from "@/lib/db/queue";

/**
 * Client registry operations. Every operation is one database transaction, and every
 * Asana side effect is queued (outbox pattern) so it is retried until it succeeds and
 * can never leave the registry half-written.
 */

export interface NewEntity {
  kind?: string;
  name: string;
  websiteDomain?: string | null;
  street?: string | null;
  city?: string | null;
  state?: string | null;
  oem?: string | null;
  industry?: string | null;
  automotiveTier?: string | null;
  parentEntityId?: string | null;
}

export interface CreateClientInput {
  entityId?: string;             // existing physical business (e.g. same store, second agency)
  entity?: NewEntity;            // or a new one
  agencyPrefix: string;
  environment: "production" | "test";
  officialName: string;
  aliases?: string[];
  status?: "pending_verification" | "active";
  salesRepAsanaGid?: string | null;
}

export interface RelationshipRow {
  id: string;
  client_code: string;
  official_name: string;
  entity_id: string;
  status: string;
}

export async function createClient(input: CreateClientInput, userId: string | null, c?: PoolClient): Promise<RelationshipRow> {
  const run = async (db: PoolClient) => {
    let entityId = input.entityId;
    if (!entityId) {
      if (!input.entity) throw new Error("entity or entityId is required");
      const e = input.entity;
      const row = await q1<{ id: string }>(
        `insert into business_entities (kind, name, website_domain, street, city, state, oem, industry, automotive_tier, parent_entity_id)
         values (coalesce($1,'dealership')::entity_kind,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
        [e.kind ?? null, e.name, e.websiteDomain ?? null, e.street ?? null, e.city ?? null, e.state ?? null, e.oem ?? null, e.industry ?? null, e.automotiveTier ?? null, e.parentEntityId ?? null],
        db,
      );
      entityId = row!.id;
    }
    const rel = await q1<RelationshipRow>("select * from register_client_relationship($1, $2, $3, $4, $5, $6)", [entityId, input.agencyPrefix, input.environment, input.officialName, input.status ?? "active", userId], db);
    if (!rel) throw new Error("Code allocation failed");
    if (input.salesRepAsanaGid) await q("update client_relationships set sales_rep_asana_gid = $2 where id = $1", [rel.id, input.salesRepAsanaGid], db);
    for (const alias of new Set([input.officialName, ...(input.aliases ?? [])])) {
      await q("insert into client_aliases (entity_id, relationship_id, alias, source) values ($1,$2,$3,'manual') on conflict do nothing", [entityId, rel.id, alias], db);
    }
    await writeAudit({ actorType: userId ? "user" : "system", actorId: userId, action: "client.created", entityType: "client_relationship", entityId: rel.id, after: { code: rel.client_code, name: rel.official_name, agency: input.agencyPrefix, environment: input.environment } }, db);
    await enqueue("sync_directory", `sync_directory:${rel.id}`, { payload: { relationshipId: rel.id } }, db);
    await enqueue("sync_dropdown", `sync_dropdown:${rel.id}`, { payload: { relationshipId: rel.id }, delaySeconds: 5 }, db);
    return rel;
  };
  return c ? run(c) : tx(run);
}

export async function setClientStatus(relationshipId: string, status: "pending_verification" | "active" | "inactive", userId: string) {
  return tx(async (db) => {
    const before = await q1<{ status: string }>("select status from client_relationships where id = $1 for update", [relationshipId], db);
    if (!before) throw new Error("Client not found");
    if (before.status === status) return;
    await q("update client_relationships set status = $2 where id = $1", [relationshipId, status], db);
    await writeAudit({ actorType: "user", actorId: userId, action: "client.status_changed", entityType: "client_relationship", entityId: relationshipId, before, after: { status } }, db);
    await enqueue("sync_directory", `sync_directory:${relationshipId}`, { payload: { relationshipId } }, db);
    await enqueue("sync_dropdown", `sync_dropdown:${relationshipId}`, { payload: { relationshipId } }, db);
  });
}

/** Renames keep the code; the old name is recorded in history and kept as an alias (DB trigger). */
export async function renameClient(relationshipId: string, newName: string, userId: string) {
  const name = newName.trim();
  if (!name) throw new Error("Name is required");
  return tx(async (db) => {
    const before = await q1<{ official_name: string }>("select official_name from client_relationships where id = $1 for update", [relationshipId], db);
    if (!before) throw new Error("Client not found");
    if (before.official_name === name) return;
    await q("update client_relationships set official_name = $2 where id = $1", [relationshipId, name], db);
    await writeAudit({ actorType: "user", actorId: userId, action: "client.renamed", entityType: "client_relationship", entityId: relationshipId, before, after: { official_name: name } }, db);
    await enqueue("sync_directory", `sync_directory:${relationshipId}`, { payload: { relationshipId } }, db);
    await enqueue("sync_dropdown", `sync_dropdown:${relationshipId}`, { payload: { relationshipId } }, db);
  });
}

export async function addAlias(relationshipId: string, alias: string, userId: string) {
  await tx(async (db) => {
    const rel = await q1<{ entity_id: string }>("select entity_id from client_relationships where id = $1", [relationshipId], db);
    if (!rel) throw new Error("Client not found");
    await q("insert into client_aliases (entity_id, relationship_id, alias, source) values ($1,$2,$3,'manual') on conflict do nothing", [rel.entity_id, relationshipId, alias.trim()], db);
    await writeAudit({ actorType: "user", actorId: userId, action: "client.alias_added", entityType: "client_relationship", entityId: relationshipId, after: { alias } }, db);
    await enqueue("sync_directory", `sync_directory:${relationshipId}`, { payload: { relationshipId } }, db);
  });
}

/** Approve a pending new-client registration, either as a new client or as an existing one. */
export async function decideRegistration(
  registrationId: string,
  decision: { action: "create"; officialName: string; entity?: NewEntity; entityId?: string } | { action: "use_existing"; relationshipId: string } | { action: "reject"; reason: string },
  userId: string,
) {
  return tx(async (db) => {
    const reg = await q1<{ id: string; status: string; agency_prefix: string; environment: "production" | "test"; submitted_name: string; website_domain: string | null; city: string | null; state: string | null }>(
      `select cr.*, a.code_prefix as agency_prefix from client_registrations cr join agencies a on a.id = cr.agency_id where cr.id = $1 for update of cr`,
      [registrationId],
      db,
    );
    if (!reg) throw new Error("Registration not found");
    if (reg.status !== "pending") throw new Error(`Registration is already ${reg.status}`);

    let relationshipId: string | null = null;
    let status: "approved" | "merged" | "rejected";
    if (decision.action === "reject") {
      status = "rejected";
    } else if (decision.action === "use_existing") {
      const rel = await q1<{ id: string; entity_id: string }>("select r.id, r.entity_id from client_relationships r join agencies a on a.id = r.agency_id where r.id = $1 and a.code_prefix = $2 and r.environment = $3", [decision.relationshipId, reg.agency_prefix, reg.environment], db);
      if (!rel) throw new Error("That client does not belong to this agency/environment");
      await q("insert into client_aliases (entity_id, relationship_id, alias, source) values ($1,$2,$3,'new_client_submission') on conflict do nothing", [rel.entity_id, rel.id, reg.submitted_name], db);
      relationshipId = rel.id;
      status = "merged";
    } else {
      const rel = await createClient(
        {
          agencyPrefix: reg.agency_prefix,
          environment: reg.environment,
          officialName: decision.officialName,
          aliases: [reg.submitted_name],
          entityId: decision.entityId,
          entity: decision.entityId ? undefined : decision.entity ?? { name: decision.officialName, websiteDomain: reg.website_domain, city: reg.city, state: reg.state },
        },
        userId,
        db,
      );
      relationshipId = rel.id;
      status = "approved";
    }
    await q("update client_registrations set status = $2, resulting_relationship_id = $3, decided_by = $4, decided_at = now() where id = $1", [registrationId, status, relationshipId, userId], db);
    await q("update review_items set status = 'resolved', resolved_by = $2, resolved_at = now(), resolution = $3 where registration_id = $1 and status = 'open'", [registrationId, userId, JSON.stringify(decision)], db);
    await writeAudit({ actorType: "user", actorId: userId, action: `registration.${status}`, entityType: "client_registration", entityId: registrationId, after: { relationshipId, decision } }, db);
    if (relationshipId) {
      const tasks = await q<{ task_gid: string; project_gid: string }>("select task_gid, project_gid from registration_tasks where registration_id = $1", [registrationId], db);
      // Give the dropdown sync a head start; processTask waits if the option is not there yet.
      for (const t of tasks) await enqueue("process_task", `process_task:${t.task_gid}`, { taskGid: t.task_gid, projectGid: t.project_gid, delaySeconds: 30 }, db);
    }
    return { status, relationshipId };
  });
}

/** Finds (or creates) the dealer group by name and attaches this client's business to it. Empty name removes it. */
export async function setDealerGroup(relationshipId: string, groupName: string, userId: string, c?: PoolClient) {
  const run = async (db: PoolClient) => {
    const rel = await q1<{ entity_id: string }>("select entity_id from client_relationships where id = $1", [relationshipId], db);
    if (!rel) throw new Error("Client not found");
    const name = groupName.trim();
    let groupId: string | null = null;
    if (name) {
      const found = await q1<{ id: string }>("select id from business_entities where kind = 'dealer_group' and lower(name) = lower($1) limit 1", [name], db);
      groupId = found?.id ?? (await q1<{ id: string }>("insert into business_entities (kind, name) values ('dealer_group', $1) returning id", [name], db))!.id;
      if (groupId === rel.entity_id) throw new Error("A business cannot be its own dealer group");
    }
    await q("update business_entities set parent_entity_id = $2 where id = $1", [rel.entity_id, groupId], db);
    await writeAudit({ actorType: "user", actorId: userId, action: "client.dealer_group_set", entityType: "client_relationship", entityId: relationshipId, after: { dealerGroup: name || null } }, db);
    // Every agency relationship of this business shows the group in the directory.
    const rels = await q<{ id: string }>("select id from client_relationships where entity_id = $1", [rel.entity_id], db);
    for (const r of rels) await enqueue("sync_directory", `sync_directory:${r.id}`, { payload: { relationshipId: r.id } }, db);
  };
  return c ? run(c) : tx(run);
}
