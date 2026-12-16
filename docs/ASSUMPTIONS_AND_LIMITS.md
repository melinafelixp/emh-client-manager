# Assumptions, limitations and API findings

Checked against the official Asana developer documentation on 2026-12-16. Items marked **verify in Stage 2** are documented but will be proven in the TEST project before anything touches production.

## Asana API findings that shape the design

| Topic | Finding | Effect on the design |
|---|---|---|
| Dropdown size | A custom field can hold at most **500 enum options, and disabled options count**. Options cannot be deleted, only disabled. ([Create an enum option](https://developers.asana.com/reference/createenumoptionforcustomfield)) | Biggest structural limit. Capacity warnings at 425, creation blocked at 490 (configurable). If an agency will have more than ~450 clients over its lifetime, its dropdown must be split (for example "Client Selection - DMH A-L" and "M-Z", or by region). **Decision needed.** |
| Global fields | Option changes to a library field appear immediately on every project and published form that uses it. | Stage 2 uses a separate test dropdown. Test options are never added to "Client Selection - DMH". |
| Locked fields | Only the user who locked a field can add options to it. | The token's user must be able to edit each selection field. |
| Enum values | Set by option GID, not name. | Already how the processor works; labels are display only. |
| Reference fields | `resource_subtype: "reference"`; set on a task with `PUT /tasks/{gid}` and `custom_fields: {"<field gid>": ["<task gid>"]}`; read back as `reference_value`. ([Custom fields guide](https://developers.asana.com/docs/custom-fields-guide), [changelog](https://forum.asana.com/t/new-upcoming-reference-custom-fields/1084474)) | Client Record is filled when mapped. **Verify in Stage 2.** |
| Date fields | Written as `{"date": "YYYY-MM-DD"}`. | Used for Client Date Added. **Verify in Stage 2.** |
| Text fields | Max 1,024 characters. | Aliases text is truncated in Asana if ever needed; the registry keeps all aliases. |
| Webhooks | Handshake via `X-Hook-Secret`; deliveries signed with `X-Hook-Signature` (HMAC-SHA256 of raw body); heartbeat every 8 h; deleted after 24 h of failed delivery; **at-most-once delivery, events can be lost**; payloads are compact (must re-fetch the task). ([Webhooks guide](https://developers.asana.com/docs/webhooks-guide)) | Webhooks are an accelerator only. A polling sweep (`modified_since`) runs every worker cycle and is the guarantee. |
| Rate limits | 1,500 requests/min per token on paid plans (150 on free); 50 concurrent GETs and 15 concurrent writes; 429 with `Retry-After`; separate cost-based limit. ([Rate limits](https://developers.asana.com/docs/rate-limits)) | Client caps concurrency at 40/10, honours `Retry-After`, and backs off on 5xx. A full historical scan of 10,000 tasks is ~100 list requests. |
| Tokens | Personal access tokens act with the full permissions of their user; there is no read-only PAT. OAuth apps can request granular read scopes (`tasks:read`, `projects:read`, `custom_fields:read`, ...). ([OAuth scopes](https://developers.asana.com/docs/oauth-scopes)) | Read-only is enforced in code (three layers). For a hard guarantee in Stages 1 and 3, a read-scoped OAuth token can be used instead. |
| Forms | I found no documented API for reading or editing form questions. | Form changes (adding the standardized questions, swapping dropdowns) are manual steps for you. The app reads the fields the forms write to. |

## Assumptions (please correct any that are wrong)

1. Your Asana organization is on a paid plan (rate limits, custom field library, reference fields).
2. One workspace. If the token sees more than one, set `ASANA_WORKSPACE_GID`.
3. Each intake project belongs to exactly one agency. A task homed in projects for two agencies is flagged rather than guessed.
4. "Campaign Month" is a date field and the team enters the first of the month. The processor uses the year and month of whatever date is entered.
5. Campaign tasks are top-level tasks created by forms. Subtasks and tasks created before a project's automation was switched on are never processed.
6. The New Client / Not Listed option exists on each selection field and is never renamed.
7. A client code is per agency relationship, so the same dealership through DMH and Epsilon has two codes linked to one business record.
8. Test codes use a separate `T` prefix (`TDH-00001`) and sequence, so they never consume production numbers.
9. Historical tasks are linked to clients in the registry only. Renaming them in Asana is a separate, explicitly approved migration (tables are in place; the operation is not built yet).
10. Hosting: Vercel (Next.js) + Supabase (Postgres and Auth), in new projects separate from your other production apps.

## Known limitations of this first version

- **Not yet run against your workspace.** The cloud environment I built this in blocks `app.asana.com`, and no token was provided. Stage 1 discovery is ready to run (see WHAT_I_NEED.md).
- Sync conflicts are reported with both values but resolved by a person (edit the client in the app, then mark resolved). One-click "accept Asana value" is a planned addition.
- The historical rename migration (Stage 3/6 "separate approved operation") has its schema but no UI yet.
- Notifications go to one webhook URL (Slack/Teams style). Email delivery is not built.
- Webhook re-registration after Asana deletes a webhook is a manual button.
- Duplicate detection is rule-based and explainable. Its thresholds should be tuned on your real historical data during Stage 3 before any automatic approval is considered.
- Very large dropdowns: Asana's 500-option ceiling cannot be worked around in code; see the decision above.

## Decisions recorded 2026-12-16 (from the Stage 1 report)

- Client Status: the "pending" option should read "Pending Verification" (it currently reads "Pending Validation"). The app maps options by GID, so the label can be renamed in Asana without breaking anything.
- Directory fields Dealer Group and Client Aliases: skipped (not mapped). Aliases stay in the registry only.
- Use the fields on the TEST project: Client Code `1221596228805533` and Client Record `1221596095999191`. The other global "Client Code" and "Client record" fields are ignored.
- Agencies: DMG gets its own prefix **DG**. Shift Digital KIA campaigns belong to Noble Media (**DN**). 321, Impact Zone and NSIGHT are out of scope for now.
