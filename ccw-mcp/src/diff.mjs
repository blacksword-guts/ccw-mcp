// Project diff: two states of a CCW solution (a ccw-mcp backup, the current project or any copy) compared as
// a structured model instead of as files - POUs rung by rung (LD) or line by line (ST), POU locals, global
// variables, I/O aliases/comments, user data types, defines, scan order, controller config files and the
// PanelView project (content hash only: screens live in the encrypted .cha).
// loadSnapshot() reads a solution from disk (offline, CCW may stay open); everything else is pure.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { resolveSolution, parseSolution, controllerProject, resourceDir, findPouFile } from "./solution.mjs";
import { openDb } from "./projectdb.mjs";
import { parseStf, rungToText } from "./ladder.mjs";

const lc = (s) => String(s ?? "").toLowerCase();
// line endings / trailing blanks in comments differ between CCW saves and imports without any real change
const cleanText = (s) => (s == null || s === "" ? null : String(s).replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim() || null);
const IDENT = /[A-Za-z_][A-Za-z0-9_]*/g;
const WRITE_OPS = /^(OTE|OTL|OTU|OTS|OTR|OTN|OTP)\(/;

// Controller files that hold settings (not build output): compared as text.
const CONFIG_FILES = /^(DevicePref|DlgCfg|RcpCfg|MbSrvConf_target|DF1MiscConf2|DF1MiscConf_target2)\.xml$/i;

/** Backup folder name "2026-11-04T04-50-39-048Z_reason" -> ISO time, else null. */
export function backupTime(name) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/.exec(path.basename(String(name)));
  return m ? `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z` : null;
}

/**
 * Which solution a diff side means. spec: "current" (default), "latest" / "latest~N" (newest backup, N back),
 * a backup folder name or unique prefix, an ISO date/time (the first backup taken at or after it = the
 * project as it was before the first change from then on), or a path to a solution/folder.
 * backups = listBackups() result (newest first). Returns { label, path, takenAt, backup }.
 */
export function resolveSide(spec, { current, backups = [] }) {
  const s = String(spec ?? "current").trim();
  if (!s || s === "current") return { label: "current project", path: current, takenAt: null, backup: null };
  const bk = (b) => ({ label: `backup ${b.name}`, path: b.path, takenAt: backupTime(b.name), backup: b.name });
  const latest = /^latest(?:~(\d+))?$/.exec(s);
  if (latest) {
    const b = backups[Number(latest[1] ?? 0)];
    if (!b) throw new Error(backups.length ? `only ${backups.length} backup(s); ${s} does not exist` : "no backups of this solution yet (ccw_backup makes one; every ccw-mcp edit makes one first)");
    return bk(b);
  }
  const exact = backups.find((b) => b.name === s);
  if (exact) return bk(exact);
  if (/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?)?Z?$/.test(s)) {
    const t = new Date(s.replace(" ", "T")).getTime();
    if (Number.isNaN(t)) throw new Error(`bad date: ${s}`);
    const after = backups.filter((b) => backupTime(b.name) && new Date(backupTime(b.name)).getTime() >= t);
    if (!after.length) throw new Error(`no backup taken at or after ${s}`);
    return bk(after[after.length - 1]); // backups are newest first -> the oldest one after t
  }
  const pre = backups.filter((b) => b.name.startsWith(s));
  if (pre.length === 1) return bk(pre[0]);
  if (pre.length > 1) throw new Error(`'${s}' matches ${pre.length} backups: ${pre.slice(0, 5).map((b) => b.name).join(", ")}...`);
  if (fs.existsSync(s)) return { label: path.resolve(s), path: path.resolve(s), takenAt: null, backup: null };
  throw new Error(`'${s}' is not "current", "latest[~N]", a date, a backup name (ccw_list_backups) or a path`);
}

function hashFiles(dir) {
  if (!fs.existsSync(dir)) return null;
  const h = crypto.createHash("sha1");
  const files = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      // Library.pvc holds the absolute project folder - differs between copies without any real change
      else if (e.isFile() && !/^Library\.pvc$/i.test(e.name) && !/UserAccess\.CCW\.tmp$/i.test(e.name)) {
        const fh = crypto.createHash("sha1").update(fs.readFileSync(path.join(d, e.name))).digest("hex");
        files.push({ file: r, hash: fh });
        h.update(`${r}|${fh}\n`);
      }
    }
  };
  walk(dir, "");
  return { hash: h.digest("hex"), files };
}

