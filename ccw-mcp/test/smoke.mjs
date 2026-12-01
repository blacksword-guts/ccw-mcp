// Smoke test: starts the server over stdio and calls the read-only tools against a solution.
// Usage: node test/smoke.mjs [path\to\solution.ccwsln] [--bridge <copy-of-solution.ccwsln>]
// --bridge runs the (slow, writing) Automation Interface tools - point it at a COPY of the project.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const bi = args.indexOf("--bridge");
const bridgeSln = bi >= 0 ? args.splice(bi, 2)[1] : null;
const sln = args[0] || process.env.CCW_SOLUTION || path.resolve(here, "..", "..", "FC_Washer.ccwsln");

const client = new Client({ name: "smoke", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(here, "..", "src", "index.mjs")], env: { ...process.env, CCW_SOLUTION: sln } }));

let failures = 0;
async function call(name, a = {}, show = 400) {
  const t0 = Date.now();
  // Bridge tools take ~1-2 s warm, but the first ones after start boot CCW (~45 s); the SDK default timeout is 60 s.
  const r = await client.callTool({ name, arguments: a }, undefined, { timeout: 10 * 60 * 1000 });
  const text = r.content?.[0]?.text ?? "";
  console.log(`${r.isError ? "FAIL" : "ok  "} ${name} (${Date.now() - t0} ms) ${text.slice(0, show).replace(/\n/g, "\n      ")}${text.length > show ? " ..." : ""}`);
  if (r.isError) failures++;
  return text;
}

/** A call that must be refused (e.g. the pre-flight linter stopping a bad write). */
async function callExpectingError(name, a, pattern) {
  const r = await client.callTool({ name, arguments: a }, undefined, { timeout: 10 * 60 * 1000 });
  const text = r.content?.[0]?.text ?? "";
  const good = r.isError && pattern.test(text);
  console.log(`${good ? "ok  " : "FAIL"} ${name} refused as expected: ${text.slice(0, 200).replace(/\n/g, "\n      ")}`);
  if (!good) failures++;
}

const tools = await client.listTools();
console.log(`${tools.tools.length} tools: ${tools.tools.map((t) => t.name).join(", ")}`);
await call("ccw_help", {}, 120);
await call("ccw_solution_info");
await call("ccw_list_pous", {}, 200);
await call("ccw_read_pou", { pou: "BayControlModule" }, 900);
await call("ccw_read_pou", { pou: "Main", format: "compiled" }, 200);
await call("ccw_list_variables", { scope: "global", filter: "^VAR_HMI", limit: 3 });
await call("ccw_get_variable", { name: "DO_Bay1_VFD_Run" }, 700);
await call("ccw_cross_reference", { name: "G_SYSTEM_MODE" }, 300);
await call("ccw_io_map", { usedOnly: true }, 300);
const checkoutDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-smoke-checkout-"));
await call("ccw_export_io_checkout", { out: checkoutDir, includeHmi: false }, 400);
await call("ccw_list_data_types", {}, 300);
await call("ccw_block_info", { name: "TON" }, 300);
await call("ccw_block_info", { name: "BayControlModule" }, 300);
await call("ccw_logical_values", { filter: "Bay1" }, 300);
await call("ccw_datalog_config", {}, 300);
await call("ccw_ccw_status");
await call("ccw_lint", {}, 400);
await call("ccw_list_backups", {}, 200);
if (JSON.parse(await call("ccw_list_backups", {}, 0)).length) {
  await call("ccw_diff", { format: "summary" }, 300);
  const mocDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-smoke-moc-"));
  await call("ccw_change_report", { out: mocDir, title: "Smoke test", reason: "Smoke test", scenarios: false }, 300);
} else console.log("skip ccw_diff / ccw_change_report (no backups of this solution yet)");
await call("ccw_plc_discover", { timeoutMs: 1500 }, 300);
const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-smoke-vault-"));
await call("ccw_export_vault", { dir: vaultDir }, 300);
fs.writeFileSync(path.join(os.tmpdir(), "ccw-smoke-doc.md"), "# Purge\n\nThe purge timer CFG_Purge_Duration must run before ignition.\n");
await call("ccw_kb_ingest", { dir: vaultDir, path: path.join(os.tmpdir(), "ccw-smoke-doc.md"), kind: "spec" }, 200);
await call("ccw_kb_search", { dir: vaultDir, query: "purge before ignition", limit: 2 }, 300);
await call("ccw_kb_list", { dir: vaultDir }, 200);
const entry = await call("ccw_log_add", { dir: vaultDir, title: "Smoke test entry", kind: "diagnosis", summary: "Smoke test.", related: ["Main", "CFG_Purge_Duration"] }, 200);
await call("ccw_log_list", { dir: vaultDir, related: "Main" }, 200);
await call("ccw_log_update", { dir: vaultDir, page: JSON.parse(entry).page, status: "resolved", followUp: "done" }, 200);
await call("ccw_list_summaries", { dir: vaultDir, limit: 2 }, 300);
await call("ccw_set_summaries", { dir: vaultDir, summaries: [{ page: "Index", summary: "Smoke test overview." }] }, 200);
const docsDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-smoke-docs-"));
await call("ccw_generate_documentation", { dir: vaultDir, out: docsDir, deploy: false }, 300);
fs.rmSync(docsDir, { recursive: true, force: true });
fs.rmSync(vaultDir, { recursive: true, force: true });

