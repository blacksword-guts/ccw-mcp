#!/usr/bin/env node
// Headless virtual staging: runs commissioning scenarios against a CCW project and reports pass/fail.
//   node sim/run.mjs [solution] [--scenario name[,name]] [--list] [--verbose] [--panel]
// Solution defaults to env CCW_SOLUTION. Exit code 1 if any scenario fails or the PanelView check finds errors.
// --panel: only check the PanelView screens (as last read from CCW) against the PLC program, no scenarios.
import { loadBundle } from "./project.mjs";
import { createSession, fmtTime } from "./session.mjs";
import { pickPlant } from "./plants/index.mjs";
import { scenariosFor, COMMON } from "./scenarios.mjs";
import { checkPanel } from "./hmi.mjs";
import { resolveSolution } from "../src/solution.mjs";
import { readCachedModel } from "../hmi-editor/cache.mjs";

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const positional = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1] === "--scenario"));
const solution = positional[0] || process.env.CCW_SOLUTION;

if (flag("--list") && !solution) { for (const s of COMMON) console.log(`${s.id.padEnd(22)} ${s.title}`); console.log("(pass a solution to also list its plant model's scenarios)"); process.exit(0); }
if (!solution) { console.error("usage: node sim/run.mjs <solution.ccwsln|folder> [--scenario id,...] [--verbose]"); process.exit(2); }

const bundle = loadBundle(solution);
const plantModule = pickPlant(bundle);
const SCENARIOS = scenariosFor(plantModule);
if (flag("--list")) { for (const s of SCENARIOS) console.log(`${s.id.padEnd(22)} ${s.title}`); process.exit(0); }
const want = opt("--scenario")?.split(",");
const list = SCENARIOS.filter((s) => !want || want.includes(s.id));

const probe = createSession(bundle, plantModule);
console.log(`${bundle.name}: ${bundle.pous.length} POUs, plant "${plantModule.meta.title}"`);
const errs = probe.plc.diagnostics.filter((d) => d.level === "error");
for (const d of probe.plc.diagnostics) console.log(`  ${d.level.toUpperCase().padEnd(7)} ${d.pou ?? ""}${d.line ? ":" + d.line : ""} ${d.msg}`);
if (probe.missingTags.length) console.log(`  missing tags: ${probe.missingTags.join(", ")}`);
if (errs.length) console.log(`  ${errs.length} program error(s): results below may be wrong`);

// PanelView screens (cached by the staging UI / HMI editor) checked against the program
const hmiModel = readCachedModel(resolveSolution(solution));
let panelErrors = 0;
if (hmiModel) {
  const issues = checkPanel(hmiModel, probe.plc, bundle.pous.map((p) => p.source).join("\n"));
  panelErrors = issues.filter((i) => i.level === "error").length;
  console.log(`  PanelView (read from CCW ${hmiModel.loadedAt.slice(0, 16).replace("T", " ")} UTC): ${hmiModel.screens.filter((s) => s.kind === "screen").length} screens, ${hmiModel.tags.length} tags, ${panelErrors} error(s), ${issues.length - panelErrors} warning(s)`);
  for (const i of issues) console.log(`    ${i.level.toUpperCase().padEnd(7)} ${i.where}: ${i.msg}`);
} else if (flag("--panel")) console.log("  PanelView: screens not read from CCW yet (open the staging UI and press Read from CCW)");
if (flag("--panel")) process.exit(panelErrors ? 1 : 0);

let failed = 0, findings = 0;
for (const sc of list) {
  const ses = createSession(bundle, plantModule);
  const t0 = Date.now();
  let res;
  try { res = await sc.run(ses); } catch (e) { res = { pass: false, checks: [{ ok: false, text: `crashed: ${e.message}` }] }; }
  const pass = res.checks.every((c) => c.ok || c.finding);
  if (!pass) failed++;
  findings += res.checks.filter((c) => !c.ok && c.finding).length;
  console.log(`\n${pass ? "PASS" : "FAIL"}  ${sc.id} - ${sc.title}  (${fmtTime(ses.plc.now)} simulated, ${Date.now() - t0} ms)`);
  for (const c of res.checks) console.log(`   ${c.ok ? "ok " : c.finding ? "!! " : "XX "} ${c.text}`);
  if (flag("--verbose") || !pass) for (const e of ses.events) console.log(`      ${fmtTime(e.t).padStart(7)}  ${e.kind.padEnd(7)} ${e.text}`);
}
console.log(`\n${list.length - failed}/${list.length} scenarios passed${findings ? `, ${findings} design finding(s) marked !!` : ""}`);
process.exit(failed || panelErrors ? 1 : 0);
