// Minimal EtherNet/IP + CIP explicit-messaging client for Micro800 controllers.
// Micro800 exposes *global* variables via the Logix-style symbolic Read Tag (0x4C) / Write Tag (0x4D)
// services. Messages are sent unconnected (SendRRData) straight to the Message Router - no backplane route.
import net from "node:net";
import dgram from "node:dgram";
import os from "node:os";

export const PORT = 44818;

export const TYPES = {
  0xc1: { name: "BOOL", size: 1, r: (b, o) => b.readUInt8(o) !== 0, w: (v) => u8(v === true || v === 1 || /^(true|1|on)$/i.test(String(v)) ? 1 : 0) },
  0xc2: { name: "SINT", size: 1, r: (b, o) => b.readInt8(o), w: (v) => { const x = Buffer.alloc(1); x.writeInt8(Number(v)); return x; } },
  0xc3: { name: "INT", size: 2, r: (b, o) => b.readInt16LE(o), w: (v) => { const x = Buffer.alloc(2); x.writeInt16LE(Number(v)); return x; } },
  0xc4: { name: "DINT", size: 4, r: (b, o) => b.readInt32LE(o), w: (v) => { const x = Buffer.alloc(4); x.writeInt32LE(Number(v)); return x; } },
  0xc5: { name: "LINT", size: 8, r: (b, o) => b.readBigInt64LE(o).toString(), w: (v) => { const x = Buffer.alloc(8); x.writeBigInt64LE(BigInt(v)); return x; } },
  0xc6: { name: "USINT", size: 1, r: (b, o) => b.readUInt8(o), w: (v) => u8(Number(v)) },
  0xc7: { name: "UINT", size: 2, r: (b, o) => b.readUInt16LE(o), w: (v) => { const x = Buffer.alloc(2); x.writeUInt16LE(Number(v)); return x; } },
  0xc8: { name: "UDINT", size: 4, r: (b, o) => b.readUInt32LE(o), w: (v) => { const x = Buffer.alloc(4); x.writeUInt32LE(Number(v)); return x; } },
  0xc9: { name: "ULINT", size: 8, r: (b, o) => b.readBigUInt64LE(o).toString(), w: (v) => { const x = Buffer.alloc(8); x.writeBigUInt64LE(BigInt(v)); return x; } },
  0xca: { name: "REAL", size: 4, r: (b, o) => b.readFloatLE(o), w: (v) => { const x = Buffer.alloc(4); x.writeFloatLE(Number(v)); return x; } },
  0xcb: { name: "LREAL", size: 8, r: (b, o) => b.readDoubleLE(o), w: (v) => { const x = Buffer.alloc(8); x.writeDoubleLE(Number(v)); return x; } },
  0xd1: { name: "BYTE", size: 1, r: (b, o) => b.readUInt8(o), w: (v) => u8(Number(v)) },
  0xd2: { name: "WORD", size: 2, r: (b, o) => b.readUInt16LE(o), w: (v) => { const x = Buffer.alloc(2); x.writeUInt16LE(Number(v)); return x; } },
  0xd3: { name: "DWORD", size: 4, r: (b, o) => b.readUInt32LE(o), w: (v) => { const x = Buffer.alloc(4); x.writeUInt32LE(Number(v)); return x; } },
  0xd4: { name: "LWORD", size: 8, r: (b, o) => b.readBigUInt64LE(o).toString(), w: (v) => { const x = Buffer.alloc(8); x.writeBigUInt64LE(BigInt(v)); return x; } },
  // Micro800 TIME is a 32-bit millisecond count.
  0xdb: { name: "TIME", size: 4, r: (b, o) => `T#${b.readInt32LE(o)}ms`, w: (v) => { const x = Buffer.alloc(4); x.writeInt32LE(parseTime(v)); return x; } },
  // Micro800 STRING is a SHORT_STRING: 1 length byte + characters.
  0xda: { name: "STRING", size: null, r: (b, o) => b.toString("latin1", o + 1, o + 1 + b.readUInt8(o)), w: (v) => { const s = Buffer.from(String(v), "latin1"); return Buffer.concat([u8(s.length), s]); } },
  0xd0: { name: "CIP_STRING", size: null, r: (b, o) => b.toString("latin1", o + 2, o + 2 + b.readUInt16LE(o)), w: (v) => { const s = Buffer.from(String(v), "latin1"); const l = Buffer.alloc(2); l.writeUInt16LE(s.length); return Buffer.concat([l, s]); } },
};