/** Reads one solution state into a plain snapshot (offline). meta = { label, takenAt, backup }. */
export function loadSnapshot(solution, meta = {}) {
  const slnPath = resolveSolution(solution);
  const sol = parseSolution(slnPath);
  const ctrl = controllerProject(sol);
  const db = openDb(ctrl.dbPath);
  const resDir = resourceDir(ctrl, db.configuration ?? "Micro850", db.resource?.name ?? "Micro850");
  const pous = db.pous.map((p) => {
    const locals = p.type === "program"
      ? db.variables.filter((v) => v.scope === "local" && lc(v.pou) === lc(p.name)).map((v) => ({ name: v.name, type: v.type, direction: v.direction === "internal" ? null : v.direction, initialValue: v.initialValue, retain: v.retain, comment: v.comment }))
      : (db.blockSignature(p.name)?.params ?? []).map((x) => ({ name: x.name, type: x.type, direction: lc(x.direction) === "local" ? null : lc(x.direction), initialValue: x.initialValue, comment: x.comment }));
    const f = findPouFile(resDir, p.name, ".stf");
    const parsed = f ? parseStf(fs.readFileSync(f, "latin1")) : null;
    const out = { name: p.name, type: p.type, language: p.language, order: p.order, comment: cleanText(p.comment), locals, missingSource: !parsed };
    if (parsed?.format === "LD") out.rungs = parsed.rungs.map((r) => ({ comment: cleanText(r.comment), label: r.label, text: rungToText(r) }));
    else if (parsed) out.lines = String(parsed.body ?? "").split(/\r?\n/).map((l) => l.replace(/\s+$/, ""));
    return out;
  });
  const pick = (v) => ({ name: v.name, type: v.type, kind: v.kind, alias: v.alias, initialValue: v.initialValue, retain: v.retain, comment: v.comment, access: v.access, dimensions: v.dimensions ?? null, stringSize: v.stringSize ?? null, wiring: v.wiring, direction: v.direction });
  const config = {};
  for (const f of fs.existsSync(ctrl.camDir) ? fs.readdirSync(ctrl.camDir) : []) if (CONFIG_FILES.test(f)) config[f] = fs.readFileSync(path.join(ctrl.camDir, f), "utf8").replace(/^﻿/, "");
  const hmiProj = sol.projects.find((p) => p.kind === "hmi");
  return {
    label: meta.label ?? slnPath, path: slnPath, takenAt: meta.takenAt ?? null, backup: meta.backup ?? null,
    name: sol.name, controller: { catalog: db.configuration, resource: db.resource?.name ?? null },
    pous,
    globals: db.variables.filter((v) => v.scope === "global" && v.kind !== "io" && v.kind !== "system").map(pick),
    io: db.variables.filter((v) => v.kind === "io").map(pick),
    dataTypes: db.dataTypes.filter((d) => d.user && !/^GENERIC_DEVICE/i.test(d.name)),
    defines: db.defines,
    config,
    hmi: hmiProj ? { project: hmiProj.name, ...hashFiles(path.dirname(hmiProj.file)) } : null,
  };
}

// ---------- sequence diff ----------

/**
 * Longest-common-subsequence diff of two arrays by key. Returns ops [{op:"=",a,b} | {op:"-",a} | {op:"+",b}]
 * (indices into the inputs). Common prefix/suffix are trimmed first, so typical edits stay cheap.
 */
