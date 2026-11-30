// Unit tests for the virtual PanelView (sim/hmi.mjs) and the shared renderer (hmi-editor/render.mjs).
// No CCW project needed: a tiny PLC program + a hand-built HMI model.
import assert from "node:assert/strict";
import { createPlc } from "../sim/runtime.mjs";
import { createPanel, checkPanel, objectBindings } from "../sim/hmi.mjs";
import { renderObject, formatNumber, embedded } from "../hmi-editor/render.mjs";

const g = (name, type) => ({ name, type, kind: "variable", retain: false, initialValue: null });
const bundle = {
  name: "T",
  globals: [g("HMI_Start", "BOOL"), g("Running", "BOOL"), g("Mode_Req", "INT"), g("Mode", "INT"), g("Level", "REAL"), g("SP", "REAL"), g("Alm", "BOOL"), g("Starts", "INT"), g("Unused", "BOOL")],
  pous: [{ name: "Main", type: "program", language: "ST", order: 1, vars: [{ name: "Edge", type: "R_TRIG", dir: "local", initialValue: null }], source: `PROGRAM Main
    Edge(CLK := HMI_Start);
    IF Edge.Q THEN Starts := Starts + 1; Running := TRUE; END_IF;
    Mode := Mode_Req;
    Alm := Level > SP;
  END_PROGRAM` }],
};
const ext = (name, vt, address = name) => ({ name, kind: "external", props: { "Tag Name": name, Address: address, "Data Type": String(vt) } });
const obj = (type, props, states = []) => ({ id: props.Name, type, exact: true, props: { Left: "0", Top: "0", Width: "100", Height: "40", ...props }, states });
const st = (Value, Text) => ({ Value: String(Value), Text, Color: "255" });
const err = { Value: "", Text: "no data", Color: "0" };

const start = obj("MomentaryPushButton", { Name: "Start", "Write Tag": "HMI_Start", "Indicator Tag": "Running" }, [st(0, "Start"), st(1, "Running"), err]);
const mode = obj("MultistatePushButton", { Name: "ModeBtn", "Write Tag": "Mode_Req", "Indicator Tag": "Mode" }, [st(0, "OFF"), st(1, "MAN"), st(2, "AUTO"), err]);
const lamp = obj("MultistateIndicator", { Name: "Lamp", "Read Tag": "Mode" }, [st(0, "off"), st(2, "auto"), err]);
const entry = obj("NumericEntry", { Name: "SpEntry", "Write Tag": "SP", "Indicator Tag": "SP", "Minimum Value": "10", "Maximum Value": "90", "Number of Decimal Places": "1" });
const level = obj("NumericDisplay", { Name: "Lvl", "Read Tag": "Level", "Number of Digits": "5", "Number of Decimal Places": "1" });
const bar = obj("BarGraph", { Name: "Bar", "Read Tag": "Level", "Minimum Value": "0", "Maximum Value": "100", "Foreground Color": "255", Height: "200" });
const hint = obj("Text", { Name: "Hint", Text: "Level /*N:5 Level NOFILL DP:1*/ %", "Visibility Tag": "Running" });
const nav = obj("GotoScreen", { Name: "Nav2", Screen: "2", Text: "Second" });
const toggle = obj("MaintainedPushButton", { Name: "Tog", "Write Tag": "MemBit" }, [st(0, "off"), st(1, "on"), err]);
const model = {
  platform: { type: "2711R-T10T", width: 800, height: 600 },
  tags: [ext("HMI_Start", 11), ext("Running", 11), ext("Mode_Req", 2), ext("Mode", 2), ext("Level", 4), ext("SP", 4), ext("Alm", 11), { name: "MemBit", kind: "memory", props: { "Tag Name": "MemBit", "Data Type": "11" } }],
  alarms: [{ Trigger: "Alm", Message: "Level high", "Alarm Type": "ALARM_BIT", Value: "1", Ack: "False", Display: "True" }],
  screens: [
    { id: "s1", name: "Main", kind: "screen", props: { "Screen Number": "1" }, objects: [start, mode, lamp, entry, level, bar, hint, nav, toggle] },
    { id: "s2", name: "Second", kind: "screen", props: { "Screen Number": "2" }, objects: [] },
    { id: "b", name: "Alarm Banner", kind: "alarm banner", props: { "Use Alarm Colors": "True" }, objects: [obj("Close", { Name: "BClose", Text: "Close" })] },
  ],
};

const plc = createPlc(bundle, { scanMs: 10 });
const scan = (n = 1) => { for (let i = 0; i < n; i++) { plc.scan(); pv.tick(); } };
const pv = createPanel(model, plc, { clock: () => String(plc.now) });
plc.set("SP", 50);
scan();

// --- reads go through the HMI tag database; unknown tags are undefined
assert.equal(pv.read("Mode"), 0);
assert.equal(pv.read("NoSuchTag"), undefined);
assert.equal(pv.screen.name, "Main", "starts on the lowest screen number");

