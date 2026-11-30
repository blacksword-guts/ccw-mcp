// Unit tests for the pre-flight linter (src/lint.mjs + strict mode of sim/st.mjs) - no CCW project needed.
// The expected verdicts are what CCW 22's real compiler said about the same statements (probe builds, 2026-11-30).
import assert from "node:assert/strict";
import { lintPouWrite, lintProject, lintCreateVariables, lintCreateDataType, lintHmi, checkName, checkInitialValue, parseBuildOutput, formatIssue } from "../src/lint.mjs";
import { createPlc } from "../sim/runtime.mjs";

// --- a stub of CCW's library (shapes as libraryFromDb returns them; signatures copied from PrjLibrary.accdb)
const SIGS = {
  LIMIT: { params: [{ name: "MIN", type: "DINT" }, { name: "IN", type: "DINT" }, { name: "MAX", type: "DINT" }], ret: "DINT" },
  MIN: { params: [{ name: "IN1", type: "DINT" }, { name: "IN2", type: "DINT" }], ret: "DINT" },
  MAX: { params: [{ name: "IN1", type: "DINT" }, { name: "IN2", type: "DINT" }], ret: "DINT" },
  ABS: { params: [{ name: "IN", type: "REAL" }], ret: "REAL" },
  TRUNC: { params: [{ name: "IN", type: "REAL" }], ret: "REAL" },
};
const library = {
  names: ["LIMIT", "MIN", "MAX", "ABS", "TRUNC", "TON", "BLINK"],
  libSig: (U) => (SIGS[U] ? { kind: "function", ...SIGS[U] } : null),
  libFb: (U) => (U === "TON" ? { params: new Map([["IN", { dir: "in", type: "BOOL" }], ["PT", { dir: "in", type: "TIME" }], ["Q", { dir: "out", type: "BOOL" }], ["ET", { dir: "out", type: "TIME" }]]) } : null),
};
const g = (name, type, extra = {}) => ({ name, type, kind: "variable", retain: false, initialValue: null, ...extra });
const bundle = { name: "T", globals: [g("G_Run", "BOOL"), g("G_Lvl", "REAL")], pous: [] };
const vars = [{ name: "pi", type: "INT" }, { name: "pd", type: "DINT" }, { name: "pr", type: "REAL" }, { name: "pb", type: "BOOL" }, { name: "pt", type: "TIME" }];
const check = (body, more = []) => lintPouWrite(bundle, { name: "Probe", body, variables: [...vars, ...more] }, { library });

// --- CCW's verdicts, statement by statement
const ccw = {
  "pi := pd;": false, // 0123 =:must precede an INT expression
  "pr := pi;": false, // 0016 =:must precede a REAL expression
  "pr := 1;": false, // 0016 - an integer literal is not a REAL
  "pi := pi + pd;": false, // 0142 invalid right operand
  "pd := pi + pd;": false,
  "pb := pr > 1;": false, // 0029 expecting a REAL expression
  "pt := pi;": false, // 0017
  "px := 1;": false, // 0060 undeclared identifier
  "pr := ABS(pi);": false, // 0073 invalid parameter
  "pd := LIMIT(0, pi, 10);": false, // ,:must precede a DINT expression
  "pi := 70000;": false, // out of INT range
  "pd := pi * 2;": false,
  "pr := pr * 2;": false,
  "pi := ABS(pi);": false,
  "pb := pi > pd;": false, // 0143
  "pi := MAX(pi, 3);": false,
  "pr := LIMIT(0.0, pr, 100.0);": false, // the real Sanitizer_Centrifuge build error
  "pr := TRUNC(pr);": true,
  "pd := MIN(pd, 5);": true,
  "pr := pr + ANY_TO_REAL(pi);": true,
  "pi := ANY_TO_INT(pr);": true,
  "pd := ANY_TO_DINT(pi) + 1;": true,
  "pr := ANY_TO_REAL(pd) * 2.0;": true,
  "pb := pr > 1.0;": true,
  "pt := T#1s * 2;": true,
  "pi := -5;": true,
  "G_Lvl := pr; pb := G_Run AND pb;": true,
};
for (const [stmt, ok] of Object.entries(ccw)) {
  const r = check(stmt);
  assert.equal(r.ok, ok, `${stmt} -> CCW says ${ok ? "ok" : "error"}, lint said ${JSON.stringify(r.issues.map((i) => i.msg))}`);
}
// a double underscore is accepted by CCW
assert.equal(check("My__Var := TRUE;", [{ name: "My__Var", type: "BOOL" }]).ok, true);

