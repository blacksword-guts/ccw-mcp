// Exercises src/cip.mjs against an in-process mock EtherNet/IP target (no hardware needed).
// The mock implements RegisterSession, SendRRData with Read Tag / Write Tag / Get Instance Attribute List / Identity.
import net from "node:net";
import assert from "node:assert/strict";
import { withSession, tagPath, encodeValue } from "../src/cip.mjs";

const tags = new Map([
  ["SYSTEM_STATE", { code: 0xc3, buf: Buffer.from([0x05, 0x00]) }],
  ["VAR_SUPPLY_PLENUM_TEMP", { code: 0xca, buf: (() => { const b = Buffer.alloc(4); b.writeFloatLE(151.5); return b; })() }],
  ["VAR_HMI_MODE_AUTO", { code: 0xc1, buf: Buffer.from([0x00]) }],
  ["CFG_PURGE_DURATION", { code: 0xdb, buf: (() => { const b = Buffer.alloc(4); b.writeInt32LE(30000); return b; })() }],
]);

function symbolName(path) {
  // only the first 0x91 segment
  assert.equal(path[0], 0x91);
  return path.toString("latin1", 2, 2 + path[1]).toUpperCase();
}

function reply(service, status, data = Buffer.alloc(0)) {
  return Buffer.concat([Buffer.from([service | 0x80, 0, status, 0]), data]);
}

let writes = 0;
function handleCip(msg) {
  const service = msg[0], plen = msg[1] * 2, path = msg.subarray(2, 2 + plen), data = msg.subarray(2 + plen);
  if (service === 0x4c) {
    const t = tags.get(symbolName(path));
    if (!t) return reply(service, 0x04);
    const head = Buffer.alloc(2); head.writeUInt16LE(t.code);
    return reply(service, 0, Buffer.concat([head, t.buf]));
  }
  if (service === 0x4d) {
    writes++;
    const t = tags.get(symbolName(path));
    if (!t) return reply(service, 0x04);
    t.buf = Buffer.from(data.subarray(4, 4 + t.buf.length));
    return reply(service, 0);
  }
  if (service === 0x55) {
    const out = [];
    let i = 1;
    for (const [n, t] of tags) {
      const b = Buffer.alloc(8 + n.length);
      b.writeUInt32LE(i++, 0); b.writeUInt16LE(n.length, 4); b.write(n, 6, "latin1"); b.writeUInt16LE(t.code, 6 + n.length);
      out.push(b);
    }
    return reply(service, 0, Buffer.concat(out));
  }
  if (service === 0x01) {
    const name = Buffer.from("2080-L50E-24QWB", "latin1");
    const b = Buffer.alloc(15);
    b.writeUInt16LE(1, 0); b.writeUInt16LE(0x0e, 2); b.writeUInt16LE(301, 4); b[6] = 22; b[7] = 11; b.writeUInt16LE(0x30, 8); b.writeUInt32LE(0xdeadbeef, 10); b[14] = name.length;
    return reply(service, 0, Buffer.concat([b, name, Buffer.from([3])]));
  }
  return reply(service, 0x08);
}

const server = net.createServer((sock) => {
  let buf = Buffer.alloc(0);
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 24 && buf.length >= 24 + buf.readUInt16LE(2)) {
      const len = buf.readUInt16LE(2), pkt = buf.subarray(0, 24 + len); buf = buf.subarray(24 + len);
      const cmd = pkt.readUInt16LE(0), hdr = Buffer.from(pkt.subarray(0, 24));
      let body;
      if (cmd === 0x65) { hdr.writeUInt32LE(0x1234, 4); body = pkt.subarray(24); }
      else if (cmd === 0x6f) {
        const d2 = pkt.subarray(24), mlen = d2.readUInt16LE(14), msg = d2.subarray(16, 16 + mlen);
        const r = handleCip(msg);
        const cpf = Buffer.alloc(16); cpf.writeUInt16LE(2, 6); cpf.writeUInt16LE(0xb2, 12); cpf.writeUInt16LE(r.length, 14);
        body = Buffer.concat([cpf, r]);
      } else continue;
      hdr.writeUInt16LE(body.length, 2);
      sock.write(Buffer.concat([hdr, body]));
    }
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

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
  const before = writes;
  await assert.rejects(s.writeTag("SYSTEM_STATE", "abc"), /Invalid INT .*Nothing was written/);
  await assert.rejects(s.writeTag("SYSTEM_STATE", 12.7), /Invalid INT/);
  await assert.rejects(s.writeTag("VAR_Supply_Plenum_Temp", ""), /Invalid REAL/);
  await assert.rejects(s.writeTag("VAR_HMI_Mode_Auto", "yes"), /Invalid BOOL/);
  assert.equal(writes, before, "no Write Tag request may be sent for an invalid value");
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

server.close();
console.log("cip mock tests: all ok");