function u8(v) { const b = Buffer.alloc(1); b.writeUInt8(v & 0xff); return b; }

function parseTime(v) {
  if (typeof v === "number") return Math.round(v);
  const s = String(v).trim().replace(/^(T|TIME)#/i, "");
  if (/^-?\d+$/.test(s)) return Number(s);
  let ms = 0;
  const re = /(-?[\d.]+)\s*(ms|d|h|m|s)/gi;
  let m;
  const mult = { d: 864e5, h: 36e5, m: 6e4, s: 1e3, ms: 1 };
  while ((m = re.exec(s))) ms += Number(m[1]) * mult[m[2].toLowerCase()];
  return Math.round(ms);
}

const GENERAL_STATUS = {
  0x01: "Connection failure", 0x02: "Resource unavailable", 0x03: "Invalid parameter value", 0x04: "Path segment error (tag does not exist or is not a global variable)",
  0x05: "Path destination unknown (tag not found)", 0x06: "Partial transfer", 0x08: "Service not supported", 0x09: "Invalid attribute value",
  0x0c: "Object state conflict (controller mode?)", 0x0e: "Attribute not settable", 0x0f: "Privilege violation", 0x10: "Device state conflict",
  0x11: "Reply data too large", 0x13: "Not enough data", 0x14: "Attribute not supported", 0x15: "Too much data", 0x1e: "Embedded service error", 0x26: "Path size invalid",
};

/** Encodes "Tag", "Struct.Member", "Arr[3]" into a CIP symbolic EPATH. */
export function tagPath(tag) {
  const parts = [];
  for (const seg of String(tag).split(".")) {
    const m = seg.match(/^([^[\]]+)((?:\[\d+(?:,\d+)*\])*)$/);
    if (!m) throw new Error(`Bad tag syntax: ${tag}`);
    const name = Buffer.from(m[1], "latin1");
    const pad = name.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0);
    parts.push(Buffer.from([0x91, name.length]), name, pad);
    for (const idx of [...m[2].matchAll(/\d+/g)].map((x) => Number(x[0]))) {
      if (idx < 256) parts.push(Buffer.from([0x28, idx]));
      else if (idx < 65536) { const b = Buffer.alloc(4); b[0] = 0x29; b.writeUInt16LE(idx, 2); parts.push(b); }
      else { const b = Buffer.alloc(6); b[0] = 0x2a; b.writeUInt32LE(idx, 2); parts.push(b); }
    }
  }
  return Buffer.concat(parts);
}

function encap(cmd, session, data) {
  const h = Buffer.alloc(24);
  h.writeUInt16LE(cmd, 0);
  h.writeUInt16LE(data.length, 2);
  h.writeUInt32LE(session, 4);
  return Buffer.concat([h, data]);
}

