# What I need from you

## To run Stage 1 (read-only discovery)

1. **An Asana token.** Best: a personal access token from a dedicated integration user (for example `automation@...`) who is a member of every project the system should see, including the Master Client Directory and the TEST project, and who can edit the selection fields. A PAT carries that user's full permissions; the app itself refuses every write while `ASANA_WRITE_MODE=off`.
   - Stronger option for Stages 1 and 3: an OAuth app token limited to `workspaces:read projects:read tasks:read custom_fields:read users:read`.
2. **Where discovery runs** (pick one):
   - **On your computer**: install Node 20+, clone the repo, put `ASANA_ACCESS_TOKEN=...` in `.env.local`, run `npm install` then `npm run discover`. It writes `reports/config-report.md` (git-ignored). Send me the report, or its warnings and field tables.
   - **In this Claude environment**: allow the host `app.asana.com` in the environment's network settings and add `ASANA_ACCESS_TOKEN` as an environment secret. I can then run the report myself.
3. **A GitHub repository.** My GitHub access cannot create repositories in your account. Create an empty private repo named `emh-client-manager` (no README) and tell me; I will push the code there.

## To deploy (Stage 2 onward)

| Item | Where | Notes |
|---|---|---|
| Supabase project (new, dedicated) | supabase.com | Run `supabase/migrations/0001_init.sql` in the SQL editor. Disable public sign-ups (Auth > Providers > Email). Create your user, then add it to `app_users` with role `owner` (SQL in README). |
| Vercel project (new) | vercel.com | Import the repo. Every-minute cron jobs need a Pro plan; on Hobby use Supabase `pg_cron` + `pg_net` or an external cron to call `/api/cron/worker`, or run `npm run worker` on Railway/Fly/Render. |
| Environment variables | Vercel project settings | `ASANA_ACCESS_TOKEN`, `ASANA_WORKSPACE_GID`, `ASANA_WRITE_MODE` (`off` to start), `DATABASE_URL` (with `?sslmode=require`), `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `CRON_SECRET`, `APP_BASE_URL`, optional `NOTIFY_WEBHOOK_URL`. See `.env.example`. |
| Uptime monitor (optional) | any | Point it at `/api/health`. |

## Decisions I need

1. **Approve the code format**: `DH-00001` (5 digits, per-agency sequences, `T` prefix for test codes). Production sequences stay locked until you unlock them in Settings.
2. **Dropdown capacity plan** for agencies that may exceed ~450 clients in total (active plus inactive): split dropdowns by alphabet or region, or another approach.
3. **Who gets which role** (viewer, reviewer, admin, owner).
4. **Where alerts go**: a Slack or Teams incoming webhook URL.

## Manual Asana actions (when we reach each stage)

| Stage | Action |
|---|---|
| 2 | Create an isolated single-select field **"Client Selection - TEST"** with one option "New Client / Not Listed", and add it to *TEST \| Client Intake Automation* only (or let me create it once Stage 2 writes are approved). |
| 2 | Make sure the TEST project has: Campaign Month (date), Client Code, Official Client Name (text), Agency, Client Verification (single-select with Pending Verification, Verified, Potential Duplicate, Automation Error), Client Record (reference), New Client Name/Website/City/State (text). |
| 2 | Add the TEST selection field and the New Client questions to the TEST intake form. Forms cannot be edited through the API. |
| 4 | Confirm the Master Client Directory's rules move tasks between sections by Client Status. |
| 5 | Update the DMH Direct Mail intake form: client questions use "Client Selection - DMH" plus the New Client questions; tell me when it is published. |
| 6 | Same for each additional project, one at a time. |
| Any | Create the remaining agency dropdowns (Noble, DDUS, Epsilon, EMH) when their stage comes, or approve me creating them. |
