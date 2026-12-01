// Unit tests for src/checkout.mjs (I/O checkout sheet) with a synthetic project: no CCW, no solution needed.
import assert from "node:assert/strict";
import { parseStf } from "../src/ladder.mjs";
import { buildCheckout, mapIoToTags, defaultTerminal, moduleOf, toCsv, toMarkdown, parseCsv, parseTerminalsCsv, hmiIndicators } from "../src/checkout.mjs";

const io = (name, wiring, direction, ioSlot, ioChannel, extra = {}) => ({ name, wiring, direction, ioSlot, ioChannel, type: "BOOL", kind: "io", alias: null, comment: null, ...extra });
const ioPoints = [
  io("_IO_EM_DI_00", "%IX0.1.0", "input", 0, 0),
  io("_IO_EM_DI_01", "%IX0.1.1", "input", 0, 1),
  io("_IO_EM_DI_02", "%IX0.1.2", "input", 0, 2, { alias: "PB_Start" }),
  io("_IO_EM_DI_03", "%IX0.1.3", "input", 0, 3), // unused -> spare
  io("_IO_EM_DI_04", "%IX0.1.4", "input", 0, 4), // LD copy rung
  io("_IO_EM_DO_00", "%QX0.0.0", "output", 0, 0),
  io("_IO_EM_DO_01", "%QX0.0.1", "output", 0, 1), // := FALSE (* spare *)
  io("_IO_X1_AI_00", "%IW201.1.0", "input", 201, 0, { type: "INT" }),
  io("_IO_X1_ST_00", "%IW201.1.4", "input", 201, 4, { type: "WORD" }), // module status word
  io("_IO_X2_AO_00", "%QW202.0.0", "output", 202, 0, { type: "INT" }),
  io("_IO_P2_DO_00", "%QX102.0.0", "output", 102, 0),
];
const g = (name, type = "BOOL", comment = null) => ({ name, type, scope: "global", kind: "variable", comment });
const globals = [g("DI_EStop"), g("DI_Door_Closed", "BOOL", "door switch"), g("PB_Start"), g("DI_Guard"), g("DO_Valve_SV1"), g("DO_Horn"),
  g("AI_Level_mA", "REAL"), g("AI_Level_Pct", "REAL"), g("AO_Speed_Pct", "REAL"), g("CFG_AO_Full", "REAL")];

const inputsSt = `PROGRAM Inputs
(* _IO_EM_DI_03 spare - mentioned only in a comment *)
DI_EStop := _IO_EM_DI_00;   (* SR1 E-stop relay *)
DI_Door_Closed := _IO_EM_DI_01;
AI_Level_mA := 4.0 + 16.0 * ANY_TO_REAL(_IO_X1_AI_00) / 20000.0;
AI_Level_Pct := (AI_Level_mA - 4.0) * 6.25;
END_PROGRAM`;
const outputsSt = `PROGRAM Outputs
_IO_EM_DO_00 := DO_Valve_SV1;     (* SV1 fill valve *)
_IO_EM_DO_01 := FALSE;            (* spare *)
_IO_X2_AO_00 := ANY_TO_INT(AO_Speed_Pct * CFG_AO_Full / 100.0);
_IO_P2_DO_00 := DO_Horn;
END_PROGRAM`;
const st = (body) => ({ format: "ST", body });
const ld = parseStf(["PROGRAM Guard", "#info= QLD", "BOF", "",
  "SOR  [0,1] (**) (**)  XIC  [1,0] (*_IO_EM_DI_04*) (**)  OTE  [2,0] (*DI_Guard*) (**)", "EOR [3,0]", "",
  "SOR  [0,3] (**) (**)  XIC  [1,0] (*DI_Guard*) (**)  XIO  [2,0] (*DI_EStop*) (**)  OTE  [3,0] (*DO_Horn*) (**)", "EOR [4,0]",
  "EOF", "#end_info", "END_PROGRAM"].join("\r\n"));
const pous = [{ name: "Inputs", parsed: st(inputsSt) }, { name: "Outputs", parsed: st(outputsSt) }, { name: "Guard", parsed: ld }];

