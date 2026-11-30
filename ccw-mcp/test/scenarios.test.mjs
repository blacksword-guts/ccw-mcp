// Tests for the commissioning scenarios (sim/scenarios.mjs + each plant model's own scenarios).
//   node test/scenarios.test.mjs [solution]     (or env CCW_SOLUTION)
// Always: every scenario list is well formed and every plant's mutants name a scenario it has.
// With a solution: every scenario for the plant that matches it passes, and each mutant listed by that plant
// (`export const mutants = { "scenario-id": [POU, exact text, replacement] }`) is run against a copy of the
// program with the protection removed and must then FAIL - proof that the scenario catches the bug it is
// meant to catch. Without a solution (CI) the project part is skipped.
import assert from "node:assert/strict";
import fs from "node:fs";
import { COMMON, scenariosFor } from "../sim/scenarios.mjs";
import { PLANTS, resolvePlant } from "../sim/plants/index.mjs";
import * as generic from "../sim/plants/generic.mjs";
import * as example from "../sim/plants/_example_tank.mjs";

function wellFormed(list, owner) {
  const ids = list.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, `${owner}: scenario ids are unique`);
  for (const s of list) {
    assert.match(s.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${owner} ${s.id}: kebab-case id`);
    assert.ok(s.title && s.title.length > 10, `${owner} ${s.id}: has a title`);
    assert.equal(typeof s.run, "function", `${owner} ${s.id}: has run()`);
  }
  return ids;
}

wellFormed(COMMON, "common");
let plantScenarios = 0;
for (const mod of [generic, example, ...PLANTS]) {
  const ids = wellFormed(scenariosFor(mod), mod.meta.id);
  plantScenarios += (mod.scenarios ?? []).length;
  for (const id of Object.keys(mod.mutants ?? {})) assert.ok(ids.includes(id), `${mod.meta.id}: mutant for missing scenario ${id}`);
}

const solution = process.argv[2] || process.env.CCW_SOLUTION;
if (!solution || !fs.existsSync(solution)) {
  console.log(`scenarios.test.mjs: ${COMMON.length} common + ${plantScenarios} plant scenarios well formed (project runs skipped - pass a solution or set CCW_SOLUTION)`);
  process.exit(0);
}

const { loadBundle } = await import("../sim/project.mjs");
const { createSession } = await import("../sim/session.mjs");
const { pickPlant } = await import("../sim/plants/index.mjs");
const bundle = loadBundle(solution);
const plant = pickPlant(bundle);

async function run(sc, b, p = plant) {
  const res = await sc.run(createSession(b, p));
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

const list = scenariosFor(plant);
for (const sc of list) {
  const r = await run(sc, bundle);
  assert.ok(r.pass, `${sc.id} passes on the real program: ${r.failed.join("; ")}`);
}
let n = 0;
for (const [id, m] of Object.entries(plant.mutants ?? {})) {
  const sc = list.find((s) => s.id === id);
  const b = mutate(m);
  const bad = await run(sc, b, resolvePlant(plant, b));
  assert.ok(!bad.pass, `${id} must fail when the protection is removed (${m[0]}: ${m[2]})`);
  console.log(`  ok  ${id.padEnd(22)} catches the mutant (${bad.failed[0]})`);
  n++;
}
console.log(`scenarios.test.mjs: ${bundle.name} with plant "${plant.meta.id}": ${list.length} scenarios pass, ${n} mutant(s) caught`);