// --- momentary button: on for at least the hold time even when the touch is shorter than a scan
pv.press(start); pv.release(start);
assert.equal(plc.get("HMI_Start"), true, "still on right after a very short press");
scan(5);
assert.equal(plc.get("Starts"), 1, "PLC saw the press once");
assert.equal(plc.get("HMI_Start"), true, "held for the minimum hold time");
scan(30);
assert.equal(plc.get("HMI_Start"), false, "released after the hold time");
assert.equal(pv.stateIndex(start), 1, "indicator tag picks the 'Running' state");
pv.press(start); scan(40);
assert.equal(plc.get("HMI_Start"), true, "stays on while the finger is down");
pv.release(start); scan();
assert.equal(plc.get("HMI_Start"), false);
assert.equal(plc.get("Starts"), 2);

// --- multistate button cycles through its state values; indicator falls back to the error state
pv.press(mode); scan();
assert.equal(plc.get("Mode"), 1);
assert.equal(pv.stateIndex(lamp), 2, "value 1 has no state on the lamp -> error state");
pv.press(mode); scan();
assert.equal(plc.get("Mode"), 2);
assert.equal(pv.stateIndex(lamp), 1);
pv.press(mode); scan();
assert.equal(plc.get("Mode"), 0, "wraps around");

// --- maintained button on a memory tag toggles
pv.press(toggle); assert.equal(pv.read("MemBit"), 1);
pv.press(toggle); assert.equal(pv.read("MemBit"), 0);

// --- numeric entry: range enforced like the terminal's keypad
const r = pv.press(entry);
assert.deepEqual([r.entry.min, r.entry.max, r.entry.tag], [10, 90, "SP"]);
assert.match(pv.enter(entry, "95"), /maximum/);
assert.match(pv.enter(entry, "abc"), /not a number/);
assert.equal(pv.enter(entry, "65.5"), null);
assert.equal(plc.get("SP"), 65.5);

// --- visibility tag, goto screen
assert.equal(pv.visible(hint), true, "Running is TRUE");
assert.equal(pv.visible(nav), true, "no visibility tag = always visible");
pv.press(nav);
assert.equal(pv.screen.name, "Second");
assert.equal(pv.goto(9), false, "unknown screen number is ignored");
pv.gotoName("Main");

// --- alarms: banner opens on trigger, list keeps history, Close hides the banner
plc.set("Level", 80); scan();
assert.equal(pv.bannerOpen, true);
assert.deepEqual(pv.alarmRows().map((a) => [a.text, a.active]), [["Level high", true]]);
assert.equal(pv.read("$SysAlarmMsg"), "Level high");
pv.press(model.screens[2].objects[0]);
assert.equal(pv.bannerOpen, false);
plc.set("Level", 20); scan();
assert.equal(pv.alarmRows()[0].active, false, "cleared alarms stay in the list as history");

// --- renderer: live values replace the editor placeholders
const ctx = { imgUrl: (n) => `/img/${n}`, stateIndex: (o) => pv.stateIndex(o), value: (t) => pv.read(t), alarms: pv.alarmRows() };
assert.match(renderObject(level, ctx), />20\.0</);
assert.match(renderObject(bar, ctx), /height:20\.0%/);
assert.match(renderObject(hint, ctx), /Level 20\.0 %/);
assert.match(renderObject(mode, ctx), />OFF</);
assert.match(renderObject(level, { ...ctx, value: undefined }), />888\.8</, "editor preview keeps placeholders");
assert.match(renderObject(hint, { ...ctx, value: undefined }), /«Level»/);
assert.equal(formatNumber(1234.5, 3, 0), "***", "does not fit the field");
assert.equal(formatNumber(undefined), "----");
assert.equal(embedded("<b>", null), "&lt;b&gt;", "text is escaped");

// --- static panel check
assert.deepEqual(objectBindings(hint).map(([, t]) => t).sort(), ["Level", "Running"]);
const src = bundle.pous.map((p) => p.source).join("\n");
assert.deepEqual(checkPanel(model, plc, src), [], "clean model has no issues");
const bad = structuredClone(model);
bad.tags.push(ext("Ghost", 11, "Not_In_PLC"), ext("Unused", 11), ext("Level2", 11, "Level"));
bad.screens[0].objects.push(
  obj("MomentaryPushButton", { Name: "Dead", "Write Tag": "Unused" }, [st(0, "a"), st(1, "b"), err]),
  obj("MultistateIndicator", { Name: "Dup", "Read Tag": "Typo" }, [st(1, "a"), st(1, "b"), err]),
  obj("GotoScreen", { Name: "Nowhere", Screen: "7" }));
const msgs = checkPanel(bad, plc, src).map((i) => `${i.level}:${i.msg}`).join("\n");
assert.match(msgs, /error:address 'Not_In_PLC' is not a PLC global/);
assert.match(msgs, /warning:HMI data type BOOL but the PLC variable is REAL/);
assert.match(msgs, /warning:writes 'Unused', which no PLC program uses/);
assert.match(msgs, /error:Read Tag 'Typo' is not an HMI tag/);
assert.match(msgs, /error:states share a Value/);
assert.match(msgs, /error:goes to screen 7/);

// --- reset
pv.reset();
assert.equal(pv.alarmRows().length, 0);

console.log("sim-hmi tests passed");
