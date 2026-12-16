# Architecture

## Principles

1. **Asana stays the team-facing system.** Sales and execution teams keep their projects, forms, rules and subtasks. Only the client-identification fields are standardized.
2. **This application's database is the authoritative registry** for permanent identity: businesses, agency relationships, client codes, aliases, and automation state.
3. **Nothing is merged, created or renamed on a guess.** Ambiguous matches go to a person. New permanent codes need an administrator's approval.
4. **Writes to Asana are fenced three times:** a deployment ceiling (`ASANA_WRITE_MODE`), an in-app write mode (owner only), and a per-project allowlist (validated + approved + enabled). The Asana client refuses any write that does not name an allowed project.
5. **Every Asana side effect is idempotent and queued.** The worker computes the desired state, compares it with what is in Asana, and writes only the differences.

## Components

```
                 ┌──────────────────────────── Asana ─────────────────────────────┐
                 │  Intake projects + forms    Master Client Directory   Dropdowns │
                 └──────▲───────────┬───────────────▲──────────────────────▲──────┘
          PUT task (diff only)      │ webhooks       │ create/update task   │ create/rename/disable option
                        │           │ (at-most-once) │                      │
┌───────────────────────┴───┐  ┌────▼──────────────┐ │                      │
│ Worker (cron or process)  │◄─┤ /api/asana/webhook│ │                      │
│  process_task             │  │  verify HMAC,     │ │                      │
│  sync_directory ──────────┼──┼──dedupe, enqueue  │─┘                      │
│  sync_dropdown ───────────┼──┼───────────────────┼────────────────────────┘
│  poll_projects (fallback) │  └───────────────────┘
│  reconcile (report only)  │
│  discovery_scan (GET only)│
└────────────┬──────────────┘
             │ SQL (transactions, row locks, unique indexes)
┌────────────▼──────────────┐        ┌───────────────────────────────┐
│ Supabase Postgres         │◄───────┤ Next.js admin app (server)    │
│  registry + queue + audit │        │  Supabase Auth, role checks,  │
│  RLS: deny all to clients │        │  server actions               │
└───────────────────────────┘        └───────────────────────────────┘
```

- **Next.js (App Router, TypeScript)**: admin pages are server components; every mutation is a server action that checks the signed-in user's role first. The Asana token and database URL exist only on the server.
- **Supabase Postgres**: accessed from the server with `pg` (real transactions). Row Level Security is enabled on every table with no policies, so the browser's anon key cannot read anything.
- **Supabase Auth**: email/password sign-in; the `app_users` table maps auth users to roles.
- **Worker**: the same code runs either from `/api/cron/worker` every minute (Vercel Cron, Supabase `pg_cron` + `pg_net`, or any HTTP scheduler) or as a long-running process (`npm run worker`). Jobs are claimed with `FOR UPDATE SKIP LOCKED`, so several workers can run safely.

## Code layout

| Path | Purpose |
|---|---|
| `supabase/migrations/0001_init.sql` | Schema, constraints, triggers, `register_client_relationship()`, `claim_jobs()` |
| `src/lib/asana/client.ts` | Asana REST client: write guard, retries, Retry-After, pagination, concurrency caps |
| `src/lib/asana/discovery.ts` | Stage 1 read-only configuration report |
| `src/lib/asana/history.ts` | Resumable, read-only historical scan |
| `src/lib/dedupe/*` | Name cleaning, extraction, explainable scoring, clustering |
| `src/lib/automation/processTask.ts` | The campaign-task processor (existing and new clients) |
| `src/lib/automation/eligibility.ts` | Which tasks count as campaign submissions |
| `src/lib/automation/dropdownSync.ts`, `reconcile.ts` | Dropdown planning and drift detection |
| `src/lib/automation/runner.ts` | Job dispatch, directory/dropdown sync, polling, reconciliation |
| `src/lib/services/*` | Registry operations (create, rename, status, registrations, discovery) |
| `src/app/(admin)/*` | Admin pages |
| `src/app/api/*` | Webhook receiver, cron worker, health check |

