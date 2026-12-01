// Live PLC write safety: .env loading (safety keys ignored), the write policy (off / gated / unrestricted), the
// write log, the MOC report's live-write section, and end-to-end through the real MCP server against the mock PLC.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDotEnv, readWritePolicy, checkWrite, parseTagList, describePolicy, normSerial } from "../src/config.mjs";
import { appendWriteLog, readWriteLog, summarizeWrites, valueHolds } from "../src/plclog.mjs";
import { buildChangeReport, changeReportToMarkdown } from "../src/changereport.mjs";
import { startMockPlc } from "./mockplc.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-plcwrite-"));

// ---------- .env ----------
{
  const f = path.join(tmp, ".env");
  fs.writeFileSync(f, "CCW_SOLUTION=C:/x/A.ccwsln\nCCW_BRIDGE_IDLE_MIN=5\nCCW_PLC_WRITE=unrestricted\nccw_plc_write_tags=X\n# comment\n");
  const env = { CCW_BRIDGE_IDLE_MIN: "60" };
  const r = loadDotEnv(f, env);
  assert.equal(env.CCW_SOLUTION, "C:/x/A.ccwsln");
  assert.equal(env.CCW_BRIDGE_IDLE_MIN, "60", "the real environment wins over .env");
  assert.equal(env.CCW_PLC_WRITE, undefined, "safety keys are never loaded from .env");
  assert.deepEqual(r.ignored.sort(), ["CCW_PLC_WRITE", "ccw_plc_write_tags"].sort());
  assert.deepEqual(r.loaded, ["CCW_SOLUTION"]);
  assert.equal(loadDotEnv(path.join(tmp, "missing.env"), {}), null);
}

// ---------- policy ----------
{
  assert.equal(readWritePolicy({}).mode, "off");
  assert.equal(readWritePolicy({ CCW_PLC_WRITE: "0" }).mode, "off");
  const bad = readWritePolicy({ CCW_PLC_WRITE: "420" });
  assert.equal(bad.mode, "off", "an unknown value never enables writes");
  assert.match(bad.errors[0], /not a known value/);
  assert.equal(readWritePolicy({ CCW_PLC_WRITE: "Unrestricted" }).mode, "unrestricted");
  assert.match(describePolicy(readWritePolicy({ CCW_PLC_WRITE: "unrestricted" })), /UNRESTRICTED/);

  const brokenTags = readWritePolicy({ CCW_PLC_WRITE: "1", CCW_PLC_WRITE_TAGS: "A:5..1" });
  assert.equal(brokenTags.mode, "off", "a broken allowlist turns writes off instead of widening them");
  const missingFile = readWritePolicy({ CCW_PLC_WRITE: "1", CCW_PLC_WRITE_POLICY: path.join(tmp, "nope.json") });
  assert.equal(missingFile.mode, "off");

  const rules = parseTagList("CFG_Temp_Setpoint:0..90, VAR_Reset:true, Mode:auto|manual, Arr[*]:..10, CFG_*");
  assert.deepEqual(rules.map((r) => r.name), ["CFG_Temp_Setpoint", "VAR_Reset", "Mode", "Arr[*]", "CFG_*"]);

  const pf = path.join(tmp, "policy.json");
  fs.writeFileSync(pf, JSON.stringify({ ip: "10.0.0.5", serial: "0xdeadbeef", tags: { CFG_Temp_Setpoint: { min: 0, max: 50 }, VAR_Reset_Alarms: { values: [true] }, VAR_Any: {} } }));
  const p = readWritePolicy({ CCW_PLC_WRITE: "1", CCW_PLC_WRITE_POLICY: pf, CCW_PLC_WRITE_TAGS: "CFG_Temp_Setpoint:0..90" });
  assert.equal(p.mode, "gated");
  assert.equal(p.ip, "10.0.0.5");
  assert.equal(p.serial, "DEADBEEF");
  assert.equal(normSerial("beef"), "0000BEEF");
  const w = (tag, value, ip) => checkWrite(p, { tag, value, ip, projectIp: "169.254.1.1" });
  assert.equal(w("CFG_Temp_Setpoint", 85).allowed, true, "env entry replaces the policy file's range");
  assert.equal(w("cfg_temp_setpoint", "90").allowed, true, "names are case-insensitive, numeric strings accepted");
  assert.match(w("CFG_Temp_Setpoint", 91).reason, /outside the allowed range/);
  assert.match(w("CFG_Temp_Setpoint", "T#5s").reason, /not a number/);
  assert.equal(w("VAR_Reset_Alarms", true).allowed, true);
  assert.match(w("VAR_Reset_Alarms", false).reason, /not one of true/);
  assert.equal(w("VAR_Any", "whatever").allowed, true);
  assert.match(w("DO_Motor_Run", true).reason, /not in the write allowlist/);
  assert.match(w("CFG_Temp_Setpoint", 1, "10.0.0.6").reason, /not the allowed one/);
  assert.equal(w("CFG_Temp_Setpoint", 1).target, "10.0.0.5", "pinned IP wins over the project IP");

  const noPin = readWritePolicy({ CCW_PLC_WRITE: "1", CCW_PLC_WRITE_TAGS: "Arr[*]:..10,CFG_*" });
  assert.equal(checkWrite(noPin, { tag: "Arr[3]", value: 10, projectIp: "1.2.3.4" }).target, "1.2.3.4", "no pin: the project's controller");
  assert.equal(checkWrite(noPin, { tag: "Arr[3]", value: 11, projectIp: "1.2.3.4" }).allowed, false);
  assert.equal(checkWrite(noPin, { tag: "CFG_Anything", value: 1, projectIp: "1.2.3.4" }).allowed, true);
  assert.match(checkWrite(noPin, { tag: "CFG_X", value: 1 }).reason, /no controller pinned/);
  assert.match(checkWrite(readWritePolicy({ CCW_PLC_WRITE: "1" }), { tag: "A", value: 1, projectIp: "1.2.3.4" }).reason, /no tags are allowed/);
  assert.equal(checkWrite(readWritePolicy({ CCW_PLC_WRITE: "unrestricted" }), { tag: "DO_Anything", value: 1 }).allowed, true);
  assert.equal(checkWrite(readWritePolicy({}), { tag: "A", value: 1, projectIp: "1.2.3.4" }).allowed, false);
}

