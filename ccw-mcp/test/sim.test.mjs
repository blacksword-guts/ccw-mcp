// Unit tests for the virtual staging simulator (sim/st.mjs, sim/runtime.mjs) - no CCW project needed.
import assert from "node:assert/strict";
import { parseTime, tokenize, coerce, parse } from "../sim/st.mjs";
import { createPlc } from "../sim/runtime.mjs";

// --- literals / coercion
assert.equal(parseTime("1h2m3s4ms"), 3723004);
assert.equal(parseTime("500ms"), 500);
assert.equal(parseTime("1.5s"), 1500);
assert.equal(tokenize("16#FF")[0].v, 255);
assert.equal(coerce("INT", 32768), -32768, "INT wraps like the PLC");
assert.equal(coerce("BOOL", 2), true);
assert.throws(() => parse("IF a THEN b := 1;"), /END_IF/);

// --- helpers to build a bundle
const g = (name, type, extra = {}) => ({ name, type, kind: "variable", retain: false, initialValue: null, ...extra });
const prog = (name, order, body, vars = []) => ({ name, type: "program", language: "ST", order, source: `PROGRAM ${name}\n${body}\nEND_PROGRAM`, vars });
const local = (name, type, initialValue = null) => ({ name, type, dir: "local", initialValue });

// --- ST: IF / CASE / timers / edge / integer maths / functions
{
  const bundle = {
    name: "T",
    globals: [g("Start", "BOOL"), g("Step", "INT"), g("Out", "BOOL"), g("Count", "INT"), g("Half", "INT"), g("R", "REAL"), g("Lim", "REAL"), g("Big", "INT"), g("Done", "BOOL"), g("Et", "TIME")],
    pous: [prog("Main", 1, `
      Edge(CLK := Start);
      IF Edge.Q THEN Count := Count + 1; END_IF;
      Half := 7 / 2;
      R := ANY_TO_REAL(Count) * 0.5;
      Lim := LIMIT(0.0, R * 100.0, 10.0);
      Big := ANY_TO_INT(R);
      Tmr(IN := (Step = 10), PT := T#100ms);
      Et := Tmr.ET;
      CASE Step OF
        0: IF Start THEN Step := 10; END_IF;
        10: Out := TRUE;
            IF Tmr.Q THEN Step := 20; END_IF;
        20..29: Out := FALSE; Done := TRUE;
      ELSE
        Step := 999;
      END_CASE;`, [local("Edge", "R_TRIG"), local("Tmr", "TON")])],
  };
  const plc = createPlc(bundle, { scanMs: 10 });
  assert.deepEqual(plc.diagnostics, [], JSON.stringify(plc.diagnostics));
  plc.scan();
  assert.equal(plc.get("Half"), 3, "INT division truncates");
  plc.set("Start", true); plc.scan();
  assert.equal(plc.get("Count"), 1); assert.equal(plc.get("Step"), 10);
  plc.scan(); plc.scan();
  assert.equal(plc.get("Count"), 1, "R_TRIG fires once");
  assert.equal(plc.get("Out"), true);
  for (let i = 0; i < 10; i++) plc.scan();
  assert.equal(plc.get("Step"), 20, "TON done after 100 ms");
  plc.scan();
  assert.equal(plc.get("Done"), true, "CASE range label");
  assert.equal(plc.get("Lim"), 10, "LIMIT clamps");
  assert.equal(plc.get("Main.Tmr").Q, false, "timer resets when IN drops");
}

// --- user function block with an internal timer, called twice
{
  const fb = {
    name: "FB_Delay", type: "function_block", language: "ST", order: 1,
    source: "FUNCTION_BLOCK FB_Delay\nT(IN := Go, PT := Time1);\nDone := T.Q;\nEND_FUNCTION_BLOCK",
    vars: [{ name: "Go", type: "BOOL", dir: "in" }, { name: "Time1", type: "TIME", dir: "in" }, { name: "Done", type: "BOOL", dir: "out" }, { name: "T", type: "TON", dir: "local" }],
  };
  const bundle = {
    name: "FB", globals: [g("A", "BOOL"), g("B", "BOOL"), g("DA", "BOOL"), g("DB", "BOOL")],
    pous: [fb, prog("Main", 1, "X(Go := A, Time1 := T#50ms);\nY(Go := B, Time1 := T#20ms);\nDA := X.Done;\nY(Go := B, Time1 := T#20ms, Done => DB);", [local("X", "FB_Delay"), local("Y", "FB_Delay")])],
  };
  const plc = createPlc(bundle, { scanMs: 10 });
  assert.deepEqual(plc.diagnostics, []);
  plc.set("A", true); plc.set("B", true);
  for (let i = 0; i < 3; i++) plc.scan();
  assert.equal(plc.get("DB"), true, "instance Y done after 20 ms (and => output works)");
  assert.equal(plc.get("DA"), false, "instance X has its own timer");
  for (let i = 0; i < 4; i++) plc.scan();
  assert.equal(plc.get("DA"), true);
}