## Data model

| Concept | Table | Notes |
|---|---|---|
| Physical business | `business_entities` | Dealership, dealer group, manufacturer, association, Tier 1/2, non-automotive. `parent_entity_id` links a location to its dealer group. Locations are never merged because they share a group. |
| Agency relationship | `client_relationships` | One per business per agency per environment (`unique(entity_id, agency_id, environment)`). Holds the permanent code. Same store with DMH and Epsilon = one entity, two codes. |
| Aliases | `client_aliases` | Unique per business on the normalized alias. Former names are added automatically on rename. |
| Code sequences | `code_sequences` | One per agency per environment. Test sequences use `T` prefixes (`TDH-00001`). Production sequences start **locked**. A trigger stops sequences moving backwards. |
| Directory mapping | `asana_directory_records` | Relationship → directory task GID, plus the last values pushed (for conflict detection). |
| Project configuration | `asana_projects`, `asana_field_mappings` | Per project: agency, environment, product label, naming, eligibility rules, field GIDs by role, enum option maps. A check constraint prevents enabling automation on an unvalidated or unapproved project. |
| Dropdowns | `selection_fields`, `dropdown_options` | Field GID per agency/environment, the New Client option GID, and one enum option GID per relationship. |
| Campaign jobs | `campaign_jobs` | Task GID → client, for historical (discovery) and new (automation) jobs. |
| Discovery | `discovery_scans`, `discovery_tasks`, `candidate_groups`, `candidate_group_members` | Scan cursor for resume, extracted identity + evidence per task, proposed groups with reasons. |
| Registrations | `client_registrations`, `registration_tasks` | A partial unique index collapses simultaneous submissions of the same new client into one pending registration. |
| Review queue | `review_items` | One open item per `dedupe_key`. |
| Queue | `processing_jobs` | One live job per key; retries with backoff; stale locks are reclaimed. |
| Webhooks | `webhook_subscriptions`, `webhook_events` | Secret per subscription; `event_key` unique for de-duplication. |
| Idempotency | `task_processing_state` | Last input/applied hashes per task. |
| Historical migration | `migration_batches`, `task_snapshots` | Original names and field values captured before any approved historical rename. |
| Audit | `audit_log` | Append-only (trigger blocks update/delete). Before/after values for every change. |

### How uniqueness is enforced

- **Codes**: `register_client_relationship()` locks the agency's sequence row (`SELECT ... FOR UPDATE`), checks whether the business already has a relationship with that agency, then increments. Concurrent calls are serialized; a test runs 50 at once and gets 50 unique, gap-free codes.
- **Permanence**: triggers reject changes to `client_code`, `code_number`, `agency_id`, `environment` and reject deletes. Inactive clients keep their codes.
- **Dropdown options**: `dropdown_options.enum_option_gid` and `(selection_field_id, relationship_id)` are unique. Before creating an option, the sync adopts an existing option with the exact label (crash recovery) and refuses if a different label already uses the code.

## Ownership of client metadata

| Data | Owner | How it reaches Asana |
|---|---|---|
| Client code, agency, environment | Registry (immutable) | Pushed to directory task and dropdown label |
| Official name | Registry (edited in the app) | Pushed to directory task name, dropdown label, and future campaign task names |
| Status (pending / active / inactive) | Registry | Directory Client Status field (your native Asana rules then move the task between sections); dropdown option disabled when inactive, re-enabled when active |
| Aliases | Registry | Directory "Client Aliases" text |
| Website, address, city, state, OEM, industry, tier, dealer group, sales rep | Registry (edited in the app) | Pushed to directory fields that are mapped |
| Campaign-specific answers | Asana | Never touched |