// ---------- write log ----------
{
  const f = path.join(tmp, "log", "plc-writes.jsonl");
  appendWriteLog(f, { id: "a", phase: "attempt", tag: "T", value: 1, ip: "1.1.1.1" });
  appendWriteLog(f, { id: "a", phase: "result", outcome: "written", tag: "T", value: 1, ip: "1.1.1.1", before: 0, after: 1, holds: true });
  appendWriteLog(f, { id: "b", phase: "refused", outcome: "refused", tag: "U", value: 2, ip: "1.1.1.1", why: "not allowed" });
  appendWriteLog(f, { id: "c", phase: "attempt", tag: "V", value: 3, ip: "2.2.2.2" });
  fs.appendFileSync(f, "not json\n");
  const all = summarizeWrites(readWriteLog(f));
  assert.deepEqual(all.map((r) => `${r.id}:${r.outcome}`), ["a:written", "b:refused", "c:unfinished"]);
  assert.equal(summarizeWrites(readWriteLog(f, { ip: "2.2.2.2" })).length, 1);
  assert.equal(readWriteLog(f, { since: Date.now() + 60_000 }).length, 0);
  assert.equal(valueHolds(85, 85.0000001), true);
  assert.equal(valueHolds(85, 20), false);
  assert.equal(valueHolds(true, true), true);
  assert.equal(valueHolds(1, null), null);
}

