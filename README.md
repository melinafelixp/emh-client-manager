# EMH Client Manager

Centralized client identity and Asana automation for Elevate Media House (EMH) and Dealer Media House (DMH).

- Permanent, agency-specific client codes (`DH-00001`, `DN-00001`, `DD-00001`, `DE-00001`, `DG-00001`, `EH-00001`), allocated transactionally and never reused.
- A registry of businesses, agency relationships and aliases, mirrored to the Asana **Master Client Directory** and the per-agency **Client Selection** dropdowns.
- Read-only historical discovery with explainable duplicate detection and a review workflow.
- Background processing of new intake tasks: fill client fields, link the directory record, rename to `DH-00001 - Horne Kia - January 2027`, and route anything uncertain to a person.

Asana stays the team-facing system. Existing projects, forms, rules and workflows are not replaced.

**Current stage: 1 (read-only).** `ASANA_WRITE_MODE=off` and the in-app write mode both default to read-only, automation starts paused, and production code sequences start locked.

## Documents

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): components, data model, data ownership, processing flow, latency and outage behaviour, security
- [docs/ASSUMPTIONS_AND_LIMITS.md](docs/ASSUMPTIONS_AND_LIMITS.md): Asana API findings (with sources), assumptions, known limitations
- [docs/ROLLOUT_AND_TESTS.md](docs/ROLLOUT_AND_TESTS.md): stage-by-stage checklist and the required test scenarios
- [docs/WHAT_I_NEED.md](docs/WHAT_I_NEED.md): credentials, configuration, decisions and manual Asana steps

## Quick start (local)

```bash
npm install
cp .env.example .env.local          # fill in values; keep ASANA_WRITE_MODE=off

# Stage 1 report only (needs just ASANA_ACCESS_TOKEN):
npm run discover                    # writes reports/config-report.md (git-ignored)

# Full app against a local or Supabase Postgres:
psql "$DATABASE_URL" -f supabase/migrations/0001_init.sql
npm run dev                         # http://localhost:3000
npm run worker                      # background worker in another terminal
```

For local development without Supabase Auth, set `DEV_AUTH_BYPASS=true` (refused when `NODE_ENV=production`).

## Supabase setup

1. Create a new Supabase project (separate from other production apps).
2. SQL editor: run `supabase/migrations/0001_init.sql`.
3. Auth > Providers > Email: disable sign-ups. Create your user under Auth > Users.
4. Make yourself owner:
   ```sql
   insert into app_users (id, email, role) values ('<auth user id>', 'you@example.com', 'owner');
   ```
5. Use the connection string (with `?sslmode=require`) as `DATABASE_URL`.

## Deploy

- **Vercel**: import the repository, set the environment variables from `.env.example`. `vercel.json` schedules `/api/cron/worker` every minute (Vercel sends `Authorization: Bearer $CRON_SECRET`). Every-minute crons need a Pro plan.
- **Alternatives**: call `/api/cron/worker` with the bearer secret from Supabase `pg_cron` + `pg_net` or any scheduler, or run `npm run worker` as a long-lived process.
- Monitor `/api/health`.

## Tests

```bash
npm test                                                   # unit tests
TEST_DATABASE_URL=postgresql://...disposable-db npm run test:db   # drops and recreates the schema
npm run typecheck
```

## Safety switches

| Switch | Where | Default |
|---|---|---|
| `ASANA_WRITE_MODE` (`off` / `test_only` / `production`) | deployment env | `off` |
| Asana write mode | Settings (owner) | `off` |
| Global automation pause | banner on every page / Settings | paused |
| Per-project automation | Project page (owner; requires validation + approval) | off |
| Production code sequences | Settings (owner; typed confirmation) | locked |
| New client auto-approval | not exposed yet | off |

The effective write mode is the stricter of the deployment and in-app settings.

## Never commit

Tokens, `.env*` files, `reports/`, exports, CSV/XLSX files, or any dealership or campaign data. `.gitignore` covers these.
