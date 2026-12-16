-- Which custom fields are attached to each Asana project (from "Load fields from Asana").
-- Applied automatically by src/lib/db/ensureSchema.ts; kept here for the record.
alter table asana_projects add column if not exists field_gids text[];
