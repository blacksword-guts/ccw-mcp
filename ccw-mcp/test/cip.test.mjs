// Exercises src/cip.mjs against an in-process mock EtherNet/IP target (no hardware needed).
// The mock implements RegisterSession, SendRRData with Read Tag / Write Tag / Get Instance Attribute List / Identity.
import net from "node:net";
import assert from "node:assert/strict";
import { withSession, tagPath } from "../src/cip.mjs";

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

function handleCip(msg) {
  const service = msg[0], plen = msg[1] * 2, path = msg.subarray(2, 2 + plen), data = msg.subarray(2 + plen);
  if (service === 0x4c) {
    const t = tags.get(symbolName(path));
    if (!t) return reply(service, 0x04);
    const head = Buffer.alloc(2); head.writeUInt16LE(t.code);
    return reply(service, 0, Buffer.concat([head, t.buf]));
  }
  if (service === 0x4d) {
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

await withSession("127.0.0.1", async (s) => {
  assert.deepEqual(await s.readTag("SYSTEM_STATE"), { tag: "SYSTEM_STATE", type: "INT", value: 5 });
  assert.equal((await s.readTag("VAR_Supply_Plenum_Temp")).value, 151.5);
  assert.equal((await s.readTag("CFG_Purge_Duration")).value, "T#30000ms");
  await s.writeTag("VAR_HMI_Mode_Auto", true);
  assert.equal((await s.readTag("VAR_HMI_Mode_Auto")).value, true);
  await s.writeTag("CFG_Purge_Duration", "T#45s");
  assert.equal((await s.readTag("CFG_Purge_Duration")).value, "T#45000ms");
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