export function diffSeq(A, B, key = (x) => x) {
  const ka = A.map(key), kb = B.map(key);
  let pre = 0;
  while (pre < ka.length && pre < kb.length && ka[pre] === kb[pre]) pre++;
  let suf = 0;
  while (suf < ka.length - pre && suf < kb.length - pre && ka[ka.length - 1 - suf] === kb[kb.length - 1 - suf]) suf++;
  const a = ka.slice(pre, ka.length - suf), b = kb.slice(pre, kb.length - suf);
  const n = a.length, m = b.length;
  const ops = [];
  for (let i = 0; i < pre; i++) ops.push({ op: "=", a: i, b: i });
  if (n * m > 25_000_000) { // too big for the table: everything in the middle replaced
    for (let i = 0; i < n; i++) ops.push({ op: "-", a: pre + i });
    for (let j = 0; j < m; j++) ops.push({ op: "+", b: pre + j });
  } else {
    const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) { ops.push({ op: "=", a: pre + i, b: pre + j }); i++; j++; }
      else if (i < n && (j === m || L[i + 1][j] >= L[i][j + 1])) { ops.push({ op: "-", a: pre + i }); i++; }
      else { ops.push({ op: "+", b: pre + j }); j++; }
    }
  }
  for (let k = 0; k < suf; k++) ops.push({ op: "=", a: ka.length - suf + k, b: kb.length - suf + k });
  return ops;
}

/** Groups non-equal ops into hunks: [{ removed: [aIdx], added: [bIdx], aAt, bAt }]. */
function hunks(ops) {
  const out = [];
  let cur = null, ai = 0, bi = 0;
  for (const o of ops) {
    if (o.op === "=") { cur = null; ai = o.a + 1; bi = o.b + 1; continue; }
    if (!cur) { cur = { removed: [], added: [], aAt: ai, bAt: bi }; out.push(cur); }
    if (o.op === "-") { cur.removed.push(o.a); ai = o.a + 1; } else { cur.added.push(o.b); bi = o.b + 1; }
  }
  return out;
}

/** Rung tokens: instructions, branch markers and whole function-block calls ([TON:T1(IN:=x, ...)]). */
export const rungTokens = (text) => String(text ?? "").match(/\[[^\]]*\]|\S+/g) ?? [];

