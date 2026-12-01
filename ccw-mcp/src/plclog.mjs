// Append-only record of every live PLC write attempt (JSON Lines), independent of the vault.
// Each attempt gets an id; a write that reaches the controller has an "attempt" line written BEFORE the write and a
// "result" line after it, so a crash mid-write still leaves a record. Refused writes get one "refused" line.
// This is an audit trail, not tamper-proof evidence: anything with file access on this PC can edit it.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const newWriteId = () => crypto.randomBytes(6).toString("hex");

/** Appends one record; throws if it cannot (the caller must then NOT write to the controller). */
export function appendWriteLog(file, rec) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = JSON.stringify({ time: new Date().toISOString(), ...rec });
  fs.appendFileSync(file, `${line}\n`, "utf8");
  return line;
}

/** Records, oldest first. Filters: since/until (ISO or ms), ip. Unparseable lines are skipped. */
export function readWriteLog(file, { since, until, ip } = {}) {
  if (!fs.existsSync(file)) return [];
  const t0 = since == null ? -Infinity : new Date(since).getTime();
  const t1 = until == null ? Infinity : new Date(until).getTime();
  const out = [];
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    const t = new Date(r.time).getTime();
    if (!(t >= t0 && t <= t1)) continue;
    if (ip && r.ip && r.ip !== ip) continue;
    out.push(r);
  }
  return out;
}

/**
 * One row per write id: the final state of each attempt (refused / declined / written / failed / unfinished =
 * attempt line without a result, e.g. the server died mid-write).
 */
export function summarizeWrites(records) {
  const byId = new Map();
  for (const r of records) {
    const cur = byId.get(r.id) ?? { id: r.id };
    Object.assign(cur, r);
    if (r.phase === "attempt") { cur.outcome = "unfinished"; cur.startedAt = r.time; }
    byId.set(r.id, cur);
  }
  return [...byId.values()].map((r) => ({ ...r, time: r.startedAt ?? r.time }));
}

/** Does the read-back match what was written? null = unknown (no read-back). */
export function valueHolds(written, after) {
  if (after === undefined || after === null) return null;
  if (typeof written === "number" && typeof after === "number") return Math.abs(written - after) <= Math.max(1e-6, Math.abs(written) * 1e-6);
  return String(written).toLowerCase() === String(after).toLowerCase();
}
