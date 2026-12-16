# Phased rollout and test checklist

Each stage ends with your sign-off. Nothing moves to the next stage automatically.

## Stage 1: Read-only discovery
- [ ] Token provided; `ASANA_WRITE_MODE=off`.
- [ ] `npm run discover` (or Project Configuration > "Discover projects from Asana") completes.
- [ ] Review the configuration report: directory fields and GIDs, sections, selection fields and their option counts, which projects use "Client Selection - DMH", TEST project fields, warnings.
- [ ] Confirm or correct the field mapping table and the assumptions in ASSUMPTIONS_AND_LIMITS.md.
- [ ] Decide the dropdown capacity plan and approve the code format.
- **Guarantee**: the client is built in read-only mode; any POST/PUT/DELETE throws before a request is sent (unit-tested).

## Stage 2: Test environment
- [ ] Deploy app + database; sign in; add users and roles.
- [ ] Isolated "Client Selection - TEST" field exists on the TEST project only; register it in Settings as DH / test.
- [ ] TEST project: role "Test intake", environment "test", agency DH; map fields; validate; approve; enable automation.
- [ ] Map the directory project (or a TEST copy of it) and approve it for directory writes in test mode.
- [ ] Set write mode to "Test projects only" (in-app) and `ASANA_WRITE_MODE=test_only` (deployment).
- [ ] Create synthetic clients (Client Directory > Create a synthetic test client); confirm `TDH-` codes, directory tasks and dropdown options appear.
- [ ] Submit the TEST form through each scenario in the matrix below and check the results in Asana and in Automation Activity.
- [ ] Verify the reference field write (Client Record) and date field write (Client Date Added) behave as documented.
- [ ] Pause automation, submit a form, confirm nothing changes; resume, confirm it processes.
- **Guarantee**: production code sequences are locked; writes to any project not approved in test mode are refused by the client.

## Stage 3: Historical migration preview
- [ ] Set agency on each production project to scan; keep write mode off for production.
- [ ] Run read-only scans by project and date range; review groups (approve, rename, split, merge, assign existing, set agency, add aliases).
- [ ] Spot-check confidence reasons against known duplicates (for example the Horne Kia variants) and known separate stores.
- [ ] Export or review the proposed client list and code assignments with you.
- **Guarantee**: discovery uses a separate client that can never write; no Asana task is renamed or edited.

## Stage 4: Approved directory creation
- [ ] You approve the final naming convention and the proposed client list.
- [ ] Owner unlocks the production sequence(s) in Settings (typed confirmation).
- [ ] Production directory project and DMH selection field registered and approved; write mode "production".
- [ ] Register approved groups in batches of 25 (resumable); watch Activity for directory and dropdown creation; run reconciliation and clear differences.
- [ ] Check dropdown capacity.

## Stage 5: Production pilot (DMH Direct Mail)
- [ ] You confirm the updated DMH Direct Mail form is published.
- [ ] Map, validate, approve and enable only that project. Enabling stamps `created_after`, so older tasks are untouched.
- [ ] Optional: register the webhook for faster processing (polling works without it).
- [ ] Watch the first week of submissions; tune eligibility rules and settle time.

## Stage 6: Company-wide rollout
- [ ] One project at a time: map, validate, approve, enable, observe.
- [ ] Create the remaining agency dropdowns as each agency comes on.
- [ ] Historical task renaming only as a separate, explicitly approved migration with snapshots of original names and fields.

## Required scenarios and where they are tested

Automated tests: `npm test` (unit, 64 tests) and `npm run test:db` (12 tests against a disposable Postgres). Both pass. The Stage 2 column is what to repeat by hand in the TEST project.

| Scenario | Automated test | Stage 2 manual check |
|---|---|---|
| Existing client submits a new campaign | processTask: "populates client fields and renames using the campaign month" | Submit with a TEST client selected |
| New client submits a campaign | processTask: "creates a pending registration"; "after approval, replaces New Client with the new option and renames" | Submit "New Client / Not Listed", approve in Review Queue |
| New client is an existing client with a spelling variation | processTask: "flags a spelling variation ... as a potential duplicate"; dedupe scoring tests | Submit "Horn Kia" style variant |
| Two users submit the same new client at once | processTask: "collapses simultaneous submissions"; DB: "collapses simultaneous submissions into one pending registration, then resolves all tasks to one code" | Submit the same new client twice quickly |
| Two separate clients have similar names | dedupe: "keeps different brands apart", "does not call similar but different businesses strong"; processTask: "does not merge similarly named but different clients" | Horne Kia vs Horne Hyundai |
| Dealer group owns multiple locations | DB: "supports a dealer group with separate locations"; cluster: "keeps Horne Honda separate" | Two locations under one group |
| Same dealership through multiple agencies | DB: "lets one dealership have separate codes with two agencies" | Create DH and DE relationships for one business |
| Client becomes inactive | processTask: "does not process jobs for an inactive client"; dropdown: "disables on inactive" | Set inactive; option disabled; old tasks keep value |
| Inactive client returns | processTask: "processes normally once an inactive client returns"; dropdown: "re-enables" | Set active again |
| Client changes its name | processTask: "renames future jobs after a client name change"; DB: "records renames as history and aliases"; dropdown: "renames" | Rename in app; check dropdown label and directory |
| Campaign month is missing | processTask: "waits ... then opens a review after the grace period" | Submit without month |
| Client selection is missing | processTask: "waits when client selection is missing" | Submit without selection |
| Asana returns a rate-limit error | client: "honours Retry-After on 429"; processTask: "propagates Asana rate-limit errors so the queue retries" | n/a |
| Automation retries an already processed task | processTask: "is idempotent" | Re-process from Activity |
| Task belongs to multiple projects | processTask: "processes a multi-homed task once"; "flags a task in projects for two different agencies" | Multi-home a TEST task |
| Dropdown option is missing | processTask: "flags an unmapped dropdown option"; dropdown: "flags a mapped option that disappeared"; reconcile: dropdown drift | Disable/rename an option by hand, run reconciliation |
| Database and Asana directory out of sync | reconcile: "reports directory drift without fixing it, and marks edits made in Asana" | Edit a directory task by hand, run reconciliation |
| Automation update triggers another webhook | processTask: "does not loop when its own update triggers another webhook event" | Watch Activity after a submission: one write, then no-change |
| Administrator pauses the automation | processTask: "does nothing while automation is paused" | Pause switch |
| Simultaneous code allocation | DB: "gives 50 simultaneous registrations 50 unique, gap-free codes" | n/a |
| Codes are permanent | DB: "makes codes permanent: no edits, no deletes, no sequence rewind" | n/a |
| Production codes blocked before approval | DB: "refuses production codes until the sequence is unlocked" | n/a |
| Writes blocked in read-only mode | client: "blocks every write in read-only mode without making a request" | n/a |
| Webhook signature | webhooks: "verifies HMAC-SHA256 signatures over the raw body" | Register webhook in Stage 5 |
| Workers never double-process | DB: "lets concurrent workers claim each job exactly once" | n/a |
