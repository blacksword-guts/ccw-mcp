// Exercises src/cip.mjs against an in-process mock EtherNet/IP target (no hardware needed).
// The mock (test/mockplc.mjs) implements RegisterSession, SendRRData with Read Tag / Write Tag / Get Instance Attribute List / Identity.
import assert from "node:assert/strict";
import { withSession, tagPath, encodeValue } from "../src/cip.mjs";
import { startMockPlc } from "./mockplc.mjs";

const { port, stats, close } = await startMockPlc();

assert.equal(tagPath("Ab").toString("hex"), "91024162");
assert.equal(tagPath("Abc[3]").toString("hex"), "910341626300" + "2803");

// Strict value parsing for live writes: bad input must throw, never become 0.
const enc = (code, v) => encodeValue(code, v);
const BOOL = 0xc1, SINT = 0xc2, INT = 0xc3, DINT = 0xc4, LINT = 0xc5, USINT = 0xc6, UINT = 0xc7, REAL = 0xca, TIME = 0xdb, STRING = 0xda, WORD = 0xd2;
for (const [v, want] of [[true, 1], [false, 0], [1, 1], [0, 0], ["true", 1], ["FALSE", 0], [" on ", 1], ["off", 0], ["1", 1], ["0", 0]]) {
  assert.equal(enc(BOOL, v).buf[0], want, `BOOL ${v}`);
}
for (const v of ["yes", "no", "", "2", 2, -1, 0.5, null, undefined]) assert.throws(() => enc(BOOL, v), /Invalid BOOL/, `BOOL ${v}`);
assert.equal(enc(INT, "42").buf.readInt16LE(), 42);
assert.equal(enc(INT, -32768).buf.readInt16LE(), -32768);
assert.equal(enc(INT, " +7 ").value, 7);
assert.equal(enc(WORD, "16#FF_FF").value, 65535);
assert.equal(enc(USINT, "2#1010").value, 10);
for (const v of ["abc", "", " ", 12.7, "12.7", "1e3", "0x10", "16#G", "8#9", true, NaN, Infinity, 32768, -32769, "99999"]) {
  assert.throws(() => enc(INT, v), /Invalid INT/, `INT ${String(v)}`);
}
assert.throws(() => enc(USINT, 256), /out of range/);
assert.throws(() => enc(USINT, -1), /out of range/);
assert.throws(() => enc(SINT, 128), /out of range/);
assert.throws(() => enc(UINT, 65536), /out of range/);
assert.equal(enc(DINT, 2147483647).value, 2147483647);
assert.throws(() => enc(DINT, 2147483648), /out of range/);
assert.equal(enc(LINT, "-9223372036854775808").value, "-9223372036854775808");
assert.throws(() => enc(LINT, ""), /Invalid LINT/);
assert.throws(() => enc(LINT, 2 ** 60), /pass it as a string/);
assert.equal(enc(REAL, "151.5").buf.readFloatLE(), 151.5);
assert.equal(enc(REAL, -0.25).value, -0.25);
assert.equal(enc(REAL, "1e3").value, 1000);
assert.equal(enc(REAL, 12).value, 12);
for (const v of ["", " ", "abc", "1.2.3", "12abc", "Infinity", "NaN", NaN, Infinity, 1e39, true, null]) {
  assert.throws(() => enc(REAL, v), /Invalid REAL/, `REAL ${String(v)}`);
}
assert.equal(enc(TIME, "T#1h2m3s4ms").value, 3723004);
assert.equal(enc(TIME, "TIME#1.5s").value, 1500);
assert.equal(enc(TIME, "500").value, 500);
assert.equal(enc(TIME, 250).value, 250);
for (const v of ["", "abc", "T#", "T#5x", "5s junk", "T#1s2", 1.5, true, "T#25d"]) assert.throws(() => enc(TIME, v), /Invalid TIME/, `TIME ${String(v)}`);
assert.equal(enc(STRING, "Hi").buf.toString("hex"), "024869");
assert.throws(() => enc(STRING, "x".repeat(256)), /longer than 255/);
assert.throws(() => enc(STRING, 5), /Invalid STRING/);
assert.throws(() => enc(STRING, "€"), /Latin-1/);

await withSession("127.0.0.1", async (s) => {
  assert.deepEqual(await s.readTag("SYSTEM_STATE"), { tag: "SYSTEM_STATE", type: "INT", value: 5 });
  assert.equal((await s.readTag("VAR_Supply_Plenum_Temp")).value, 151.5);
  assert.equal((await s.readTag("CFG_Purge_Duration")).value, "T#30000ms");
  await s.writeTag("VAR_HMI_Mode_Auto", true);
  assert.equal((await s.readTag("VAR_HMI_Mode_Auto")).value, true);
  await s.writeTag("CFG_Purge_Duration", "T#45s");
  assert.equal((await s.readTag("CFG_Purge_Duration")).value, "T#45000ms");
  // Invalid values are rejected before anything reaches the controller.
  const before = stats.writes;
  await assert.rejects(s.writeTag("SYSTEM_STATE", "abc"), /Invalid INT .*Nothing was written/);
  await assert.rejects(s.writeTag("SYSTEM_STATE", 12.7), /Invalid INT/);
  await assert.rejects(s.writeTag("VAR_Supply_Plenum_Temp", ""), /Invalid REAL/);
  await assert.rejects(s.writeTag("VAR_HMI_Mode_Auto", "yes"), /Invalid BOOL/);
  assert.equal(stats.writes, before, "no Write Tag request may be sent for an invalid value");
  assert.equal((await s.readTag("SYSTEM_STATE")).value, 5);
  assert.equal((await s.readTag("VAR_HMI_Mode_Auto")).value, true);
  assert.deepEqual(await s.writeTag("SYSTEM_STATE", "7"), { tag: "SYSTEM_STATE", type: "INT", written: 7 });
  assert.equal((await s.readTag("SYSTEM_STATE")).value, 7);
  await assert.rejects(s.readTag("NOPE"), /0x4/);
  const list = await s.listTags();
  assert.equal(list.length, 4);
  assert.equal(list[1].type, "REAL");
  const id = await s.identity();
  assert.equal(id.productName, "2080-L50E-24QWB");
  assert.equal(id.revision, "22.011");
}, { port });

await close();
console.log("cip mock tests: all ok");
