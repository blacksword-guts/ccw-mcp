// Unit tests for src/vault.mjs with a synthetic project model (no CCW project needed).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseStf } from "../src/ladder.mjs";
import { buildVault, writeVault, GEN_END } from "../src/vault.mjs";

const main = parseStf([
  "PROGRAM Main", "#info= QLD", "BOF", "",
  "(*Run the motor*)", "",
  "SOR  [0,1] (**) (**)  XIC  [1,0] (*Start_Cmd*) (**)  XIO  [2,0] (*_IO_EM_DI_00*) (*DI_Stop*)  FB  [3,0] (*TON*) (*RunTimer*) ( (*IN:IN*)(**) (**)  , (*PT:PT*)(*T#5s*) (**) ; (*Q:Q*)(**) (**)  , (*ET:ET*)(**) (**) )  OTE  [5,0] (*_IO_EM_DO_00*) (*DO_Motor*)",
  "EOR [6,0]", "EOF", "END_PROGRAM",
].join("\r\n"));
const other = parseStf("PROGRAM Other\r\nStart_Cmd := TRUE;\r\nEND_PROGRAM");

const model = {
  solution: { name: "Demo", path: "C:\\x\\Demo.ccwsln" },
  controller: { catalog: "Micro850", ip: "10.0.0.5" },
  pous: [
    { name: "Main", type: "program", language: "LD", order: 1, comment: null, parsed: main, locals: [{ name: "RunTimer", type: "TON" }] },
    { name: "Other", type: "program", language: "ST", order: 2, comment: null, parsed: other, locals: [] },
  ],
  globals: [
    { name: "Start_Cmd", type: "BOOL", kind: "variable", scope: "global" },
    { name: "Spare_Tag", type: "INT", kind: "variable", scope: "global" },
    { name: "_IO_EM_DI_00", alias: "DI_Stop", type: "BOOL", kind: "io", direction: "input", wiring: "%IX0.0.0", comment: "Stop PB" },
    { name: "_IO_EM_DO_00", alias: "DO_Motor", type: "BOOL", kind: "io", direction: "output", wiring: "%QX0.0.0" },
  ],
  hmiTags: [
    { name: "HMI_Start", address: "Start_Cmd", controller: "PLC-1" },
    { name: "HMI_Ghost", address: "Missing_Var", controller: "PLC-1" },
  ],
};

const pages = buildVault(model);
const body = (k) => pages.get(k).body;

assert.ok(pages.has("POUs/Main") && pages.has("IO/_IO_EM_DO_00") && pages.has("Tags/Start_Cmd") && pages.has("Locals/Main.RunTimer") && pages.has("HMI/HMI_Ghost"));
assert.match(body("POUs/Main"), /XIC\(\[\[Start_Cmd\]\]\)/);
assert.match(body("POUs/Main"), /\[\[_IO_EM_DI_00\|_IO_EM_DI_00\{DI_Stop\}\]\]/);
assert.match(body("POUs/Main"), /\[\[Main\.RunTimer\|RunTimer\]\]/);
assert.match(body("POUs/Main"), /## Writes\n\n\[\[_IO_EM_DO_00\]\]/);
// Start_Cmd: read in Main (LD), written in Other (ST)
assert.match(body("Tags/Start_Cmd"), /\[\[Main#Rung 1\\\|Rung 1\]\]/);
assert.equal(pages.get("Tags/Start_Cmd").frontmatter.writers, 1);
assert.equal(pages.get("Tags/Start_Cmd").frontmatter.readers, 1);
assert.match(body("Tags/Start_Cmd"), /## Shown on HMI/);
assert.deepEqual(pages.get("IO/_IO_EM_DI_00").frontmatter.aliases, ["DI_Stop"]);
assert.ok(pages.get("Tags/Spare_Tag").frontmatter.tags.includes("ccw/unused"));
assert.ok(pages.get("HMI/HMI_Ghost").frontmatter.tags.includes("ccw/broken-binding"));
assert.match(body("Index"), /Unused global variables - no logic and no HMI \(1\):\*\* \[\[Spare_Tag\]\]/);
assert.match(body("Index"), /On the HMI but not used by any logic \(0\)/);
assert.match(body("Index"), /missing PLC variables \(1\):\*\* \[\[HMI_Ghost\]\]/);

// Write, add a user note, regenerate: note must survive; user-owned files are never touched.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-vault-"));
let st = writeVault(dir, pages);
assert.equal(st.created, pages.size);
const f = path.join(dir, "Tags", "Start_Cmd.md");
fs.appendFileSync(f, "Checked on site 2026-11-01.\n");
fs.writeFileSync(path.join(dir, "My notes.md"), "mine");
fs.writeFileSync(path.join(dir, "Programs.md"), "user replaced this page");
st = writeVault(dir, buildVault(model));
assert.ok(fs.readFileSync(f, "utf8").endsWith("Checked on site 2026-11-01.\n"));
assert.ok(fs.readFileSync(f, "utf8").includes(GEN_END));
assert.deepEqual(st.skippedUserFiles, ["Programs"]);
assert.equal(fs.readFileSync(path.join(dir, "My notes.md"), "utf8"), "mine");
assert.equal(st.created, 0);

// A variable removed from the project leaves a stale page that is reported, not deleted.
st = writeVault(dir, buildVault({ ...model, globals: model.globals.filter((v) => v.name !== "Spare_Tag") }));
assert.deepEqual(st.stale, [path.join("Tags", "Spare_Tag.md")]);
assert.ok(fs.existsSync(path.join(dir, "Tags", "Spare_Tag.md")));
assert.ok(fs.existsSync(path.join(dir, ".obsidian", "graph.json")));
fs.rmSync(dir, { recursive: true, force: true });

console.log("vault tests: all ok");