export class EipSession {
  constructor(host, { port = PORT, timeoutMs = 5000 } = {}) {
    this.host = host; this.port = port; this.timeoutMs = timeoutMs; this.session = 0; this.buf = Buffer.alloc(0); this.waiters = [];
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      const t = setTimeout(() => { sock.destroy(); reject(new Error(`Timeout connecting to ${this.host}:${this.port} (controller offline, wrong IP, or not on this subnet?)`)); }, this.timeoutMs);
      sock.once("connect", () => { clearTimeout(t); resolve(); });
      sock.once("error", (e) => { clearTimeout(t); reject(new Error(`Cannot connect to ${this.host}:${this.port}: ${e.message}`)); });
      sock.on("data", (d) => this.#onData(d));
      sock.on("close", () => { for (const w of this.waiters.splice(0)) w.reject(new Error("connection closed")); });
      this.sock = sock;
    });
    const reply = await this.#request(encap(0x65, 0, Buffer.from([1, 0, 0, 0])));
    if (reply.status !== 0) throw new Error(`RegisterSession failed, status 0x${reply.status.toString(16)}`);
    this.session = reply.session;
    return this;
  }

  #onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.buf.length >= 24) {
      const len = this.buf.readUInt16LE(2);
      if (this.buf.length < 24 + len) break;
      const pkt = this.buf.subarray(0, 24 + len);
      this.buf = this.buf.subarray(24 + len);
      const w = this.waiters.shift();
      if (w) w.resolve({ cmd: pkt.readUInt16LE(0), session: pkt.readUInt32LE(4), status: pkt.readUInt32LE(8), data: pkt.subarray(24) });
    }
  }

  #request(pkt) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("EtherNet/IP reply timeout")), this.timeoutMs);
      this.waiters.push({ resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.sock.write(pkt);
    });
  }

  /** Sends one unconnected CIP request; returns { service, status, extStatus, data }. */
  async cip(service, path, data = Buffer.alloc(0)) {
    const msg = Buffer.concat([Buffer.from([service, path.length / 2]), path, data]);
    const cpf = Buffer.alloc(16);
    cpf.writeUInt32LE(0, 0); // interface handle
    cpf.writeUInt16LE(10, 4); // timeout (s)
    cpf.writeUInt16LE(2, 6); // item count
    cpf.writeUInt16LE(0x0000, 8); cpf.writeUInt16LE(0, 10); // null address item
    cpf.writeUInt16LE(0x00b2, 12); cpf.writeUInt16LE(msg.length, 14); // unconnected data item
    const reply = await this.#request(encap(0x6f, this.session, Buffer.concat([cpf, msg])));
    if (reply.status !== 0) throw new Error(`SendRRData encapsulation status 0x${reply.status.toString(16)}`);
    const d = reply.data;
    const items = d.readUInt16LE(6);
    let o = 8;
    for (let k = 0; k < items; k++) {
      const type = d.readUInt16LE(o), len = d.readUInt16LE(o + 2);
      if (type === 0x00b2) {
        const r = d.subarray(o + 4, o + 4 + len);
        const extSize = r[3];
        return { service: r[0], status: r[2], extStatus: extSize ? r.subarray(4, 4 + extSize * 2) : null, data: r.subarray(4 + extSize * 2) };
      }
      o += 4 + len;
    }
    throw new Error("No CIP data item in reply");
  }

  async readTag(tag, count = 1) {
    const cnt = Buffer.alloc(2); cnt.writeUInt16LE(count);
    const r = await this.cip(0x4c, tagPath(tag), cnt);
    if (r.status !== 0) throw cipError(tag, r);
    const typeCode = r.data.readUInt16LE(0);
    if (typeCode === 0x02a0) return { tag, type: "STRUCT", structHandle: r.data.readUInt16LE(2), raw: r.data.subarray(4).toString("hex") };
    const T = TYPES[typeCode];
    if (!T) return { tag, type: `0x${typeCode.toString(16)}`, raw: r.data.subarray(2).toString("hex") };
    const vals = [];
    let off = 2;
    for (let k = 0; k < count && off < r.data.length; k++) {
      vals.push(T.r(r.data, off));
      off += T.size ?? (typeCode === 0xda ? 1 + r.data.readUInt8(off) : 2 + r.data.readUInt16LE(off));
    }
    return { tag, type: T.name, value: count === 1 ? vals[0] : vals };
  }

  async writeTag(tag, value, typeName) {
    let code = typeName ? Number(Object.keys(TYPES).find((k) => TYPES[k].name === String(typeName).toUpperCase())) : null;
    if (!code) code = TYPES_BY_NAME[(await this.readTag(tag)).type];
    if (!code) throw new Error(`Cannot determine CIP type for ${tag}; pass type explicitly`);
    const head = Buffer.alloc(4); head.writeUInt16LE(code, 0); head.writeUInt16LE(1, 2);
    const r = await this.cip(0x4d, tagPath(tag), Buffer.concat([head, TYPES[code].w(value)]));
    if (r.status !== 0) throw cipError(tag, r);
    return { tag, type: TYPES[code].name, written: value };
  }

  /** Enumerates the Symbol object (class 0x6B) - global variables visible over CIP. */
  async listTags() {
    const tags = [];
    let start = 0;
    for (let guard = 0; guard < 1000; guard++) {
      const path = start < 65536 ? Buffer.from([0x20, 0x6b, 0x25, 0x00, start & 0xff, start >> 8]) : null;
      const req = Buffer.from([0x02, 0x00, 0x01, 0x00, 0x02, 0x00]); // 2 attrs: 1 name, 2 type
      const r = await this.cip(0x55, path, req);
      if (r.status !== 0 && r.status !== 0x06) throw cipError("Symbol class", r);
      let o = 0, last = start;
      while (o + 6 <= r.data.length) {
        const inst = r.data.readUInt32LE(o); o += 4;
        const nl = r.data.readUInt16LE(o); o += 2;
        const name = r.data.toString("latin1", o, o + nl); o += nl;
        const type = r.data.readUInt16LE(o); o += 2;
        const struct = !!(type & 0x8000), dims = (type >> 13) & 3, code = type & 0x0fff;
        tags.push({ instance: inst, name, type: struct ? `STRUCT(0x${code.toString(16)})` : (TYPES[code]?.name ?? `0x${code.toString(16)}`), dims: dims || undefined, system: name.startsWith("__") || undefined });
        last = inst;
      }
      if (r.status !== 0x06) break;
      start = last + 1;
    }
    return tags;
  }

  /** Identity object (class 1, instance 1) - Get Attributes All. */
  async identity() {
    const r = await this.cip(0x01, Buffer.from([0x20, 0x01, 0x24, 0x01]));
    if (r.status !== 0) throw cipError("Identity", r);
    return parseIdentityAttrs(r.data, 0);
  }

  close() { try { this.sock?.end(); this.sock?.destroy(); } catch { /* ignore */ } }
}