function similarity(x, y) {
  const a = new Set(rungTokens(x).filter((t) => !/^(BST|NXB|BND)$/.test(t))), b = new Set(rungTokens(y).filter((t) => !/^(BST|NXB|BND)$/.test(t)));
  if (!a.size && !b.size) return 1;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Multiset difference of rung tokens: what a changed rung lost and gained. */
function tokenDelta(x, y) {
  const count = (arr) => arr.reduce((m, t) => m.set(t, (m.get(t) ?? 0) + 1), new Map());
  const ca = count(rungTokens(x)), cb = count(rungTokens(y));
  const removed = [], added = [];
  for (const [t, n] of ca) for (let k = (cb.get(t) ?? 0); k < n; k++) removed.push(t);
  for (const [t, n] of cb) for (let k = (ca.get(t) ?? 0); k < n; k++) added.push(t);
  return { removed, added };
}

/** LD: rung-level changes. A removed + added rung in the same place that look alike count as one changed rung. */
export function diffRungs(A = [], B = []) {
  const key = (r) => `${r.comment ?? ""}\u0001${r.label ?? ""}\u0001${r.text}`;
  const rung = (r, i) => ({ number: i + 1, comment: r.comment ?? null, text: r.text });
  const out = [];
  for (const h of hunks(diffSeq(A, B, key))) {
    const added = [...h.added];
    for (const ai of h.removed) {
      // order-preserving: pair with the most similar not-yet-used added rung, if alike enough
      let best = -1, score = 0.3;
      for (let k = 0; k < added.length; k++) { const sc = A[ai].text === B[added[k]].text ? 1 : similarity(A[ai].text, B[added[k]].text); if (sc >= score) { score = sc; best = k; } }
      if (best < 0) { out.push({ change: "removed", from: rung(A[ai], ai) }); continue; }
      for (const bi of added.splice(0, best)) out.push({ change: "added", to: rung(B[bi], bi) });
      const bi = added.shift();
      const e = { change: "changed", from: rung(A[ai], ai), to: rung(B[bi], bi) };
      if (A[ai].text !== B[bi].text) e.delta = tokenDelta(A[ai].text, B[bi].text);
      else e.commentOnly = true;
      out.push(e);
    }
    for (const bi of added) out.push({ change: "added", to: rung(B[bi], bi) });
  }
  return out;
}

/** ST: line hunks with 1-based line numbers (body lines; CCW's error lines use the same numbering). */
export function diffLines(A = [], B = []) {
  return hunks(diffSeq(A, B, (l) => l.trim())).map((h) => ({
    fromLine: h.aAt + 1, toLine: h.bAt + 1,
    removed: h.removed.map((i) => A[i]), added: h.added.map((i) => B[i]),
  }));
}

// ---------- named-item diff ----------

const norm = (v) => (v == null || v === "" ? null : Array.isArray(v) || typeof v === "object" ? JSON.stringify(v) : String(v));

/** Items keyed by name (case-insensitive): { added, removed, changed: [{ name, changes: [{field, from, to}] }] }. */
export function diffNamed(A = [], B = [], fields) {
  const ma = new Map(A.map((x) => [lc(x.name), x])), mb = new Map(B.map((x) => [lc(x.name), x]));
  const out = { added: [], removed: [], changed: [] };
  for (const [k, a] of ma) {
    const b = mb.get(k);
    if (!b) { out.removed.push(a); continue; }
    const changes = [];
    if (a.name !== b.name) changes.push({ field: "name", from: a.name, to: b.name });
    for (const f of fields ?? [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((x) => x !== "name")) {
      if (norm(a[f]) !== norm(b[f])) changes.push({ field: f, from: a[f] ?? null, to: b[f] ?? null });
    }
    if (changes.length) out.changed.push({ name: b.name, changes });
  }
  for (const [k, b] of mb) if (!ma.has(k)) out.added.push(b);
  return out;
}

const isEmpty = (d) => !d.added.length && !d.removed.length && !d.changed.length;
const VAR_FIELDS = ["type", "alias", "initialValue", "retain", "comment", "access", "dimensions", "stringSize"];
const IO_FIELDS = ["alias", "comment", "type", "wiring"];
const LOCAL_FIELDS = ["type", "direction", "initialValue", "retain", "comment"];

/** Full structured diff of two snapshots (loadSnapshot results). */
export function diffSnapshots(A, B) {
  const side = (s) => ({ label: s.label, path: s.path, takenAt: s.takenAt, backup: s.backup });
  const pa = new Map(A.pous.map((p) => [lc(p.name), p]));
  const pous = [];
  for (const b of B.pous) {
    const a = pa.get(lc(b.name));
    if (!a) { pous.push({ name: b.name, change: "added", type: b.type, language: b.language, locals: b.locals.length, size: b.rungs ? `${b.rungs.length} rungs` : `${b.lines?.length ?? 0} lines`, ...(b.rungs ? { rungs: b.rungs.map((r, i) => ({ change: "added", to: { number: i + 1, comment: r.comment, text: r.text } })) } : { lines: [{ fromLine: 1, toLine: 1, removed: [], added: b.lines ?? [] }] }) }); continue; }
    const meta = ["type", "language", "comment"].filter((f) => norm(a[f]) !== norm(b[f])).map((f) => ({ field: f, from: a[f], to: b[f] }));
    const locals = diffNamed(a.locals, b.locals, LOCAL_FIELDS);
    const e = { name: b.name, change: "changed", type: b.type, language: b.language };
    if (meta.length) e.meta = meta;
    if (!isEmpty(locals)) e.locals = locals;
    if (a.rungs && b.rungs) { const r = diffRungs(a.rungs, b.rungs); if (r.length) e.rungs = r; }
    else if (a.lines && b.lines) { const l = diffLines(a.lines, b.lines); if (l.length) e.lines = l; }
    else if ((a.rungs || a.lines) && (b.rungs || b.lines)) { e.languageChanged = true; e.lines = diffLines(a.lines ?? a.rungs.map((r) => r.text), b.lines ?? b.rungs.map((r) => r.text)); }
    if (e.meta || e.locals || e.rungs || e.lines) pous.push(e);
  }
  for (const a of A.pous) if (!B.pous.some((b) => lc(b.name) === lc(a.name))) pous.push({ name: a.name, change: "removed", type: a.type, language: a.language });

  const programs = (s) => s.pous.filter((p) => p.type === "program").sort((x, y) => x.order - y.order).map((p) => p.name);
  const oa = programs(A).filter((n) => programs(B).some((m) => lc(m) === lc(n))), ob = programs(B).filter((n) => oa.some((m) => lc(m) === lc(n)));
  const scanOrder = oa.map(lc).join(",") !== ob.map(lc).join(",") ? { from: programs(A), to: programs(B) } : null;

  const config = [];
  for (const f of new Set([...Object.keys(A.config ?? {}), ...Object.keys(B.config ?? {})])) {
    const x = A.config?.[f], y = B.config?.[f];
    if (x === y) continue;
    config.push({ file: f, change: x == null ? "added" : y == null ? "removed" : "changed", ...(x != null && y != null ? { lines: diffLines(x.split(/\r?\n/), y.split(/\r?\n/)) } : {}) });
  }

  let hmi = null;
  if (A.hmi || B.hmi) {
    if (!A.hmi) hmi = { change: "added", project: B.hmi.project };
    else if (!B.hmi) hmi = { change: "removed", project: A.hmi.project };
    else if (A.hmi.hash !== B.hmi.hash) {
      const fa = new Map(A.hmi.files.map((f) => [f.file, f.hash])), fb = new Map(B.hmi.files.map((f) => [f.file, f.hash]));
      hmi = { change: "changed", project: B.hmi.project, files: [...new Set([...fa.keys(), ...fb.keys()])].filter((f) => fa.get(f) !== fb.get(f)), note: "PanelView screens live in the encrypted .cha: only the fact that it changed is known offline. Compare screens in CCW (or ccw_hmi_info on each side)." };
    }
  }

  const globals = diffNamed(A.globals, B.globals, VAR_FIELDS);
  const io = diffNamed(A.io, B.io, IO_FIELDS);
  const dataTypes = diffNamed(A.dataTypes, B.dataTypes);
  const defines = diffNamed(A.defines, B.defines);
  const count = (d) => ({ added: d.added.length, removed: d.removed.length, changed: d.changed.length });
  const rungCount = (k) => pous.reduce((n, p) => n + (p.rungs ?? []).filter((r) => r.change === k).length, 0);
  const summary = {
    pous: { added: pous.filter((p) => p.change === "added").length, removed: pous.filter((p) => p.change === "removed").length, changed: pous.filter((p) => p.change === "changed").length },
    rungs: { added: rungCount("added"), removed: rungCount("removed"), changed: rungCount("changed") },
    stLines: pous.reduce((n, p) => n + (p.change === "changed" ? (p.lines ?? []).reduce((k, h) => k + Math.max(h.removed.length, h.added.length), 0) : 0), 0),
    globals: count(globals), io: count(io), dataTypes: count(dataTypes), defines: count(defines),
    scanOrderChanged: !!scanOrder, configFiles: config.length, hmi: hmi?.change ?? "unchanged",
  };
  const identical = !pous.length && isEmpty(globals) && isEmpty(io) && isEmpty(dataTypes) && isEmpty(defines) && !scanOrder && !config.length && !hmi;
  return { from: side(A), to: side(B), identical, summary, pous, globals, io, dataTypes, defines, scanOrder, config, hmi };
}

// ---------- impact ----------

/** Identifiers in changed logic: every name in a changed/added/removed rung or ST line, plus written names. */
export function namesInChanges(diff) {
  const read = new Set(), written = new Set();
  const fromText = (t) => { for (const w of String(t ?? "").match(IDENT) ?? []) read.add(w); };
  for (const p of diff.pous) {
    for (const r of p.rungs ?? []) for (const side of [r.from, r.to]) {
      if (!side) continue;
      for (const tok of rungTokens(side.text)) {
        fromText(tok); // op names (XIC, TON ...) come along too; callers keep only known variables
        if (WRITE_OPS.test(tok)) { const m = /\(([^){]+)/.exec(tok); if (m) written.add(m[1]); }
        for (const m of tok.matchAll(/\w+=>([A-Za-z_][\w.]*)/g)) written.add(m[1].split(".")[0]);
      }
    }
    for (const h of p.lines ?? []) for (const l of [...h.removed, ...h.added]) {
      const code = l.replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\/\/.*$/, "").replace(/'[^']*'/g, " ");
      fromText(code);
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)[\w.[\]]*\s*:=/.exec(code);
      if (m) written.add(m[1]);
    }
  }
  return { read, written };
}

/**
 * Where else names are used in a snapshot: [{ name, kind, usedIn: [{pou, where, write}] }] for names that are
 * globals or I/O points (or their aliases). Shows what a change can reach beyond the lines that changed.
 */
export function usageOf(snap, names) {
  const known = new Map();
  for (const v of snap.globals) known.set(lc(v.name), { name: v.name, kind: "global", type: v.type });
  for (const v of snap.io) { known.set(lc(v.name), { name: v.name, kind: "io", type: v.type, alias: v.alias, address: v.wiring }); if (v.alias) known.set(lc(v.alias), { name: v.alias, kind: "io alias", type: v.type, point: v.name, address: v.wiring }); }
  const want = new Map();
  for (const n of names) { const k = known.get(lc(n)); if (k) want.set(lc(k.name), { ...k, usedIn: [] }); }
  for (const p of snap.pous) {
    (p.rungs ?? []).forEach((r, i) => {
      for (const tok of rungTokens(r.text)) for (const w of tok.match(IDENT) ?? []) {
        const e = want.get(lc(w));
        if (!e) continue;
        const write = (WRITE_OPS.test(tok) && new RegExp(`\\(${w}[){]`).test(tok)) || new RegExp(`=>${w}\\b`).test(tok);
        if (!e.usedIn.some((u) => u.pou === p.name && u.where === `rung ${i + 1}` && u.write === write)) e.usedIn.push({ pou: p.name, where: `rung ${i + 1}`, write });
      }
    });
    (p.lines ?? []).forEach((l, i) => {
      const code = l.replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\/\/.*$/, "");
      const lhs = /^\s*([A-Za-z_][A-Za-z0-9_]*)[\w.[\]]*\s*:=/.exec(code)?.[1];
      for (const w of new Set(code.match(IDENT) ?? [])) {
        const e = want.get(lc(w));
        if (e) e.usedIn.push({ pou: p.name, where: `line ${i + 1}`, write: lc(lhs) === lc(w) });
      }
    });
  }
  return [...want.values()];
}

