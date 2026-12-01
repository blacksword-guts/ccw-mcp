// Tests for plant models: the generic fallback plant, plant resolution, and the example plant from
// docs/plant-models.md (sim/plants/_example_tank.mjs) running its own scenarios against a small ST program.
//   node test/plants.test.mjs
import assert from "node:assert/strict";
import { pickPlant, resolvePlant, PLANTS } from "../sim/plants/index.mjs";
import * as example from "../sim/plants/_example_tank.mjs";
import { createSession } from "../sim/session.mjs";
import { scenariosFor } from "../sim/scenarios.mjs";

const g = (name, type, extra = {}) => ({ name, type, kind: "variable", retain: false, initialValue: null, ...extra });
const prog = (name, order, body) => ({ name, type: "program", language: "ST", order, source: `PROGRAM ${name}\n${body}\nEND_PROGRAM`, vars: [] });

// every registered plant has the fields the UI needs
for (const p of PLANTS) {
  assert.ok(p.meta?.id && p.meta.title && p.meta.matches instanceof RegExp, `${p.meta?.id}: meta id/title/matches`);
  assert.equal(typeof p.createPlant, "function", `${p.meta.id}: createPlant`);
}

// --- generic plant: meta read from the project, inputs only change when forced
{
  const bundle = {
    name: "Anything",
    globals: [g("_IO_EM_DI_00", "BOOL", { comment: "Start PB" }), g("_IO_EM_DO_03", "BOOL"), g("_IO_X1_AI_00", "INT"), g("_IO_P2_DO_01", "BOOL"),
      g("VAR_Alm_Overload", "BOOL", { comment: "Motor overload" }), g("VAR_Wrn_Temp", "BOOL"), g("CFG_Run_Time", "TIME"), g("CFG_Name", "STRING"), g("Motor", "BOOL")],
    pous: [prog("Main", 1, "Motor := _IO_EM_DI_00;\n_IO_EM_DO_03 := Motor;\nVAR_Alm_Overload := FALSE;")],
  };
  const plant = pickPlant(bundle);
  assert.equal(plant.meta.id, "generic", "no plant matches -> generic");
  const io = Object.fromEntries(plant.meta.io.map((p) => [p.tag, p]));
  assert.deepEqual(io._IO_EM_DI_00, { tag: "_IO_EM_DI_00", point: "DI0", label: "Start PB", dir: "in", analog: false });
  assert.equal(io._IO_X1_AI_00.point, "X1-AI0"); assert.ok(io._IO_X1_AI_00.analog);
  assert.equal(io._IO_P2_DO_01.dir, "out");
  assert.equal(plant.meta.io[0].dir, "in", "inputs listed first");
  assert.deepEqual(plant.meta.alarms.map((a) => [a.tag, a.text, a.warning]), [["VAR_Alm_Overload", "Motor overload", false], ["VAR_Wrn_Temp", "Temp", true]]);
  assert.deepEqual(plant.meta.setpoints, [{ tag: "CFG_Run_Time", label: "Run Time", unit: "time" }], "CFG_ numbers/TIME only");
  assert.deepEqual(plant.meta.steps, {}); assert.equal(plant.meta.modes, null); assert.deepEqual(plant.scenarios, []);

  const ses = createSession(bundle, plant);
  assert.deepEqual(ses.missingTags, []);
  ses.advance(1000);
  assert.equal(ses.plc.get("_IO_EM_DO_03"), false, "nothing drives the input");
  ses.force("_IO_EM_DI_00", true);
  ses.advance(100);
  assert.equal(ses.plc.get("_IO_EM_DO_03"), true, "forced input reaches the program");
  for (const sc of scenariosFor(plant)) {
    const res = await sc.run(createSession(bundle, plant));
    assert.ok(res.checks.every((c) => c.ok), `common scenario ${sc.id} passes: ${res.checks.filter((c) => !c.ok).map((c) => c.text)}`);
  }
}