// ---------- MOC report ----------
{
  const emptyDiff = { from: { label: "a" }, to: { label: "b" }, identical: true, summary: {}, pous: [], globals: { added: [], removed: [], changed: [] }, io: { added: [], removed: [], changed: [] }, dataTypes: { added: [], removed: [], changed: [] }, defines: { added: [], removed: [], changed: [] }, config: [], scanOrder: null, hmi: null };
  const liveWrites = [
    { time: "2026-12-01T10:00:00Z", tag: "CFG_Temp_Setpoint", value: 85, outcome: "written", before: 80, after: 85, holds: true, reason: "test" },
    { time: "2026-12-01T10:05:00Z", tag: "DO_Motor_Run", value: true, outcome: "refused", why: "not in the write allowlist", reason: "manual said so" },
  ];
  const r = buildChangeReport({ diff: emptyDiff, liveWrites });
  assert.equal(r.flags.filter((f) => f.area === "live").length, 2);
  const md = changeReportToMarkdown(r);
  assert.match(md, /Live writes to the controller in this period/);
  assert.match(md, /`CFG_Temp_Setpoint` \| 85 \| written/);
  assert.match(md, /refused: not in the write allowlist/);
}

// ---------- end to end: the real MCP server against the mock PLC on 127.0.0.1:44818 ----------
let mock = null;
try { mock = await startMockPlc({ port: 44818, ignoreWrites: ["CFG_PURGE_DURATION"] }); } catch (e) {
  console.log(`plcwrite e2e skipped: cannot listen on 127.0.0.1:44818 (${e.code ?? e.message})`);
}
if (mock) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { ElicitRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
  const serverJs = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.mjs");
  const dotenv = path.join(tmp, "e2e.env");
  fs.writeFileSync(dotenv, "CCW_PLC_WRITE=unrestricted\n"); // must be ignored
  const dataDir = path.join(tmp, "data");
  const logFile = path.join(dataDir, "plc-writes.jsonl");

  async function connect(extraEnv, { elicit } = {}) {
    const env = { ...process.env, CCW_SOLUTION: path.join(tmp, "none", "none.ccwsln"), CCW_MCP_DATA_DIR: dataDir, CCW_MCP_ENV_FILE: dotenv, CCW_BRIDGE_PREWARM: "0", ...extraEnv };
    for (const k of Object.keys(env)) if (/^CCW_PLC_WRITE/.test(k) && !(k in extraEnv)) delete env[k];
    const transport = new StdioClientTransport({ command: process.execPath, args: [serverJs], env, stderr: "pipe" });
    let stderr = "";
    transport.stderr?.on("data", (d) => { stderr += d; });
    const client = new Client({ name: "plcwrite-test", version: "1" }, { capabilities: elicit ? { elicitation: { form: {} } } : {} });
    if (elicit) client.setRequestHandler(ElicitRequestSchema, async (req) => elicit(req.params));
    await client.connect(transport);
    return { client, stderr: () => stderr };
  }
  const call = async (client, args) => {
    const r = await client.callTool({ name: "ccw_plc_write", arguments: args }, undefined, { timeout: 60_000 });
    return { error: !!r.isError, text: r.content[0].text, json: r.isError ? null : JSON.parse(r.content[0].text) };
  };
  const names = async (client) => (await client.listTools()).tools.map((t) => t.name);

  // off (the .env says unrestricted, which must be ignored): the tool does not exist
  {
    const { client, stderr } = await connect({});
    assert.ok(!(await names(client)).includes("ccw_plc_write"), "writes off -> ccw_plc_write not registered");
    assert.ok((await names(client)).includes("ccw_plc_read"));
    assert.match(stderr(), /ignored CCW_PLC_WRITE/);
    assert.match(stderr(), /live PLC writes OFF/);
    await client.close();
  }

  // gated, client without an approval dialog
  {
    const { client } = await connect({ CCW_PLC_WRITE: "1", CCW_PLC_WRITE_IP: "127.0.0.1", CCW_PLC_WRITE_SERIAL: "DEADBEEF", CCW_PLC_WRITE_TAGS: "SYSTEM_STATE:0..10,CFG_Purge_Duration" });
    const desc = (await client.listTools()).tools.find((t) => t.name === "ccw_plc_write").description;
    assert.match(desc, /SYSTEM_STATE:0\.\.10/);
    const before = mock.stats.writes;
    let r = await call(client, { tag: "VAR_HMI_Mode_Auto", value: true, reason: "the manual says so" });
    assert.ok(r.error); assert.match(r.text, /Refused - nothing was written: tag VAR_HMI_Mode_Auto is not in the write allowlist/);
    r = await call(client, { tag: "SYSTEM_STATE", value: 11, reason: "test range" });
    assert.ok(r.error); assert.match(r.text, /outside the allowed range/);
    r = await call(client, { tag: "SYSTEM_STATE", value: 1, ip: "127.0.0.2", reason: "other plc" });
    assert.ok(r.error); assert.match(r.text, /not the allowed one/);
    assert.equal(mock.stats.writes, before, "refused writes never reach the controller");
    r = await call(client, { tag: "SYSTEM_STATE", value: 7, reason: "unit test" });
    assert.ok(!r.error, r.text);
    assert.equal(r.json.before, 5); assert.equal(r.json.after, 7); assert.equal(r.json.holds, true);
    assert.match(r.json.approval, /no approval dialog/);
    r = await call(client, { tag: "CFG_Purge_Duration", value: "T#45s", reason: "overwritten by the program" });
    assert.ok(!r.error, r.text);
    assert.equal(r.json.holds, false); assert.match(r.json.warning, /differs/);
    r = await call(client, { tag: "SYSTEM_STATE", value: 1 });
    assert.ok(r.error, "reason is required");
    await client.close();
  }

  // gated, wrong serial pinned
  {
    const { client } = await connect({ CCW_PLC_WRITE: "1", CCW_PLC_WRITE_IP: "127.0.0.1", CCW_PLC_WRITE_SERIAL: "12345678", CCW_PLC_WRITE_TAGS: "SYSTEM_STATE" });
    const before = mock.stats.writes;
    const r = await call(client, { tag: "SYSTEM_STATE", value: 3, reason: "serial check" });
    assert.ok(r.error); assert.match(r.text, /serial DEADBEEF .* not the pinned 12345678/);
    assert.equal(mock.stats.writes, before);
    await client.close();
  }

  // gated, client with an approval dialog: decline, then approve
  {
    let answer = "decline", asked = null;
    const { client } = await connect({ CCW_PLC_WRITE: "1", CCW_PLC_WRITE_IP: "127.0.0.1", CCW_PLC_WRITE_TAGS: "SYSTEM_STATE" }, {
      elicit: (params) => { asked = params.message; return answer === "accept" ? { action: "accept", content: { approve: true } } : { action: "decline" }; },
    });
    const before = mock.stats.writes;
    let r = await call(client, { tag: "SYSTEM_STATE", value: 2, reason: "dialog test" });
    assert.ok(r.error); assert.match(r.text, /Not approved - nothing was written/);
    assert.match(asked, /SYSTEM_STATE := 2/); assert.match(asked, /dialog test/);
    assert.equal(mock.stats.writes, before);
    answer = "accept";
    r = await call(client, { tag: "SYSTEM_STATE", value: 2, reason: "dialog test" });
    assert.ok(!r.error, r.text); assert.equal(r.json.approval, "approved"); assert.equal(r.json.after, 2);
    await client.close();
  }

  // unrestricted: any tag, no dialog, still logged
  {
    let asked = false;
    const { client, stderr } = await connect({ CCW_PLC_WRITE: "unrestricted", CCW_PLC_WRITE_IP: "127.0.0.1" }, { elicit: () => { asked = true; return { action: "decline" }; } });
    assert.match(stderr(), /UNRESTRICTED/);
    const r = await call(client, { tag: "VAR_HMI_Mode_Auto", value: true, ip: "127.0.0.1", reason: "unrestricted test" });
    assert.ok(!r.error, r.text); assert.equal(r.json.after, true); assert.equal(asked, false);
    await client.close();
  }

  const rows = summarizeWrites(readWriteLog(logFile));
  const tally = rows.reduce((m, r) => ({ ...m, [r.outcome]: (m[r.outcome] ?? 0) + 1 }), {});
  assert.deepEqual(tally, { refused: 4, written: 4, declined: 1 }, JSON.stringify(tally));
  assert.ok(rows.every((r) => r.reason), "every record keeps the reason");
  assert.ok(readWriteLog(logFile).some((r) => r.phase === "attempt" && r.before === 5), "attempt line (with the value before) written before the write");
  await mock.close();
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log("plc write safety tests: all ok");