// --- ladder: branch, XIO, OTS/OTR, TON block
{
  const ld = (name, order, rungs) => ({ name, type: "program", language: "LD", order, source: `PROGRAM ${name}\n#info= QLD\nBOF\n${rungs}\nEOF\n#end_info\nEND_PROGRAM`, vars: [local("RunTimer", "TON")] });
  const rungs = [
    "SOR  [0,1] (**) (**)  BST  XIC  [1,0] (*Start_PB*) (**)  NXB  XIC  [1,1] (*Motor*) (**)  BND  XIO  [2,0] (*Stop_PB*) (**)  OTE  [3,0] (*Motor*) (**)",
    "EOR [4,0]",
    "SOR  [0,4] (**) (**)  XIC  [1,0] (*Motor*) (**)  FB  [2,0] (*TON*) (*RunTimer*) ( (*IN:IN*)(**) (**)  , (*PT:PT*)(*T#30ms*) (**) ; (*Q:Q*)(**) (**)  , (*ET:ET*)(*Run_ET*) (**) )  OTS  [3,0] (*Latched*) (**)",
    "EOR [4,0]",
    "SOR  [0,8] (**) (**)  XIC  [1,0] (*Reset*) (**)  OTR  [2,0] (*Latched*) (**)",
    "EOR [3,0]",
  ].join("\n");
  const bundle = { name: "LD", globals: [g("Start_PB", "BOOL"), g("Stop_PB", "BOOL"), g("Motor", "BOOL"), g("Latched", "BOOL"), g("Reset", "BOOL"), g("Run_ET", "TIME")], pous: [ld("Rungs", 1, rungs)] };
  const plc = createPlc(bundle, { scanMs: 10 });
  assert.deepEqual(plc.diagnostics, [], JSON.stringify(plc.diagnostics));
  plc.set("Start_PB", true); plc.scan(); plc.set("Start_PB", false); plc.scan();
  assert.equal(plc.get("Motor"), true, "seal-in branch holds");
  for (let i = 0; i < 4; i++) plc.scan();
  assert.equal(plc.get("Latched"), true, "TON in LD drives the rung");
  assert.ok(plc.get("Run_ET") >= 30);
  plc.set("Stop_PB", true); plc.scan();
  assert.equal(plc.get("Motor"), false);
  assert.equal(plc.get("Latched"), true, "OTS stays latched");
  plc.set("Reset", true); plc.scan();
  assert.equal(plc.get("Latched"), false, "OTR unlatches");
}

// --- diagnostics catch likely build errors
{
  const bundle = { name: "D", globals: [g("I", "INT"), g("R", "REAL"), g("B", "BOOL")], pous: [prog("Bad", 1, "I := R;\nB := Missing;\nIF I THEN B := TRUE; END_IF;\nR := LIMIT(1.0, R);")] };
  const plc = createPlc(bundle);
  const msgs = plc.diagnostics.map((d) => d.msg).join("\n");
  assert.match(msgs, /type mismatch, REAL assigned to INT/);
  assert.match(msgs, /unknown variable Missing/);
  assert.match(msgs, /condition must be BOOL/);
  assert.match(msgs, /LIMIT takes 3 arguments/);
}

// --- runtime fault does not hang: infinite WHILE trips the watchdog
{
  const bundle = { name: "W", globals: [g("B", "BOOL")], pous: [prog("Loop", 1, "WHILE TRUE DO B := NOT B; END_WHILE;")] };
  const plc = createPlc(bundle);
  assert.equal(plc.scan(), false);
  assert.match(plc.fault.msg, /watchdog/);
}

console.log("sim.test.mjs: all assertions passed");