// --- line numbers: CCW's (body line) + .stf line + source text
{
  const r = check("pd := 1;\npi := pd;");
  const i = r.issues.find((x) => x.rule === "logic/type");
  assert.equal(i.line, 2);
  assert.equal(i.stfLine, 3);
  assert.equal(i.source, "pi := pd;");
  assert.match(formatIssue(i), /Probe line 2 \(\.stf 3\)/);
}

// --- names
assert.equal(checkName("Blink", { reserved: new Set(["BLINK"]) })[0].rule, "name/reserved");
assert.equal(checkName("IF")[0].rule, "name/reserved");
assert.equal(checkName("1abc")[0].rule, "name/syntax");
assert.equal(checkName("x".repeat(128)).length, 0);
assert.equal(checkName("x".repeat(129))[0].rule, "name/length");
assert.equal(check("Blink := TRUE;", [{ name: "Blink", type: "BOOL" }]).issues[0].rule, "name/reserved");
assert.equal(lintPouWrite(bundle, { name: "TON", body: "" }, { library }).ok, false, "POU named like a library block");

// --- initial values
assert.equal(checkInitialValue("INT", "40000"), "40000 does not fit in INT (-32768..32767)");
assert.equal(checkInitialValue("INT", "-5"), null);
assert.equal(checkInitialValue("TIME", "T#2s"), null);
assert.match(checkInitialValue("TIME", "2000"), /TIME literal/);
assert.equal(checkInitialValue("BOOL", "TRUE"), null);
assert.match(checkInitialValue("BOOL", "yes"), /BOOL/);

// --- create variables / data types
{
  const env = { bundle, library, dataTypes: [{ name: "ST_Pump", class: "structure", user: true, fields: [{ name: "Run", type: "BOOL" }] }] };
  assert.equal(lintCreateVariables(env, [{ name: "G_Run", type: "BOOL" }]).issues[0].rule, "name/duplicate");
  assert.equal(lintCreateVariables(env, [{ name: "G_New", type: "ST_Pump" }]).ok, true);
  assert.equal(lintCreateVariables(env, [{ name: "G_New", type: "NoSuchType" }]).issues[0].rule, "type/unknown");
  assert.equal(lintCreateVariables(env, [{ name: "x", type: "BOOL", pou: "Nope" }]).issues[0].rule, "pou/unknown");
  assert.equal(lintCreateDataType(env, { kind: "struct", name: "ST_Empty", fields: [] }).issues[0].rule, "type/empty-struct");
  assert.equal(lintCreateDataType(env, { kind: "struct", name: "ST_V", fields: [{ name: "A", type: "BOOL" }, { name: "a", type: "INT" }] }).issues[0].rule, "name/duplicate");
  assert.equal(lintCreateDataType(env, { kind: "array", name: "A_X", type: "INT", dimensions: [[10, 1]] }).issues[0].rule, "type/array-bounds");
  assert.equal(lintCreateDataType(env, { kind: "struct", name: "ST_Pump", fields: [{ name: "A", type: "BOOL" }] }).issues[0].rule, "name/duplicate");
}

// --- whole project: struct member read but never written
{
  const b = {
    name: "T", globals: [g("Pump", "ST_Pump"), g("Out", "BOOL")],
    pous: [{ name: "Main", type: "program", language: "ST", order: 1, source: "PROGRAM Main\nOut := Pump.Run;\nEND_PROGRAM", vars: [] }],
  };
  const r = lintProject({ bundle: b, library, dataTypes: [{ name: "ST_Pump", class: "structure", user: true, fields: [{ name: "Run", type: "BOOL" }] }] });
  assert.ok(r.issues.some((i) => i.rule === "init/struct-member" && /Pump\.Run/.test(i.msg)), JSON.stringify(r.issues));
}