// ---------- Markdown ----------

const code = (s) => `\`${String(s ?? "").replace(/`/g, "'")}\``;
const rungMd = (t) => (t ? code(t) : "_(empty rung)_");
const val = (v) => (v == null || v === "" ? "_(none)_" : Array.isArray(v) || typeof v === "object" ? code(JSON.stringify(v)) : code(v));

function namedMd(title, d, describe = (x) => code(x.type ?? "")) {
  if (isEmpty(d)) return [];
  const out = [`### ${title}`, ""];
  for (const x of d.added) out.push(`- **added** ${code(x.name)} ${describe(x)}`);
  for (const x of d.removed) out.push(`- **removed** ${code(x.name)} ${describe(x)}`);
  for (const x of d.changed) out.push(`- **changed** ${code(x.name)}: ${x.changes.map((c) => `${c.field} ${val(c.from)} → ${val(c.to)}`).join("; ")}`);
  out.push("");
  return out;
}

/** The diff as Markdown (for a change review, a PR description or the change report). */
export function diffToMarkdown(diff, { maxLines = 400 } = {}) {
  const s = diff.summary;
  const out = [`**From:** ${diff.from.label}${diff.from.takenAt ? ` (${diff.from.takenAt.slice(0, 16).replace("T", " ")} UTC)` : ""}  `, `**To:** ${diff.to.label}${diff.to.takenAt ? ` (${diff.to.takenAt.slice(0, 16).replace("T", " ")} UTC)` : ""}`, ""];
  if (diff.identical) return [...out, "No differences in logic, variables, I/O, data types, defines, controller settings or the PanelView project.", ""].join("\n");
  out.push(
    `| Area | Added | Removed | Changed |`, `|---|---|---|---|`,
    `| POUs | ${s.pous.added} | ${s.pous.removed} | ${s.pous.changed} |`,
    `| LD rungs | ${s.rungs.added} | ${s.rungs.removed} | ${s.rungs.changed} |`,
    `| Global variables | ${s.globals.added} | ${s.globals.removed} | ${s.globals.changed} |`,
    `| I/O points | ${s.io.added} | ${s.io.removed} | ${s.io.changed} |`,
    `| Data types | ${s.dataTypes.added} | ${s.dataTypes.removed} | ${s.dataTypes.changed} |`,
    `| Defines | ${s.defines.added} | ${s.defines.removed} | ${s.defines.changed} |`, "",
    `ST lines changed: ${s.stLines} · scan order ${s.scanOrderChanged ? "**changed**" : "unchanged"} · controller settings files changed: ${s.configFiles} · PanelView: ${s.hmi}`, "",
  );
  let budget = maxLines;
  const push = (...lines) => { for (const l of lines) { if (budget-- > 0) out.push(l); else if (budget === -1) out.push("", "_… diff truncated - see the JSON result (ccw_diff) for the rest._", ""); } };
  if (diff.pous.length) {
    out.push("### POUs", "");
    for (const p of diff.pous) {
      push(`#### ${p.name} (${p.change}, ${p.language} ${String(p.type).replace("_", " ")})`, "");
      if (p.change === "removed") { push("POU deleted.", ""); continue; }
      for (const m of p.meta ?? []) push(`- ${m.field}: ${val(m.from)} → ${val(m.to)}`);
      if (p.locals) for (const l of namedMd("Local variables", p.locals).slice(2)) push(l.replace(/^### .*/, ""));
      for (const r of p.rungs ?? []) {
        if (r.change === "added") push(`- **rung ${r.to.number} added**${r.to.comment ? ` _(${r.to.comment})_` : ""}`, `  ${rungMd(r.to.text)}`);
        else if (r.change === "removed") push(`- **rung ${r.from.number} removed**${r.from.comment ? ` _(${r.from.comment})_` : ""}`, `  ${rungMd(r.from.text)}`);
        else if (r.commentOnly) push(`- rung ${r.to.number}: comment ${val(r.from.comment)} → ${val(r.to.comment)}`);
        else push(`- **rung ${r.from.number}${r.to.number !== r.from.number ? ` (now ${r.to.number})` : ""} changed**${r.to.comment ? ` _(${r.to.comment})_` : ""}`, `  - before: \`${r.from.text}\``, `  - after: \`${r.to.text}\``, ...(r.delta ? [`  - ${[r.delta.removed.length ? `removed ${r.delta.removed.map(code).join(" ")}` : "", r.delta.added.length ? `added ${r.delta.added.map(code).join(" ")}` : ""].filter(Boolean).join("; ")}`] : []));
      }
      if (p.lines?.length) {
        push("```diff");
        for (const h of p.lines) {
          push(`@@ line ${h.fromLine} -> ${h.toLine} @@`);
          for (const l of h.removed) push(`- ${l}`);
          for (const l of h.added) push(`+ ${l}`);
        }
        push("```");
      }
      push("");
    }
  }
  if (diff.scanOrder) push("### Scan order", "", `- before: ${diff.scanOrder.from.join(" → ")}`, `- after: ${diff.scanOrder.to.join(" → ")}`, "");
  for (const l of [
    ...namedMd("Global variables", diff.globals),
    ...namedMd("I/O points", diff.io, (x) => `${code(x.wiring ?? "")}${x.alias ? ` alias ${code(x.alias)}` : ""}`),
    ...namedMd("Data types", diff.dataTypes, (x) => code(x.class ?? "")),
    ...namedMd("Defines", diff.defines, (x) => code(x.value ?? "")),
  ]) push(l);
  if (diff.config.length) {
    push("### Controller settings", "");
    for (const c of diff.config) {
      push(`- ${code(c.file)} ${c.change}`);
      if (c.lines?.length) { push("```diff"); for (const h of c.lines.slice(0, 10)) { for (const l of h.removed) push(`- ${l.trim()}`); for (const l of h.added) push(`+ ${l.trim()}`); } push("```"); }
    }
    push("");
  }
  if (diff.hmi) push("### PanelView", "", `${diff.hmi.change}${diff.hmi.files ? ` (${diff.hmi.files.map(code).join(", ")})` : ""}. ${diff.hmi.note ?? ""}`, "");
  return out.join("\n");
}
