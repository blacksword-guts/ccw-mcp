// Unit tests for src/diff.mjs (project diff) and src/changereport.mjs (MOC report) with synthetic snapshots:
// no CCW, no solution needed.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { diffSeq, diffRungs, diffLines, diffNamed, diffSnapshots, diffToMarkdown, resolveSide, backupTime, namesInChanges, usageOf, rungTokens } from "../src/diff.mjs";
import { buildChangeReport, changeReportToMarkdown, riskFlags } from "../src/changereport.mjs";

// --- sequence diff
const ops = diffSeq(["a", "b", "c", "d"], ["a", "x", "c", "d", "e"]);
assert.deepEqual(ops.map((o) => o.op).join(""), "=-+==+");
assert.deepEqual(diffSeq([], []), []);
assert.equal(diffSeq(["a"], ["a"]).every((o) => o.op === "="), true);

// --- rung tokens keep whole block calls
assert.deepEqual(rungTokens("XIC(A) [TON:T1(IN:=A, PT:=T#5s)] OTE(B)"), ["XIC(A)", "[TON:T1(IN:=A, PT:=T#5s)]", "OTE(B)"]);

// --- rungs: an edited rung is "changed" (with the token delta), an unrelated one added/removed
const R = (text, comment = null) => ({ text, comment, label: null });
const before = [R("XIC(Start) XIO(Stop) OTE(Run)", "motor"), R("XIC(Run) [TON:T1(IN:=Run, PT:=T#5s)]"), R("XIC(Old) OTE(Gone)")];
const after = [R("XIC(Start) XIO(Stop) XIO(EStop) OTE(Run)", "motor"), R("XIC(Run) [TON:T1(IN:=Run, PT:=T#5s)]"), R("XIC(Fault) OTL(Alarm)", "new alarm")];
const rd = diffRungs(before, after);
const changed = rd.find((r) => r.change === "changed");
assert.equal(changed.from.number, 1);
assert.deepEqual(changed.delta, { removed: [], added: ["XIO(EStop)"] });
assert.ok(rd.some((r) => r.change === "removed" && r.from.text === "XIC(Old) OTE(Gone)"));
assert.ok(rd.some((r) => r.change === "added" && r.to.comment === "new alarm"));
assert.equal(rd.length, 3, "unchanged rung 2 not reported");
// comment-only edit
const co = diffRungs([R("XIC(A) OTE(B)", "old")], [R("XIC(A) OTE(B)", "new")]);
assert.equal(co.length, 1);
assert.equal(co[0].commentOnly, true);

// --- ST lines (whitespace-only changes ignored)
const ld = diffLines(["IF A THEN", "  B := 1;", "END_IF;"], ["IF A THEN", "    B := 1;", "  C := 2;", "END_IF;"]);
assert.equal(ld.length, 1);
assert.deepEqual(ld[0], { fromLine: 3, toLine: 3, removed: [], added: ["  C := 2;"] });

// --- named items
const nd = diffNamed([{ name: "A", type: "INT", retain: false }, { name: "B", type: "BOOL" }], [{ name: "a", type: "DINT", retain: false }, { name: "C", type: "BOOL" }], ["type", "retain"]);
assert.deepEqual(nd.changed, [{ name: "a", changes: [{ field: "name", from: "A", to: "a" }, { field: "type", from: "INT", to: "DINT" }] }]);
assert.deepEqual(nd.removed.map((x) => x.name), ["B"]);
assert.deepEqual(nd.added.map((x) => x.name), ["C"]);