const TYPES_BY_NAME = Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [v.name, Number(k)]));

function cipError(what, r) {
  const ext = r.extStatus && r.extStatus.length >= 2 ? ` ext 0x${r.extStatus.readUInt16LE(0).toString(16)}` : "";
  return new Error(`${what}: CIP status 0x${r.status.toString(16)} ${GENERAL_STATUS[r.status] ?? ""}${ext}`.trim());
}

function parseIdentityAttrs(d, o) {
  const id = {
    vendorId: d.readUInt16LE(o), deviceType: d.readUInt16LE(o + 2), productCode: d.readUInt16LE(o + 4),
    revision: `${d[o + 6]}.${String(d[o + 7]).padStart(3, "0")}`, status: `0x${d.readUInt16LE(o + 8).toString(16)}`,
    serial: d.readUInt32LE(o + 10).toString(16).toUpperCase().padStart(8, "0"),
  };
  const nl = d[o + 14];
  id.productName = d.toString("latin1", o + 15, o + 15 + nl);
  if (d.length > o + 15 + nl) id.state = d[o + 15 + nl];
  // Vendor 1 = Rockwell; status bits 4-7 hold the extended device status for Micro800 (run/program).
  return id;
}

export async function withSession(host, fn, opts) {
  const s = await new EipSession(host, opts).connect();
  try { return await fn(s); } finally { s.close(); }
}

/** UDP ListIdentity broadcast on every IPv4 interface. */
export async function discover({ timeoutMs = 2000, hosts = [] } = {}) {
  const found = new Map();
  const targets = new Set(["255.255.255.255", ...hosts]);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== "IPv4" || a.internal) continue;
      const ip = a.address.split(".").map(Number), mask = a.netmask.split(".").map(Number);
      targets.add(ip.map((b, i) => (b & mask[i]) | (~mask[i] & 255)).join("."));
    }
  }
  const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
  await new Promise((res) => sock.bind(0, res));
  sock.setBroadcast(true);
  sock.on("message", (msg, rinfo) => {
    try {
      if (msg.readUInt16LE(0) !== 0x63) return;
      const d = msg.subarray(24);
      const len = d.readUInt16LE(4);
      const item = d.subarray(6, 6 + len);
      const ip = [...item.subarray(6, 10)].join("."); // sockaddr_in starts at item offset 2

      found.set(rinfo.address, { address: rinfo.address, reportedIp: ip, ...parseIdentityAttrs(item, 18) });
    } catch { /* ignore malformed */ }
  });
  const pkt = encap(0x63, 0, Buffer.alloc(0));
  for (const t of targets) sock.send(pkt, PORT, t, () => {});
  await new Promise((r) => setTimeout(r, timeoutMs));
  sock.close();
  return [...found.values()];
}