// --- bit access on integers (FC_Washer's LD uses Active_Bay_Mask.0) and structure members
{
  const b = {
    name: "T", globals: [g("Mask", "DINT"), g("B0", "BOOL"), g("Pump", "ST_Pump"), g("Spd", "REAL")],
    pous: [{ name: "Main", type: "program", language: "ST", order: 1, vars: [],
      source: "PROGRAM Main\nMask.3 := TRUE;\nB0 := Mask.3;\nPump.Run := B0;\nSpd := Pump.Speed;\nEND_PROGRAM" }],
  };
  const dataTypes = [{ name: "ST_Pump", class: "structure", user: true, fields: [{ name: "Run", type: "BOOL" }, { name: "Speed", type: "REAL" }] }];
  const r = lintProject({ bundle: b, library, dataTypes });
  assert.equal(r.errors, 0, JSON.stringify(r.issues));
  const bad = lintProject({ bundle: { ...b, pous: [{ ...b.pous[0], source: "PROGRAM Main\nSpd := Pump.Run;\nB0 := Pump.Nope;\nEND_PROGRAM" }] }, library, dataTypes });
  assert.deepEqual(bad.issues.filter((i) => i.level === "error").map((i) => i.line), [1, 2], JSON.stringify(bad.issues));
  const plc = createPlc({ name: "T", globals: [g("Mask", "DINT"), g("B0", "BOOL")], pous: [{ name: "Main", type: "program", language: "ST", order: 1, vars: [], source: "PROGRAM Main\nMask.3 := TRUE;\nB0 := Mask.3;\nEND_PROGRAM" }] });
  plc.scan();
  assert.equal(plc.get("Mask"), 8);
  assert.equal(plc.get("B0"), true);
}

// --- strict mode is opt-in: the simulator stays lenient (REAL := 1 is only a warning there)
{
  const b = { name: "T", globals: [g("R", "REAL")], pous: [{ name: "Main", type: "program", language: "ST", order: 1, source: "PROGRAM Main\nR := 1;\nEND_PROGRAM", vars: [] }] };
  assert.ok(!createPlc(b).diagnostics.some((d) => d.level === "error"));
  assert.ok(createPlc(b, { strict: true }).diagnostics.some((d) => d.level === "error"));
}

// --- HMI: off-screen for the terminal, duplicate names (4002), duplicate state values (4053), unknown tags, PLC address
{
  const summary = {
    platform: { type: "2711R-T7T" },
    tags: [{ name: "Lvl", controller: "PLC-1", address: "G_Lvl" }, { name: "Bad", controller: "PLC-1", address: "Nope" }],
    screens: [
      { name: "Main", kind: "screen", number: 1, objects: [
        { name: "OV_Title", left: 0, top: 0, width: 200, height: 40 },
        { name: "OV_Bar", left: 700, top: 400, width: 200, height: 100, tags: { "Read Tag": "Lvl" } }, // T7T = 800x480
        { name: "OV_State", left: 10, top: 50, width: 50, height: 50, states: [{ value: "0" }, { value: "0" }], tags: { "Write Tag": "Ghost" } },
      ] },
      { name: "Second", kind: "screen", number: 1, objects: [{ name: "OV_Title", left: 0, top: 0, width: 10, height: 10 }] },
    ],
  };
  const rules = lintHmi(summary, { plcNames: new Set(["g_lvl"]) }).map((i) => i.rule).sort();
  assert.deepEqual(rules, ["hmi/duplicate-name", "hmi/off-screen", "hmi/plc-address", "hmi/screen-number", "hmi/state-values", "hmi/unknown-tag"]);
}

// --- CCW build output (captured from a real CCW 22 build)
{
  const text = `------ Build started: Project : Controller ------
Checking database...
Compiling for M850E48QWBXX_22
INPUTS
INPUTS(75,0): Error 0073-0000: LIMIT:invalid parameter of function or function block
INPUTS(75,0): Error 0016-0000: =:must precede a REAL expression
    2 error(s), 0 warning(s)
P20(1,0): Error 0060-0000: PX:undeclared identifier
MICRO850:    3 error(s), 0 warning(s)
Controller(0,0): Error : Error(s) found during Build. See Output window for details.
------ Build End ------
========== Build: 0 succeeded, 1 failed, 0 up-to-date, 0 skipped ==========`;
  const r = parseBuildOutput(text);
  assert.equal(r.succeeded, false);
  assert.equal(r.errors, 3);
  assert.deepEqual(r.messages[0], { level: "error", pou: "INPUTS", line: 75, column: 0, code: "0073-0000", msg: "LIMIT:invalid parameter of function or function block" });
  assert.deepEqual(r.summary, { succeeded: 0, failed: 1, upToDate: 0, skipped: 0 });
  const reserved = parseBuildOutput("Checking database...\nIn the 1:Micro850 resource, the (Blink) name corresponds to a reserved word.\n========== Build: 0 succeeded, 1 failed, 0 up-to-date, 0 skipped ==========");
  assert.equal(reserved.messages[0].name, "Blink");
  assert.equal(reserved.errors, 1);
  const okBuild = parseBuildOutput("MICRO850:    0 error(s), 0 warning(s)\n========== Build: 1 succeeded, 0 failed, 0 up-to-date, 0 skipped ==========");
  assert.equal(okBuild.succeeded, true);
  assert.equal(okBuild.errors, 0);
}

console.log("lint tests passed");
