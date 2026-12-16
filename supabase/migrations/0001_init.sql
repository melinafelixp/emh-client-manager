-- EMH Client Manager: initial schema
-- Authoritative registry for permanent client identity and automation state.
-- Asana stays the team-facing system; this database owns code allocation.

create extension if not exists pg_trgm;

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------
create type app_role as enum ('owner', 'admin', 'reviewer', 'viewer');
create type env_kind as enum ('production', 'test');
create type entity_kind as enum (
  'dealership', 'dealer_group', 'manufacturer', 'dealer_association',
  'tier_organization', 'agency_partner', 'business', 'other');
create type relationship_status as enum ('pending_verification', 'active', 'inactive');
create type project_role as enum ('campaign_intake', 'client_directory', 'test_intake');
create type field_role as enum (
  'client_selection', 'client_code', 'official_client_name', 'agency',
  'campaign_month', 'client_verification', 'client_record',
  'new_client_name', 'new_client_website', 'new_client_city', 'new_client_state',
  'product', 'directory_client_code', 'directory_agency', 'directory_status',
  'directory_industry', 'directory_tier', 'directory_website', 'directory_street',
  'directory_city', 'directory_state', 'directory_dealer_group', 'directory_oem',
  'directory_sales_rep', 'directory_aliases', 'directory_date_added');
create type job_status as enum ('queued', 'running', 'succeeded', 'skipped', 'waiting', 'failed', 'dead');
create type review_kind as enum (
  'duplicate_candidate', 'new_client_registration', 'sync_conflict',
  'missing_information', 'automation_failure', 'capacity_warning');
create type review_status as enum ('open', 'approved', 'rejected', 'resolved');
create type scan_status as enum ('queued', 'running', 'paused', 'completed', 'failed', 'cancelled');
create type candidate_status as enum ('proposed', 'approved', 'rejected', 'merged', 'registered');
create type registration_status as enum ('pending', 'approved', 'rejected', 'merged');

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
create or replace function set_updated_at() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;

-- Normalization used for uniqueness and alias lookups. Mirrors src/lib/dedupe/normalize.ts
-- (basic form only: lowercase, & -> and, strip punctuation, collapse whitespace).
create or replace function normalize_name(input text) returns text
language sql immutable parallel safe as $$
  select btrim(regexp_replace(
           regexp_replace(replace(lower(coalesce(input, '')), '&', ' and '), '[^a-z0-9 ]+', ' ', 'g'),
           '\s+', ' ', 'g'))
$$;

