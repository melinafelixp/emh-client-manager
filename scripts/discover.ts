/**
 * Stage 1 CLI: read-only Asana configuration report.
 *
 *   npm run discover              # writes reports/config-report.md and .json
 *
 * Needs only ASANA_ACCESS_TOKEN (and optionally ASANA_WORKSPACE_GID) in .env.local.
 * Uses GET requests exclusively; the client is constructed in read-only mode, so any
 * write would throw before reaching Asana. The reports/ folder is git-ignored because
 * it contains internal project and client names.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { loadEnv } from "./load-env";
loadEnv();

async function main() {
  const { AsanaClient } = await import("../src/lib/asana/client");
  const { discoverWorkspace, renderReportMarkdown } = await import("../src/lib/asana/discovery");
  const token = process.env.ASANA_ACCESS_TOKEN ?? "";
  const authViaProxy = process.env.ASANA_AUTH_VIA_PROXY === "true";
  if (!token && !authViaProxy) throw new Error("Set ASANA_ACCESS_TOKEN in .env.local");
  const client = new AsanaClient({ token, authViaProxy, writeMode: "off" });
  const report = await discoverWorkspace(client, {
    workspaceGid: process.env.ASANA_WORKSPACE_GID || undefined,
    onProgress: (m) => console.log(`  ${m}`),
  });
  mkdirSync("reports", { recursive: true });
  writeFileSync("reports/config-report.json", JSON.stringify(report, null, 2));
  writeFileSync("reports/config-report.md", renderReportMarkdown(report));
  console.log(`\nDone with ${report.requestCount} read-only requests.`);
  console.log(`Warnings: ${report.warnings.length}`);
  for (const w of report.warnings) console.log(`  - ${w}`);
  console.log("\nWrote reports/config-report.md and reports/config-report.json");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