const hmi = {
  tags: [{ name: "Level", address: "AI_Level_Pct" }, { name: "Valve", address: "DO_Valve_SV1" }, { name: "Start", address: "PB_Start" }],
  screens: [
    { name: "Overview", number: 1, objects: [
      { name: "OV_Level", type: "BarGraph", tags: { "Read Tag": "Level" } },
      { name: "OV_Valve", type: "MultistateIndicator", tags: { "Indicator Tag": "Valve" } },
      { name: "OV_Unrelated", type: "Text" },
    ] },
    { name: "Manual", number: 2, objects: [{ name: "MN_Valve", type: "MaintainedPushButton|MultistatePushButton", tags: { "Write Tag": "Valve" } }] },
  ],
};

// --- terminals and modules
assert.equal(defaultTerminal(ioPoints[0]), "I-00");
assert.equal(defaultTerminal(ioPoints[5]), "O-00");
assert.equal(defaultTerminal(ioPoints[7]), "X1 CH0");
assert.equal(defaultTerminal(ioPoints[10]), "P2 CH0");
assert.equal(moduleOf(ioPoints[7]), "Expansion 1");
assert.equal(moduleOf(ioPoints[10]), "Plug-in 2");

// --- I/O -> tag mapping
const map = mapIoToTags({ ioPoints, globals, pous });
assert.deepEqual(map.get("_io_em_di_00").tags, ["DI_EStop"]);
assert.equal(map.get("_io_em_di_00").comment, "SR1 E-stop relay");
assert.deepEqual(map.get("_io_em_di_02").tags, ["PB_Start"], "alias");
assert.deepEqual(map.get("_io_em_di_03").tags, [], "comment-only mention is not a mapping");
assert.deepEqual(map.get("_io_em_di_04").tags, ["DI_Guard"], "LD copy rung");
assert.match(map.get("_io_em_di_04").via[0], /Guard rung/);
assert.equal(map.get("_io_em_do_01").spare, true);
assert.deepEqual(map.get("_io_x1_ai_00").tags, ["AI_Level_mA"]);
assert.deepEqual(map.get("_io_x1_ai_00").derived, ["AI_Level_Pct"], "analog input follows one hop to the engineering-unit tag");
assert.deepEqual(map.get("_io_x2_ao_00").tags, ["AO_Speed_Pct"]);
assert.deepEqual(map.get("_io_x2_ao_00").scaling, ["CFG_AO_Full"], "CFG_ scaling tags kept apart");

// --- HMI indicators
const ind = hmiIndicators(hmi, ["DO_Valve_SV1"]);
assert.deepEqual(ind.map((i) => [i.screen, i.object, i.type, i.access]), [["Overview", "OV_Valve", "MultistateIndicator", "read"], ["Manual", "MN_Valve", "MaintainedPushButton", "write"]]);
assert.deepEqual(hmiIndicators(null, ["X"]), []);

// --- the sheet
const sheet = buildCheckout({ solution: { name: "Demo" }, controller: { catalog: "Micro850", ip: "192.168.1.10" }, ioPoints, globals, pous, hmi,
  terminals: { _IO_EM_DI_00: "X1:1", "%QX0.0.0": { terminal: "X2:5", wire: "W105", device: "SV1 fill valve solenoid" }, _IO_NOPE: "X9:9" }, generated: "2026-11-30T10:00:00Z" });