-- ---------------------------------------------------------------------------
-- Users and settings
-- ---------------------------------------------------------------------------
create table app_users (
  id uuid primary key,                       -- = auth.users.id in Supabase
  email text not null unique,
  display_name text,
  role app_role not null default 'viewer',
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger app_users_updated before update on app_users for each row execute function set_updated_at();

create table app_settings (
  key text primary key,
  value jsonb not null,
  updated_by uuid references app_users(id),
  updated_at timestamptz not null default now()
);

insert into app_settings (key, value) values
  ('automation_paused', 'true'::jsonb),           -- starts paused; must be switched on deliberately
  ('asana_write_mode', '"off"'::jsonb),           -- off | test_only | production (also capped by env var)
  ('new_client_auto_approval', 'false'::jsonb),
  ('naming', '{"task_template": "{code} - {name} - {month}", "suffix_enabled": false, "suffix_separator": " - ", "month_format": "MMMM yyyy", "dropdown_template": "{code} - {name}"}'::jsonb),
  ('reconciliation', '{"interval_minutes": 15, "full_directory_sync_hours": 24}'::jsonb),
  ('dropdown_capacity', '{"limit": 500, "warn_at": 425, "block_at": 490}'::jsonb),
  ('notifications', '{"email_recipients": [], "notify_on": ["automation_failure", "capacity_warning", "sync_conflict"]}'::jsonb);

-- ---------------------------------------------------------------------------
-- Agencies and code sequences
-- ---------------------------------------------------------------------------
create table agencies (
  id uuid primary key default gen_random_uuid(),
  code_prefix text not null unique check (code_prefix ~ '^[A-Z]{2}$'),
  name text not null unique,
  is_automotive boolean not null default true,
  asana_agency_option_gid text,              -- option GID in the shared "Agency" field
  created_at timestamptz not null default now()
);

insert into agencies (code_prefix, name, is_automotive) values
  ('DH', 'Dealer Media House', true),
  ('DN', 'Noble Media', true),
  ('DD', 'DDUS', true),
  ('DE', 'Epsilon', true),
  ('DG', 'DMG', true),
  ('EH', 'Elevate Media House', false);

-- One independent sequence per agency per environment. Test sequences use a
-- different display prefix so they can never collide with production codes.
create table code_sequences (
  id uuid primary key default gen_random_uuid(),
  agency_id uuid not null references agencies(id),
  environment env_kind not null,
  display_prefix text not null unique,
  pad_width int not null default 3 check (pad_width between 3 and 8),
  next_value bigint not null default 1 check (next_value >= 1),
  production_unlocked boolean not null default false, -- production codes are blocked until approved
  updated_at timestamptz not null default now(),
  unique (agency_id, environment)
);

insert into code_sequences (agency_id, environment, display_prefix)
select id, 'production'::env_kind, code_prefix from agencies
union all
select id, 'test'::env_kind, 'T' || code_prefix from agencies;

-- Never allow a sequence to move backwards (codes are never reused).
create or replace function guard_sequence() returns trigger language plpgsql as $$
begin
  if new.next_value < old.next_value then
    raise exception 'code sequence % cannot move backwards (% -> %)', old.display_prefix, old.next_value, new.next_value;
  end if;
  if new.display_prefix <> old.display_prefix and old.next_value > 1 then
    raise exception 'display prefix cannot change after codes were issued';
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger code_sequences_guard before update on code_sequences for each row execute function guard_sequence();

-- ---------------------------------------------------------------------------
-- Identity: physical businesses and agency-specific relationships
-- ---------------------------------------------------------------------------
create table business_entities (
  id uuid primary key default gen_random_uuid(),
  kind entity_kind not null default 'dealership',
  name text not null,
  normalized_name text generated always as (normalize_name(name)) stored,
  website_domain text,
  street text,
  city text,
  state text,
  postal_code text,
  oem text,
  industry text,
  automotive_tier text,
  parent_entity_id uuid references business_entities(id),  -- e.g. dealer group owning a location
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (parent_entity_id is null or parent_entity_id <> id)
);
create index business_entities_trgm on business_entities using gin (normalized_name gin_trgm_ops);
create index business_entities_domain on business_entities (website_domain);
create trigger business_entities_updated before update on business_entities for each row execute function set_updated_at();

create table client_relationships (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references business_entities(id),
  agency_id uuid not null references agencies(id),
  environment env_kind not null default 'production',
  code_number bigint not null,
  client_code text not null unique,
  official_name text not null,
  status relationship_status not null default 'pending_verification',
  sales_rep_asana_gid text,
  date_added date not null default current_date,
  created_by uuid references app_users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (agency_id, environment, code_number),
  unique (entity_id, agency_id, environment)     -- one relationship per business per agency
);
create index client_relationships_name_trgm on client_relationships using gin (normalize_name(official_name) gin_trgm_ops);
create trigger client_relationships_updated before update on client_relationships for each row execute function set_updated_at();

-- Codes are permanent: block edits to identity columns and block deletes.
create or replace function guard_relationship() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'client relationships cannot be deleted; set status to inactive instead';
  end if;
  if new.client_code <> old.client_code or new.code_number <> old.code_number
     or new.agency_id <> old.agency_id or new.environment <> old.environment then
    raise exception 'client code, agency and environment are permanent (relationship %)', old.client_code;
  end if;
  return new;
end $$;
create trigger client_relationships_guard before update or delete on client_relationships
  for each row execute function guard_relationship();

create table client_name_history (
  id bigint generated always as identity primary key,
  relationship_id uuid not null references client_relationships(id),
  old_name text not null,
  new_name text not null,
  changed_by uuid references app_users(id),
  changed_at timestamptz not null default now()
);

create or replace function record_name_change() returns trigger language plpgsql as $$
begin
  if new.official_name <> old.official_name then
    insert into client_name_history (relationship_id, old_name, new_name) values (old.id, old.official_name, new.official_name);
    insert into client_aliases (entity_id, relationship_id, alias, source)
      values (old.entity_id, old.id, old.official_name, 'former_name')
      on conflict do nothing;
  end if;
  return new;
end $$;

create table client_aliases (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references business_entities(id),
  relationship_id uuid references client_relationships(id),
  alias text not null,
  normalized_alias text generated always as (normalize_name(alias)) stored,
  source text not null default 'manual',   -- manual | discovery | asana_directory | new_client_submission | former_name
  created_at timestamptz not null default now(),
  unique (entity_id, normalized_alias)
);
create index client_aliases_norm on client_aliases (normalized_alias);
create index client_aliases_trgm on client_aliases using gin (normalized_alias gin_trgm_ops);

create trigger client_relationships_name_history after update of official_name on client_relationships
  for each row execute function record_name_change();

-- ---------------------------------------------------------------------------
-- Transactional code allocation
-- ---------------------------------------------------------------------------
-- Allocates the next code for an agency/environment and creates the relationship
-- in one transaction. The UPDATE ... RETURNING takes a row lock on the sequence,
-- so concurrent callers are serialized and can never receive the same number.
-- If the business already has a relationship with this agency, that one is
-- returned and no code is consumed.
create or replace function register_client_relationship(
  p_entity_id uuid,
  p_agency_prefix text,
  p_environment env_kind,
  p_official_name text,
  p_status relationship_status default 'active',
  p_created_by uuid default null
) returns client_relationships
language plpgsql as $$
declare
  v_agency agencies;
  v_seq code_sequences;
  v_existing client_relationships;
  v_number bigint;
  v_rel client_relationships;
begin
  select * into v_agency from agencies where code_prefix = p_agency_prefix;
  if not found then raise exception 'unknown agency prefix %', p_agency_prefix; end if;

  -- Lock the sequence row first so that two simultaneous registrations of the
  -- same business are serialized before the existence check.
  select * into v_seq from code_sequences
   where agency_id = v_agency.id and environment = p_environment
   for update;
  if not found then raise exception 'no code sequence for % / %', p_agency_prefix, p_environment; end if;

  if p_environment = 'production' and not v_seq.production_unlocked then
    raise exception 'production code sequence % is locked until the naming convention is approved', v_seq.display_prefix;
  end if;

  select * into v_existing from client_relationships
   where entity_id = p_entity_id and agency_id = v_agency.id and environment = p_environment;
  if found then return v_existing; end if;

  update code_sequences set next_value = next_value + 1
   where id = v_seq.id
   returning next_value - 1 into v_number;

  insert into client_relationships (entity_id, agency_id, environment, code_number, client_code, official_name, status, created_by)
  values (p_entity_id, v_agency.id, p_environment, v_number,
          v_seq.display_prefix || '-' || lpad(v_number::text, greatest(v_seq.pad_width, length(v_number::text)), '0'),
          p_official_name, p_status, p_created_by)
  returning * into v_rel;

  return v_rel;
end $$;

-- ---------------------------------------------------------------------------
-- Asana configuration and mappings
-- ---------------------------------------------------------------------------
create table asana_projects (
  id uuid primary key default gen_random_uuid(),
  project_gid text not null unique,
  workspace_gid text not null,
  name text not null,                          -- cached from Asana, never used as a key
  archived boolean not null default false,
  role project_role not null default 'campaign_intake',
  environment env_kind not null default 'production',
  agency_id uuid references agencies(id),
  product_label text,
  automation_enabled boolean not null default false,
  discovery_enabled boolean not null default false,
  naming_template text,                        -- null = use global setting
  suffix_enabled boolean not null default false,
  suffix_field_role field_role,
  -- Which tasks count as campaign submissions. See src/lib/automation/eligibility.ts
  eligibility jsonb not null default '{"top_level_only": true, "require_fields": ["client_selection", "campaign_month"], "created_after": null, "section_gids": [], "exclude_name_patterns": [], "settle_seconds": 60}'::jsonb,
  config_validated_at timestamptz,
  approved_by uuid references app_users(id),
  approved_at timestamptz,
  last_discovered_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- automation can only be on for a validated + approved project
  check (not automation_enabled or (approved_at is not null and config_validated_at is not null and agency_id is not null))
);
create trigger asana_projects_updated before update on asana_projects for each row execute function set_updated_at();

create table asana_custom_fields (
  field_gid text primary key,
  name text not null,
  resource_subtype text not null,
  is_global boolean,
  enum_options jsonb not null default '[]'::jsonb,
  raw jsonb,
  last_seen_at timestamptz not null default now()
);

create table asana_field_mappings (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references asana_projects(id) on delete cascade,
  role field_role not null,
  field_gid text not null,
  field_name text,
  resource_subtype text,
  -- for enum mappings such as Client Verification or Agency: option role -> option gid
  option_map jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (project_id, role)
);

-- The shared per-agency "Client Selection - X" dropdowns
create table selection_fields (
  id uuid primary key default gen_random_uuid(),
  agency_id uuid not null references agencies(id),
  environment env_kind not null,
  field_gid text not null unique,
  field_name text not null,
  new_client_option_gid text,                  -- "New Client / Not Listed"; never disabled
  capacity_limit int not null default 500,
  created_at timestamptz not null default now(),
  unique (agency_id, environment, field_gid)
);

create table dropdown_options (
  id uuid primary key default gen_random_uuid(),
  selection_field_id uuid not null references selection_fields(id),
  relationship_id uuid not null references client_relationships(id),
  enum_option_gid text not null unique,
  label text not null,
  enabled boolean not null default true,
  last_synced_at timestamptz,
  created_at timestamptz not null default now(),
  unique (selection_field_id, relationship_id)
);

create table asana_directory_records (
  relationship_id uuid primary key references client_relationships(id),
  directory_project_gid text not null,
  task_gid text not null unique,
  last_pushed_hash text,                       -- hash of values we last wrote
  last_remote_snapshot jsonb,                  -- what Asana had at last reconciliation
  last_synced_at timestamptz
);

-- ---------------------------------------------------------------------------
-- Campaign jobs (historical + future) linked to permanent clients
-- ---------------------------------------------------------------------------
create table campaign_jobs (
  task_gid text primary key,                   -- Asana task GID is the unique job id
  relationship_id uuid references client_relationships(id),
  project_gids text[] not null default '{}',
  original_name text,
  current_name text,
  campaign_month date,
  source text not null,                        -- discovery | automation | manual
  link_confidence numeric(5,2),
  linked_by uuid references app_users(id),
  linked_at timestamptz,
  asana_created_at timestamptz,
  created_at timestamptz not null default now()
);
create index campaign_jobs_rel on campaign_jobs (relationship_id);

-- Idempotency / loop protection: what the automation last wrote to each task
create table task_processing_state (
  task_gid text primary key,
  relationship_id uuid references client_relationships(id),
  input_hash text,                             -- hash of the intake values we acted on
  applied_hash text,                           -- hash of the values we wrote
  applied_name text,
  applied_values jsonb,
  last_outcome text,
  last_processed_at timestamptz,
  modified_at_after_write timestamptz          -- Asana modified_at right after our write
);

-- Snapshots before any historical rename (separate, explicitly approved migration)
create table migration_batches (
  id uuid primary key default gen_random_uuid(),
  description text not null,
  status text not null default 'draft',        -- draft | approved | running | completed | cancelled
  approved_by uuid references app_users(id),
  approved_at timestamptz,
  created_at timestamptz not null default now()
);
create table task_snapshots (
  id bigint generated always as identity primary key,
  batch_id uuid references migration_batches(id),
  task_gid text not null,
  original_name text not null,
  original_fields jsonb not null,
  captured_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- New-client registrations (one per business per agency while pending)
-- ---------------------------------------------------------------------------
create table client_registrations (
  id uuid primary key default gen_random_uuid(),
  agency_id uuid not null references agencies(id),
  environment env_kind not null,
  submitted_name text not null,
  normalized_name text generated always as (normalize_name(submitted_name)) stored,
  website_domain text,
  city text,
  state text,
  status registration_status not null default 'pending',
  match_suggestions jsonb not null default '[]'::jsonb,
  resulting_relationship_id uuid references client_relationships(id),
  decided_by uuid references app_users(id),
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
-- Simultaneous submissions of the same new client collapse into one pending registration
create unique index client_registrations_one_pending
  on client_registrations (agency_id, environment, normalized_name, coalesce(website_domain, ''))
  where status = 'pending';

create table registration_tasks (
  registration_id uuid not null references client_registrations(id),
  task_gid text not null unique,
  project_gid text not null,
  added_at timestamptz not null default now(),
  primary key (registration_id, task_gid)
);

-- ---------------------------------------------------------------------------
-- Historical discovery (read-only scans)
-- ---------------------------------------------------------------------------
create table discovery_scans (
  id uuid primary key default gen_random_uuid(),
  status scan_status not null default 'queued',
  project_gids text[] not null,
  date_from date,
  date_to date,
  include_completed boolean not null default true,
  cursor jsonb not null default '{}'::jsonb,   -- per project: {offset, done}
  stats jsonb not null default '{}'::jsonb,
  error text,
  created_by uuid references app_users(id),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);

create table discovery_tasks (
  id uuid primary key default gen_random_uuid(),
  scan_id uuid not null references discovery_scans(id) on delete cascade,
  task_gid text not null,
  project_gids text[] not null,               -- multi-homed tasks are stored once
  task_name text not null,
  asana_created_at timestamptz,
  completed boolean,
  extracted jsonb not null,                    -- candidate name, website, city, state, agency, month
  evidence jsonb not null,                     -- which source produced each value
  unique (scan_id, task_gid)
);

create table candidate_groups (
  id uuid primary key default gen_random_uuid(),
  scan_id uuid not null references discovery_scans(id) on delete cascade,
  proposed_name text not null,
  proposed_agency_id uuid references agencies(id),
  proposed_entity_kind entity_kind not null default 'dealership',
  matched_relationship_id uuid references client_relationships(id),
  website_domain text,
  city text,
  state text,
  aliases text[] not null default '{}',
  confidence numeric(5,2) not null default 0,
  reasons jsonb not null default '[]'::jsonb,
  status candidate_status not null default 'proposed',
  merged_into uuid references candidate_groups(id),
  reviewed_by uuid references app_users(id),
  reviewed_at timestamptz,
  created_at timestamptz not null default now()
);

create table candidate_group_members (
  group_id uuid not null references candidate_groups(id) on delete cascade,
  discovery_task_id uuid not null references discovery_tasks(id) on delete cascade,
  match_score numeric(5,2),
  match_reasons jsonb not null default '[]'::jsonb,
  primary key (group_id, discovery_task_id)
);
create unique index candidate_member_once on candidate_group_members (discovery_task_id);

-- ---------------------------------------------------------------------------
-- Review queue
-- ---------------------------------------------------------------------------
create table review_items (
  id uuid primary key default gen_random_uuid(),
  kind review_kind not null,
  status review_status not null default 'open',
  title text not null,
  dedupe_key text not null,
  payload jsonb not null default '{}'::jsonb,
  relationship_id uuid references client_relationships(id),
  registration_id uuid references client_registrations(id),
  task_gid text,
  resolution jsonb,
  resolved_by uuid references app_users(id),
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index review_items_open_once on review_items (dedupe_key) where status = 'open';

-- ---------------------------------------------------------------------------
-- Webhooks, queue, sync
-- ---------------------------------------------------------------------------
create table webhook_subscriptions (
  id uuid primary key default gen_random_uuid(),
  resource_gid text not null unique,
  webhook_gid text unique,
  secret text,                                 -- X-Hook-Secret; service-role access only
  active boolean not null default false,
  last_heartbeat_at timestamptz,
  last_event_at timestamptz,
  created_at timestamptz not null default now()
);

create table webhook_events (
  id bigint generated always as identity primary key,
  subscription_id uuid references webhook_subscriptions(id),
  event_key text not null unique,              -- dedupe: hash of resource+action+created_at+change
  payload jsonb not null,
  received_at timestamptz not null default now()
);

create table processing_jobs (
  id bigint generated always as identity primary key,
  kind text not null,                          -- process_task | sync_dropdown | sync_directory | reconcile | discovery_scan
  dedupe_key text not null,
  task_gid text,
  project_gid text,
  payload jsonb not null default '{}'::jsonb,
  status job_status not null default 'queued',
  attempts int not null default 0,
  max_attempts int not null default 8,
  run_after timestamptz not null default now(),
  locked_by text,
  locked_at timestamptz,
  last_error text,
  result jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- At most one live job per key (e.g. one pending process_task per task)
create unique index processing_jobs_live_once on processing_jobs (dedupe_key) where status in ('queued', 'running', 'waiting');
create index processing_jobs_ready on processing_jobs (run_after) where status in ('queued', 'waiting');
create trigger processing_jobs_updated before update on processing_jobs for each row execute function set_updated_at();

-- Claim jobs safely across concurrent workers. Stale "running" jobs (worker died)
-- become claimable again after p_stale_seconds.
create or replace function claim_jobs(p_worker text, p_limit int, p_stale_seconds int default 300)
returns setof processing_jobs language plpgsql as $$
begin
  return query
  update processing_jobs j set status = 'running', locked_by = p_worker, locked_at = now(), attempts = j.attempts + 1
   where j.id in (
     select id from processing_jobs
      where (status in ('queued', 'waiting') and run_after <= now())
         or (status = 'running' and locked_at < now() - make_interval(secs => p_stale_seconds))
      order by run_after
      limit p_limit
      for update skip locked)
  returning j.*;
end $$;

create table sync_runs (
  id bigint generated always as identity primary key,
  kind text not null,                          -- reconcile_directory | reconcile_dropdowns | poll_projects
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  ok boolean,
  summary jsonb not null default '{}'::jsonb,
  -- poll cursor so the polling fallback only looks at recently modified tasks
  cursor jsonb
);

-- ---------------------------------------------------------------------------
-- Audit log (append-only)
-- ---------------------------------------------------------------------------
create table audit_log (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),
  actor_type text not null check (actor_type in ('user', 'automation', 'system')),
  actor_id text,
  action text not null,
  entity_type text,
  entity_id text,
  asana_task_gid text,
  asana_project_gid text,
  before jsonb,
  after jsonb,
  outcome text not null default 'ok',          -- ok | skipped | error
  error text,
  job_id bigint
);
create index audit_log_time on audit_log (occurred_at desc);
create index audit_log_task on audit_log (asana_task_gid);

create or replace function audit_append_only() returns trigger language plpgsql as $$
begin raise exception 'audit_log is append-only'; end $$;
create trigger audit_log_no_update before update or delete on audit_log for each row execute function audit_append_only();

-- ---------------------------------------------------------------------------
-- Row level security: deny by default. The Next.js server and worker use the
-- service role after checking the signed-in user's app role, so no table is
-- readable directly from a browser with the anon key.
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table %I enable row level security', t);
  end loop;
end $$;