if (bridgeSln) {
  const s = { solution: bridgeSln };
  await call("ccw_get_config", { ...s, section: "tcpip" });
  await call("ccw_create_variable", { ...s, name: "MCP_Smoke_Global", type: "DINT", backup: false });
  await call("ccw_create_variables", { ...s, backup: false, variables: [{ name: "MCP_Smoke_Bulk1", type: "BOOL" }, { name: "MCP_Smoke_Bulk2", type: "REAL", modifier: "Retain" }] });
  await call("ccw_write_pou", { ...s, name: "MCP_Smoke_ST", body: "Count := Count + 1;\nIF Count > 10 THEN Count := 0; END_IF;", variables: [{ name: "Count", type: "INT" }], replace: true, backup: false });
  await call("ccw_read_pou", { ...s, pou: "MCP_Smoke_ST" });
  // pre-flight: CCW rejects INT := DINT, so nothing may be written (and the bridge is never called)
  await callExpectingError("ccw_write_pou", { ...s, name: "MCP_Smoke_Bad", body: "A := B;", variables: [{ name: "A", type: "INT" }, { name: "B", type: "DINT" }], backup: false }, /Pre-flight found 1 error/);
  // compile with CCW's real compiler (starts CCW minimized on a copy of the copy, ~25 s)
  await call("ccw_build", s, 600);
  await call("ccw_write_pou", { ...s, name: "MCP_Smoke_LD", language: "LD", replace: true, backup: false, variables: [{ name: "Run", type: "BOOL" }, { name: "Motor", type: "BOOL" }],
    body: "(*Seal-in*)\r\n\r\nSOR  [0,1] (**) (**)  XIC  [1,0] (*Run*) (**)  OTE  [2,0] (*Motor*) (**)\r\nEOR [3,0]\r\n" });
  await call("ccw_read_pou", { ...s, pou: "MCP_Smoke_LD" });
  await call("ccw_hmi_info", s, 600);
  // dryRun: built in memory, nothing saved (a real write would change the copy's .cha)
  await call("ccw_hmi_write", { ...s, dryRun: true, tags: [{ name: "Smoke_Count", address: "MCP_Smoke_Global" }],
    screens: [{ name: "Smoke", number: 90, objects: [{ type: "NumericDisplay", left: 10, top: 10, width: 120, height: 40, props: { "Read Tag": "Smoke_Count" } }] }] }, 600);
  await call("ccw_delete_pou", { ...s, pou: "MCP_Smoke_ST", backup: false });
  await call("ccw_delete_pou", { ...s, pou: "MCP_Smoke_LD", backup: false });
  await call("ccw_delete_variable", { ...s, name: "MCP_Smoke_Global", backup: false });
  await call("ccw_delete_variable", { ...s, name: "MCP_Smoke_Bulk1", backup: false });
  await call("ccw_delete_variable", { ...s, name: "MCP_Smoke_Bulk2", backup: false });
}

await client.close();
console.log(failures ? `\n${failures} FAILURE(S)` : "\nall ok");
process.exit(failures ? 1 : 0);