Edits made directly in the Asana directory are **not overwritten**. Each sync compares Asana with the values last pushed; if a person changed a value in Asana, the sync stops for that client and opens a "sync conflict" review item showing both values. Reconciliation (every 15 minutes by default) reports every other difference (missing tasks, unknown tasks, missing or unmapped dropdown options, label or enabled-state drift) the same way.

## Processing an intake task

1. A webhook event (or the polling sweep) enqueues `process_task:<task gid>` with a 20-second delay so a burst of form writes collapses into one job.
2. The worker loads the task and its projects. Only projects with automation enabled count. A task in two projects for different agencies is flagged, not processed.
3. Eligibility: top-level task, created after automation was enabled, in an allowed section (optional), not matching an excluded name pattern, has the selection field, older than the settle period, and has every required value. Missing values wait and retry; after the grace period they become a "missing information" review item.
4. **Existing client**: the selected enum option GID is looked up in `dropdown_options` (labels are never parsed). The client must be active and belong to the project's agency and environment.
5. **New Client / Not Listed**: the submitted name, website, city and state are matched against the registry. Only an exact name or alias match corroborated by website or city, with no conflicts and no close runner-up, is linked automatically. Possible matches set Client Verification to Potential Duplicate and open a review item. Otherwise a pending registration is created (or joined) and Client Verification is set to Pending Verification. When an admin approves it, a code is reserved, the directory task and dropdown option are created by the queue, and every waiting task is re-processed: its selection is switched to the new option, fields are filled and it is renamed.
6. The desired state is computed (name from the template using the **Campaign Month** field, Client Code, Official Client Name, Agency, Client Verification = Verified, Client Record reference) and diffed against the task. Only differences are written, in one `PUT /tasks/{gid}`.
7. Because the processor writes nothing when nothing differs, the webhook triggered by its own update ends as `no_change`. There is no loop.

## Expected latency and outage behaviour

| Path | Typical time from form submit to renamed task |
|---|---|
| Webhook | Asana delivery (usually under a minute; Asana says most events arrive within 10 minutes) + 20 s debounce + settle time (default 60 s) + next worker run (≤ 1 min) ≈ **2 to 3 minutes** |
| Polling only | Next poll (every worker run) ≈ **1 to 3 minutes**, bounded by Asana's `modified_since` freshness |

During an Asana outage or rate limiting:
- Requests that get 429 wait for `Retry-After`; 5xx and network errors back off exponentially inside the request.
- A job that still fails is re-queued with backoff of 1, 2, 4, 8, 16, 32, 60, 60 minutes (about 3 hours in total), then moved to failed. Failures open a review item, appear in Automation Activity with a Retry button, and post to `NOTIFY_WEBHOOK_URL` if set.
- No event is lost while the database is up: the queue is persistent, and the polling sweep uses an overlapping `modified_since` window, so tasks changed during the outage are picked up when Asana returns.
- If our webhook endpoint is unreachable for 24 hours Asana deletes the webhook. Polling keeps working; the Overview shows the stale heartbeat and the webhook can be registered again from the project page.
- `/api/health` returns 503 when the queue backs up or polling stops, for an uptime monitor.

## Security

- Asana token, database URL and cron secret are server-side environment variables only. Nothing is prefixed `NEXT_PUBLIC_` except the Supabase URL and anon key, which grant nothing because RLS denies all table access.
- Every page requires sign-in (proxy + layout); every server action checks a role: viewer < reviewer < admin < owner.
- The webhook endpoint verifies `X-Hook-Signature` (HMAC-SHA256 of the raw body) with a per-subscription secret and accepts a handshake only while no secret is stored. The cron endpoint requires `Authorization: Bearer $CRON_SECRET`.
- Discovery never stores task descriptions, never requests attachments, and keeps only identity values with their source.
- No client data is sent to any third-party AI service. Matching runs entirely in this application.
- Each agency has its own selection field, so one agency's client list never appears on another agency's form. The Master Client Directory is never attached to an intake form.
- `reports/`, `exports/`, `.env*`, CSV and XLSX files are git-ignored.