// --- the example plant (template for docs/plant-models.md)
const TANK = `
AI_Level_Pct := (ANY_TO_REAL(_IO_X1_AI_00) - 4000.0) / 160.0;
IF NOT CFG_Defaults_Loaded THEN CFG_Fill_Level_Pct := 80.0; CFG_Defaults_Loaded := TRUE; END_IF;
VAR_Alm_HighLevel := VAR_Alm_HighLevel OR NOT _IO_EM_DI_00;
IF _IO_EM_DI_02 AND _IO_EM_DI_00 THEN VAR_Alm_HighLevel := FALSE; END_IF;
IF (VAR_Alm_HighLevel OR VAR_HMI_Stop) AND VAR_Step <> 999 THEN VAR_Step := 999; END_IF;
CASE VAR_Step OF
  0: IF VAR_HMI_Start THEN VAR_Step := 10; END_IF;
  10: IF AI_Level_Pct >= CFG_Fill_Level_Pct THEN VAR_Step := 20; END_IF;
  20: IF AI_Level_Pct < 0.2 THEN VAR_Step := 0; END_IF;
  999: IF _IO_EM_DI_02 AND NOT VAR_Alm_HighLevel THEN VAR_Step := 0; END_IF;
END_CASE;
_IO_EM_DO_00 := VAR_Step = 10;
_IO_EM_DO_01 := VAR_Step = 20 OR (VAR_Step = 999 AND NOT _IO_EM_DI_00);
VAR_HMI_Start := FALSE;
VAR_HMI_Stop := FALSE;`;
const tank = {
  name: "ExampleTank",
  globals: [g("_IO_EM_DI_00", "BOOL"), g("_IO_EM_DI_01", "BOOL"), g("_IO_EM_DI_02", "BOOL"), g("_IO_EM_DO_00", "BOOL"), g("_IO_EM_DO_01", "BOOL"), g("_IO_X1_AI_00", "INT"),
    g("AI_Level_Pct", "REAL"), g("CFG_Fill_Level_Pct", "REAL", { retain: true }), g("CFG_Defaults_Loaded", "BOOL", { retain: true }),
    g("VAR_Alm_HighLevel", "BOOL"), g("VAR_Step", "INT"), g("VAR_HMI_Start", "BOOL"), g("VAR_HMI_Stop", "BOOL")],
  pous: [prog("Main", 1, TANK)],
};
{
  const plant = pickPlant(tank, [example]);
  assert.equal(plant.meta.id, "example_tank", "picked by solution name");
  assert.equal(pickPlant({ ...tank, name: "Other" }, [example]).meta.id, "generic");
  assert.deepEqual(plant.meta.manual, [], "optional meta fields filled in");
  const probe = createSession(tank, plant);
  assert.deepEqual(probe.plc.diagnostics.filter((d) => d.level === "error"), [], "example program compiles");
  assert.deepEqual(probe.missingTags, []);

  for (const sc of scenariosFor(plant)) {
    const res = await sc.run(createSession(tank, plant));
    assert.ok(res.checks.every((c) => c.ok), `example scenario ${sc.id}: ${res.checks.filter((c) => !c.ok).map((c) => c.text).join("; ")}`);
  }
  // the mutant must make its scenario fail
  for (const [id, [pou, from, to]] of Object.entries(example.mutants)) {
    const b = structuredClone(tank);
    const p = b.pous.find((x) => x.name === pou);
    assert.ok(p.source.includes(from), `mutant target in ${pou}`);
    p.source = p.source.split(from).join(to);
    const res = await scenariosFor(plant).find((s) => s.id === id).run(createSession(b, resolvePlant(example, b)));
    assert.ok(res.checks.some((c) => !c.ok), `${id} catches its mutant`);
  }
  // buttons and auto operator
  const ses = createSession(tank, plant);
  plant.meta.buttons[0].press(ses.plant);
  ses.advance(100);
  assert.equal(ses.plc.get("_IO_EM_DI_02"), true, "ACK button drives DI2");
  ses.autoOperator = plant.createAutoOperator();
  ses.advance(20 * 60 * 1000);
  assert.ok(ses.autoOperator.cycles >= 2, `auto operator ran cycles (${ses.autoOperator.cycles})`);
}
console.log("plants.test.mjs: generic plant, plant resolution and the example plant OK");
