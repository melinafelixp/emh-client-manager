# Stage 2 setup: TEST project

Everything here only affects the TEST project and a TEST copy of the directory. Production stays read-only.

## Part A: In Asana (about 5 minutes)

1. **Create an isolated test dropdown.** In the TEST | Client Intake Automation project, choose Customize > Add field > Single-select. Name it **Client Selection - TEST** and give it one option: **New Client / Not Listed**. Add it to this project only.
   (Why: "Client Selection - DMH" is a global field. Test clients added to it would later appear on the live DMH form, and Asana never fully deletes options.)
2. **Update the TEST intake form:** use "Client Selection - TEST" as the client question, and add Campaign Month, New Client Name, New Client Website, New Client City and New Client State as questions.
3. **Make a test directory.** Open Master Client Directory | EMH & DMH, choose the project menu > Duplicate. Name it **TEST | Master Client Directory**, include custom fields and sections, and leave tasks unchecked.

## Part B: In the app

1. **Project Configuration > Discover projects from Asana.**
2. Open **TEST | Client Intake Automation.**
   - Role: Test intake. Environment: Test. Agency: DH. Then **Save settings**.
   - Click **Load fields from Asana**.
   - Map each field and click Save on each row:

| Role | Field | Option map (paste exactly) |
|---|---|---|
| Client Selection | Client Selection - TEST | (none) |
| Campaign Month | Campaign Month | (none) |
| Client Code | Client Code · 1221596228805533 | (none) |
| Official Client Name | Official Client Name | (none) |
| Agency | Agency | `{"DH":"1221596209329208","DN":"1221596209329209","DD":"1221596209329210","DE":"1221596209329211","EH":"1221596209329212"}` |
| Client Verification | Client Verification | `{"pending_verification":"1221597551693032","verified":"1221597551693033","potential_duplicate":"1221597551693034","automation_error":"1221597551693035"}` |
| Client Record | Client Record · 1221596095999191 | (none) |
| New Client Name / Website / City / State | the matching New Client fields | (none) |

3. **Settings > Selection dropdowns:** choose "Client Selection - TEST", agency DH, environment test, then **Register dropdown**.
4. Open **TEST | Master Client Directory.**
   - Role: Master Client Directory. Environment: Test. Then **Save settings**, followed by **Load fields from Asana**.
   - Map the fields:
     - Client Code
     - Agency, with the same Agency option map as above
     - Client Status, with option map `{"pending_verification":"1221596426837778","active":"1221596426837779","inactive":"1221596426837780"}`. This is a global field, so the duplicate keeps the same option IDs.
     - Industry, Automotive Tier, Client Website, Client Street Address, Client City, Client State, OEM, Sales Rep, Client Date Added
   - Click **Validate configuration**, then **Approve configuration**.
5. Back on **TEST | Client Intake Automation:** click **Validate configuration**, then **Approve configuration**, then **Enable automation**.
6. **Turn on test writes:**
   - In the app, go to Settings > Asana write mode and choose "Test projects only".
   - In Vercel, set `ASANA_WRITE_MODE` to `test_only` and redeploy.
7. **Resume automation** using the banner at the top of any page.

Then tell Claude. The next step is creating synthetic clients and running the test scenarios together.

Note: the Agency field has no DMG option yet. Add one before any DG clients are created.
