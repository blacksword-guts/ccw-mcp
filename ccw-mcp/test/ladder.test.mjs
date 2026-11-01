// Unit tests for src/ladder.mjs using a synthetic .stf sample (no CCW project needed).
import assert from "node:assert/strict";
import { parseStf, rungToText, references } from "../src/ladder.mjs";

const LD = [
  "FUNCTION_BLOCK Sample",
  "#info= QLD",
  "BOF",
  "",
  "(*Seal-in with stop*)",
  "",
  "SOR  [0,1] (**) (**)  ",
  " BST  XIC  [1,0] (*Start_PB*) (**)",
  "   NXB  XIC  [1,1] (*Motor_Run*) (**)",
  " BND",
  "  XIO  [2,0] (*_IO_EM_DI_00*) (*DI_Stop_PB*)  OTE  [3,0] (*Motor_Run*) (**)",
  "EOR [4,0]",
  "",
  "(**)",
  "",
  "SOR  [0,5] (**) (**)  XIC  [1,0] (*Motor_Run*) (**)  FB  [2,0] (*TON*) (*RunTimer*) ( (*IN:IN*)(**) (**)  , (*PT:PT*)(*T#5s*) (**) ; (*Q:Q*)(**) (**)  , (*ET:ET*)(*Run_ET*) (**) )",
  "EOR [5,0]",
  "",
  "SOR  [0,8] (**) (**)  XIC  [1,0] (*RunTimer.Q*) (**)  OTS  [2,0] (*Alarm*) (**)",
  "EOR [3,0]",
  "EOF",
  "#end_info",
  "#info= ID_MAX",
  "NextId=3",
  "#end_info",
  "END_FUNCTION_BLOCK",
].join("\r\n");

const p = parseStf(LD);
assert.equal(p.kind, "FUNCTION_BLOCK");
assert.equal(p.name, "Sample");
assert.equal(p.format, "LD");
assert.equal(p.rungs.length, 3);
assert.equal(p.rungs[0].comment, "Seal-in with stop");
assert.equal(p.rungs[1].comment, null);
assert.equal(rungToText(p.rungs[0]), "BST XIC(Start_PB) NXB XIC(Motor_Run) BND XIO(_IO_EM_DI_00{DI_Stop_PB}) OTE(Motor_Run)");
assert.equal(rungToText(p.rungs[1]), "XIC(Motor_Run) [TON:RunTimer(PT:=T#5s, ET=>Run_ET)]");
assert.equal(rungToText(p.rungs[2]), "XIC(RunTimer.Q) OTL(Alarm)");

const refs = [...references(p)];
const writes = refs.filter((r) => r.usage.includes("write")).map((r) => r.name);
assert.deepEqual(writes, ["Motor_Run", "Run_ET", "Alarm"]);
assert.ok(refs.some((r) => r.name === "RunTimer" && r.usage.startsWith("FB instance")));

const st = parseStf("PROGRAM Counter\r\nCount := Count + 1;\r\nEND_PROGRAM");
assert.equal(st.format, "ST");
assert.equal(st.body.trim(), "Count := Count + 1;");

console.log("ladder tests: all ok");