const row = (p) => sheet.rows.find((r) => r.point === p);
assert.equal(sheet.summary.points, 11);
assert.equal(sheet.summary.statusWords, 1);
assert.equal(sheet.summary.spares, 2, "DI_03 (unused) and DO_01 (:= FALSE spare)");
assert.equal(sheet.rows.length, 8);
assert.ok(!row("_IO_X1_ST_00") && !row("_IO_EM_DI_03") && !row("_IO_EM_DO_01"));
assert.equal(row("_IO_EM_DI_00").terminal, "X1:1");
assert.equal(row("_IO_EM_DI_00").terminalSource, "override");
assert.equal(row("_IO_EM_DO_00").terminal, "X2:5", "override keyed by address");
assert.equal(row("_IO_EM_DO_00").wire, "W105");
assert.equal(row("_IO_EM_DO_00").description, "SV1 fill valve solenoid");
assert.equal(row("_IO_EM_DI_01").description, "door switch", "falls back to the tag's comment");
assert.equal(row("_IO_EM_DO_00").hmi.length, 2);
assert.deepEqual(row("_IO_X1_AI_00").hmi.map((h) => h.object), ["OV_Level"], "HMI found through the derived tag");
assert.deepEqual(row("_IO_EM_DI_02").hmi, [], "HMI tag without screen objects");
assert.match(row("_IO_X1_AI_00").action, /4 \/ 12 \/ 20 mA/);
assert.match(row("_IO_EM_DO_00").action, /force _IO_EM_DO_00/);
assert.ok(sheet.warnings.some((w) => /_io_nope/.test(w)), "unknown override reported");
assert.ok(sheet.warnings.some((w) => /plug-in\/expansion/.test(w)));
// rows grouped by module (slot), inputs before outputs, digital before analog
assert.deepEqual(sheet.rows.map((r) => r.point), ["_IO_EM_DI_00", "_IO_EM_DI_01", "_IO_EM_DI_02", "_IO_EM_DI_04", "_IO_EM_DO_00", "_IO_P2_DO_00", "_IO_X1_AI_00", "_IO_X2_AO_00"]);

const withSpares = buildCheckout({ ioPoints, globals, pous, includeSpares: true });
assert.equal(withSpares.rows.length, 10);
assert.equal(withSpares.rows.find((r) => r.point === "_IO_EM_DO_01").spare, true);
assert.equal(withSpares.hmiIncluded, false);

// --- CSV
const csv = toCsv(sheet);
assert.ok(csv.startsWith("﻿Module,Terminal,Wire,Address"));
const parsed = parseCsv(csv);
assert.equal(parsed.length, 1 + sheet.rows.length);
assert.equal(parsed[0].length, 16);
assert.ok(parsed.every((r) => r.length === 16), "every row has every column (quoted commas)");
const ai = parsed.find((r) => r[4] === "_IO_X1_AI_00");
assert.equal(ai[7], "AI_Level_mA -> AI_Level_Pct");
assert.equal(parsed.find((r) => r[4] === "_IO_EM_DO_00")[9], "Overview: OV_Valve (MultistateIndicator); Manual: MN_Valve (MaintainedPushButton, write)");
const evil = toCsv({ rows: [{ ...sheet.rows[0], description: "=HYPERLINK(\"x\")", tags: [], derived: [], hmi: [] }] });
assert.match(evil, /"'=HYPERLINK\(""x""\)"/, "formula injection neutralised");

// --- Markdown
const md = toMarkdown(sheet);
assert.match(md, /^# Demo - Electrical I\/O Checkout/);
assert.match(md, /Micro850 @ 192\.168\.1\.10/);
assert.match(md, /## Embedded\n/);
assert.match(md, /## Expansion 1\n/);
assert.match(md, /\| ☐ \| \*\*X2:5\*\* \| W105 \|/);
assert.match(md, /`AI_Level_mA` → `AI_Level_Pct`/);
assert.match(md, /## Sign-off/);
assert.equal((md.match(/\| ☐ \|/g) ?? []).length, sheet.rows.length);

// --- wiring-list CSV
const terms = parseTerminalsCsv('Point;Terminal;Wire;Device\n_IO_EM_DI_00;X1:1;W100;"E-stop; relay SR1"\n\n%IX0.1.1;X1:2;;\n');
assert.deepEqual(terms._IO_EM_DI_00, { terminal: "X1:1", wire: "W100", device: "E-stop; relay SR1" });
assert.deepEqual(terms["%IX0.1.1"], { terminal: "X1:2", wire: undefined, device: undefined });
assert.throws(() => parseTerminalsCsv("foo,bar\n1,2"), /header/);

console.log("checkout.test.mjs: all assertions passed");