// --- whole snapshots
const snap = (over = {}) => ({
  label: "x", path: "x.ccwsln", takenAt: null, backup: null, name: "Demo", controller: {},
  pous: [
    { name: "Main", type: "program", language: "LD", order: 1, comment: null, locals: [], rungs: before },
    { name: "Calc", type: "program", language: "ST", order: 2, comment: null, locals: [{ name: "i", type: "INT" }], lines: ["CFG_Temp_SP := 70.0;", "AO_Valve := 0;"] },
  ],
  globals: [{ name: "Start", type: "BOOL" }, { name: "Run", type: "BOOL" }, { name: "CFG_Temp_SP", type: "REAL", initialValue: "70.0", retain: true }, { name: "AO_Valve", type: "INT" }, { name: "EStop", type: "BOOL" }],
  io: [{ name: "_IO_EM_DO_00", alias: "DO_Run", type: "BOOL", wiring: "%QX0.0.0", comment: null }],
  dataTypes: [], defines: [], config: { "DevicePref.xml": "<a>1</a>" }, hmi: { project: "PVc", hash: "h1", files: [{ file: "App.cha", hash: "h1" }] },
  ...over,
});
const A = snap({ label: "backup 1", backup: "2026-11-30T10-00-00-000Z_x", takenAt: "2026-11-30T10:00:00.000Z" });
const B = snap({
  label: "current",
  pous: [
    { name: "Main", type: "program", language: "LD", order: 2, comment: null, locals: [], rungs: [...after, R("XIC(Run) OTE(_IO_EM_DO_00{DO_Run})")] },
    { name: "Calc", type: "program", language: "ST", order: 1, comment: null, locals: [{ name: "i", type: "DINT" }], lines: ["CFG_Temp_SP := 75.0;", "AO_Valve := 0;"] },
    { name: "New", type: "function_block", language: "ST", order: 1, comment: null, locals: [], lines: ["x := 1;"] },
  ],
  globals: [{ name: "Start", type: "BOOL" }, { name: "Run", type: "BOOL" }, { name: "CFG_Temp_SP", type: "REAL", initialValue: "75.0", retain: false }, { name: "AO_Valve", type: "INT" }, { name: "EStop", type: "BOOL" }],
  io: [{ name: "_IO_EM_DO_00", alias: "DO_Run", type: "BOOL", wiring: "%QX0.0.0", comment: "Motor contactor" }],
  config: { "DevicePref.xml": "<a>2</a>" }, hmi: { project: "PVc", hash: "h2", files: [{ file: "App.cha", hash: "h2" }] },
});
const d = diffSnapshots(A, B);
assert.equal(d.identical, false);
assert.deepEqual(d.summary.pous, { added: 1, removed: 0, changed: 2 });
assert.equal(d.summary.globals.changed, 1);
assert.equal(d.summary.io.changed, 1);
assert.equal(d.summary.scanOrderChanged, true);
assert.equal(d.summary.configFiles, 1);
assert.equal(d.summary.hmi, "changed");
assert.equal(d.pous.find((p) => p.name === "Calc").locals.changed[0].name, "i");
assert.equal(diffSnapshots(A, snap()).identical, true);
const md = diffToMarkdown(d);
assert.match(md, /rung 1 changed/);
assert.match(md, /```diff[\s\S]*- CFG_Temp_SP := 70\.0;[\s\S]*\+ CFG_Temp_SP := 75\.0;/);
assert.match(md, /Scan order/);

// --- names in changed logic and where they are used
const names = namesInChanges(d);
assert.ok(names.written.has("_IO_EM_DO_00"));
assert.ok(names.written.has("Alarm"));
assert.ok(names.written.has("CFG_Temp_SP"));
const use = usageOf(B, ["Run", "DO_Run", "NotAVar"]);
assert.deepEqual(use.map((u) => u.name).sort(), ["DO_Run", "Run"]);
assert.ok(use.find((u) => u.name === "Run").usedIn.some((u) => u.pou === "Main" && u.write));

// --- MOC report
const flags = riskFlags(d, { usage: usageOf(B, [...names.read, ...names.written]), names });
const areas = flags.map((f) => f.area);
for (const a of ["outputs", "safety", "io", "process", "retain", "scan-order", "hmi", "controller", "alarms"]) assert.ok(areas.includes(a), `flag ${a}`);
assert.ok(flags.find((f) => f.area === "outputs").items.includes("DO_Run (_IO_EM_DO_00)"));
const rep = buildChangeReport({
  diff: d, toSnap: B, evidence: [{ check: "Offline lint", status: "pass", detail: "0 errors" }],
  logEntries: [{ page: "Log/2026-11-30 1005 Fault on start", title: "Fault on start", kind: "diagnosis", status: "open", date: "2026-11-30T10:05", summary: "EStop not in start rung" }, { page: "Log/2026-11-30 1010 write pou Main", title: "write pou Main", kind: "change", date: "2026-11-30T10:10", summary: "" }],
  meta: { id: "MOC-42", title: "Add E-stop to start rung", reason: "Incident 7", solution: { name: "Demo" }, controller: { catalog: "Micro850" } },
});
assert.ok(rep.what.some((w) => w.includes("`Main`")));
assert.ok(rep.steps.length >= 3);
assert.equal(rep.rollback.backup, "2026-11-30T10-00-00-000Z_x");
const text = changeReportToMarkdown(rep);
for (const h of ["# Management of Change MOC-42: Add E-stop to start rung", "## 1. Description of change", "## 2. Reason for change", "Incident 7", "[[2026-11-30 1005 Fault on start|Fault on start]]", "## 4. Risk review", "## 6. Verification", "✅ pass", "## 8. Approvals", "**DRAFT - not approved**", "## Appendix A", "write pou Main"]) assert.ok(text.includes(h), `report has ${h}`);
// nothing invented: approvals stay blank
assert.match(text, /\| Controls engineer \| \| \| \|/);
// identical states still produce a valid (empty) report
assert.match(changeReportToMarkdown(buildChangeReport({ diff: diffSnapshots(A, snap()), toSnap: A })), /No differences were found/);

// --- side resolution
assert.equal(backupTime("2026-11-04T04-50-39-048Z_import-pou"), "2026-11-04T04:50:39.048Z");
assert.equal(backupTime("manual"), null);
const backups = ["2026-11-30T12-00-00-000Z_c", "2026-11-30T11-00-00-000Z_b", "2026-11-29T09-00-00-000Z_a"].map((name) => ({ name, path: `/b/${name}` }));
const cur = "/proj/Demo.ccwsln";
assert.equal(resolveSide("current", { current: cur, backups }).path, cur);
assert.equal(resolveSide(undefined, { current: cur, backups }).path, cur);
assert.equal(resolveSide("latest", { current: cur, backups }).backup, backups[0].name);
assert.equal(resolveSide("latest~2", { current: cur, backups }).backup, backups[2].name);
assert.throws(() => resolveSide("latest~3", { current: cur, backups }), /3 backup/);
assert.equal(resolveSide("2026-11-30", { current: cur, backups }).backup, backups[1].name, "first backup on/after the date");
assert.equal(resolveSide("2026-11-29T09-00", { current: cur, backups }).backup, backups[2].name, "unique prefix");
assert.throws(() => resolveSide("2026-11-30T1", { current: cur, backups }), /matches 2 backups/);
assert.throws(() => resolveSide("2027-01-01", { current: cur, backups }), /no backup taken/);
assert.throws(() => resolveSide("latest", { current: cur, backups: [] }), /no backups/);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-diff-test-"));
assert.equal(resolveSide(tmp, { current: cur, backups }).path, path.resolve(tmp));
assert.throws(() => resolveSide(path.join(tmp, "nope"), { current: cur, backups }), /not "current"/);
fs.rmSync(tmp, { recursive: true, force: true });

console.log("diff.test.mjs: all assertions passed");
