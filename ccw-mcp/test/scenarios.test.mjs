// Tests for the commissioning scenarios (sim/scenarios.mjs).
//   node test/scenarios.test.mjs [solution]     (or env CCW_SOLUTION)
// Always: the scenario list is well formed. With a Sanitizer/Centrifuge solution:
//   1. every fault scenario passes against the real program;
//   2. mutation tests - each one is run against a copy of the program with the protection it checks
//      removed, and must then FAIL. That proves the scenario really catches the bug it is meant to catch.
// Without a solution (CI) the project part is skipped.
import assert from "node:assert/strict";
import fs from "node:fs";
import { SCENARIOS } from "../sim/scenarios.mjs";

// --- list is well formed
const ids = SCENARIOS.map((s) => s.id);
assert.equal(new Set(ids).size, ids.length, "scenario ids are unique");
for (const s of SCENARIOS) {
  assert.match(s.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${s.id}: kebab-case id`);
  assert.ok(s.title && s.title.length > 10, `${s.id}: has a title`);
  assert.equal(typeof s.run, "function", `${s.id}: has run()`);
}

// Each fault scenario + a mutation (POU, exact text, replacement) that removes what it checks.
const MUTANTS = {
  "low-air-during-wash": ["Alarms", "A_Air(Cond := NOT DI_Air_Pressure_OK", "A_Air(Cond := FALSE"],
  "recirc-vfd-fault": ["Alarms", "A_VFD2(Cond := DrivesPowered AND NOT DI_Recirc_VFD2_Healthy", "A_VFD2(Cond := FALSE"],
  "blower-vfd-fault": ["Alarms", "A_VFD1(Cond := DrivesPowered AND NOT DI_Blower_VFD1_Healthy", "A_VFD1(Cond := FALSE"],
  "cent-vfd-fault": ["Alarms", "A_VFD3(Cond := DrivesPowered AND NOT DI_Cent_VFD3_Healthy", "A_VFD3(Cond := FALSE"],
  "cent-lock-no-engage": ["Seq_Centrifuge", "VAR_Flt_CentLock_Timeout := (StepTmr.ET >= CFG_Cent_Lock_Timeout);", "VAR_Flt_CentLock_Timeout := FALSE;"],
  "cent-lock-no-release": ["Seq_Centrifuge", "VAR_Flt_CentLock_Timeout := (StepTmr.ET >= CFG_Cent_Lock_Timeout);", "VAR_Flt_CentLock_Timeout := FALSE;"],
  "cent-lid-stuck": ["Devices", "VAR_Flt_CentLid_Timeout := CentLid.TravelFault;", "VAR_Flt_CentLid_Timeout := FALSE;"],
  "slow-fill": ["Seq_Tank", "VAR_Flt_SlowFill := (StepTmr.ET >= CFG_Tank_Fill_Timeout);", "VAR_Flt_SlowFill := FALSE;"],
  "lt1-wire-break": ["Alarms", "A_AI(Cond := AI_Tank_Level_Fault OR AI_Tank_Temp_Fault", "A_AI(Cond := FALSE"],
};
for (const id of Object.keys(MUTANTS)) assert.ok(ids.includes(id), `scenario ${id} exists`);

const solution = process.argv[2] || process.env.CCW_SOLUTION;
if (!solution || !fs.existsSync(solution)) {
  console.log(`scenarios.test.mjs: ${SCENARIOS.length} scenarios well formed (project runs skipped - pass a solution or set CCW_SOLUTION)`);
  process.exit(0);
}

const { loadBundle } = await import("../sim/project.mjs");
const { createSession } = await import("../sim/session.mjs");
const { pickPlant } = await import("../sim/plants/index.mjs");
const bundle = loadBundle(solution);
const plant = pickPlant(bundle);
if (plant.meta.id !== "sanitizer_centrifuge") {
  console.log(`scenarios.test.mjs: list OK; ${bundle.name} uses plant "${plant.meta.id}", project runs skipped`);
  process.exit(0);
}

async function run(id, b) {
  const sc = SCENARIOS.find((s) => s.id === id);
  const res = await sc.run(createSession(b, plant));
  return { pass: res.checks.every((c) => c.ok || c.finding), failed: res.checks.filter((c) => !c.ok && !c.finding).map((c) => c.text) };
}
function mutate([pou, from, to]) {
  const b = structuredClone(bundle);
  const p = b.pous.find((x) => x.name === pou);
  assert.ok(p, `POU ${pou} exists`);
  assert.ok(p.source.includes(from), `mutation target found in ${pou}: ${from}`);
  p.source = p.source.split(from).join(to);
  return b;
}

let n = 0;
for (const [id, m] of Object.entries(MUTANTS)) {
  const good = await run(id, bundle);
  assert.ok(good.pass, `${id} passes on the real program: ${good.failed.join("; ")}`);
  const bad = await run(id, mutate(m));
  assert.ok(!bad.pass, `${id} must fail when the protection is removed (${m[0]}: ${m[2]})`);
  console.log(`  ok  ${id.padEnd(22)} passes; catches the mutant (${bad.failed[0]})`);
  n++;
}
console.log(`scenarios.test.mjs: ${SCENARIOS.length} scenarios well formed, ${n} fault scenarios pass and catch their mutants`);
