// Runs bridge/CcwBridge.exe (CCW Automation Interface, .NET/x86) and handles its quirks:
//  - the solution must sit in a folder with the same name as the .ccwsln -> we use a junction otherwise
//  - CCW holds an exclusive lock while the solution is open in the GUI
//  - booting CCW's CAM environment costs ~30 s per process -> the bridge runs as a long-lived `serve`
//    process (one per kind: controller, hmi), so only the first call pays it (prewarmBridge pays it early)
//  - reading the PanelView tree costs ~15 s -> hmiDump caches it on disk and patches only what a write touched
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BRIDGE_EXE = path.join(HERE, "..", "bridge", "CcwBridge.exe");
export const DATA_DIR = process.env.CCW_MCP_DATA_DIR || path.join(process.env.LOCALAPPDATA || os.tmpdir(), "ccw-mcp");
const ONESHOT = process.env.CCW_BRIDGE_ONESHOT === "1"; // old behaviour: one process per call
const IDLE_MS = Number(process.env.CCW_BRIDGE_IDLE_MIN ?? 60) * 60_000; // stop an unused bridge process after this
const RESULT = "@@CCWBRIDGE@@";

function readUtf16(file) {
  const b = fs.readFileSync(file);
  return b[0] === 0xff && b[1] === 0xfe ? b.subarray(2).toString("utf16le") : b.toString("utf8");
}

/** Keeps only the projects whose .acfproj path satisfies `keep`, plus their configuration lines. */
function filterSln(text, keep) {
  const dropGuids = [];
  const out = text.replace(/Project\("\{[^}]+\}"\)\s*=\s*"[^"]+",\s*"([^"]+)",\s*"\{([^}]+)\}"[\s\S]*?EndProject\r?\n/g, (blk, rel, guid) => {
    if (keep(rel)) return blk;
    dropGuids.push(guid.toLowerCase());
    return "";
  });
  return out.split(/\r?\n/).filter((l) => !dropGuids.some((g) => l.toLowerCase().includes(`{${g}}`))).join("\r\n");
}

function writeUtf16(file, text) {
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]));
}

const slnHash = (slnPath) => crypto.createHash("sha1").update(path.dirname(slnPath).toLowerCase()).digest("hex").slice(0, 10);

// The HMI stage is a COPY that a bridge process keeps open between calls, so each Node process (MCP server,
// screen editor, simulator) and each of its HMI bridge processes (main, scratch) gets its own; the
// controller stage is only a junction and is never kept open.
function stageRoot(slnPath, kind, tag = "") {
  const dir = kind === "hmi" ? `${slnHash(slnPath)}-hmi-${process.pid}${tag ? `-${tag}` : ""}` : `${slnHash(slnPath)}-${kind}`;
  return path.join(DATA_DIR, "stage", dir, path.basename(slnPath, ".ccwsln"));
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

/** Removes HMI stages left behind by Node processes that are gone (and the pre-daemon "<hash>-hmi"). */
function cleanDeadHmiStages(slnPath) {
  const dir = path.join(DATA_DIR, "stage");
  if (!fs.existsSync(dir)) return;
  const re = new RegExp(`^${slnHash(slnPath)}-hmi(?:-(\\d+)(?:-\\w+)?)?$`);
  for (const n of fs.readdirSync(dir)) {
    const m = n.match(re);
    if (m && (!m[1] || (Number(m[1]) !== process.pid && !pidAlive(Number(m[1]))))) {
      try { fs.rmSync(path.join(dir, n), { recursive: true, force: true }); } catch { /* still in use */ }
    }
  }
}

/**
 * Builds the solution the Automation Interface is allowed to see. The AI rewrites the PanelView .cha on
 * open/close, and that project's Library.pvc holds an ABSOLUTE folder (often another copy of the project),
 * so the HMI project must never be in a solution the bridge opens for controller work.
 *  - "controller": staged folder <SolName>/ with a controller-only .ccwsln + a junction to the real
 *    controller project folder (edits land in the real project; also satisfies the folder==name rule).
 *  - "hmi": throwaway COPY of the HMI project with Library.pvc repointed at the copy.
 */
export function aiSolutionPath(slnPath, kind = "controller", tag = "") {
  const text = readUtf16(slnPath);
  const root = stageRoot(slnPath, kind, tag);
  const slnOut = path.join(root, path.basename(slnPath));
  const projects = [...text.matchAll(/Project\("\{[^}]+\}"\)\s*=\s*"[^"]+",\s*"([^"]+)"/g)].map((m) => m[1]);
  const isHmi = (rel) => {
    const f = path.join(path.dirname(slnPath), rel);
    return fs.existsSync(f) && /<CAMProjectFile>[^<]*\.pvc<\/CAMProjectFile>/i.test(readUtf16(f));
  };
  if (kind === "hmi") {
    cleanDeadHmiStages(slnPath);
    fs.rmSync(path.dirname(root), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  fs.mkdirSync(root, { recursive: true });
  for (const rel of projects) {
    const top = rel.split(/[\\/]/)[0];
    const src = path.join(path.dirname(slnPath), top), dst = path.join(root, top);
    if (kind === "controller" && !isHmi(rel)) {
      if (!fs.existsSync(dst)) fs.symlinkSync(src, dst, "junction");
    } else if (kind === "hmi" && isHmi(rel)) {
      fs.cpSync(src, dst, { recursive: true });
      for (const pvc of fs.readdirSync(dst).filter((f) => f.toLowerCase().endsWith(".pvc"))) {
        const p = path.join(dst, pvc);
        const parts = fs.readFileSync(p, "latin1").trim().split(";");
        parts[2] = dst;
        fs.writeFileSync(p, parts.join(";") + "\r\n", "latin1");
      }
    }
  }
  writeUtf16(slnOut, filterSln(text, (rel) => (kind === "hmi" ? isHmi(rel) : !isHmi(rel))));
  return slnOut;
}

/** True when CCW holds the real solution's lock file open. */
function lockedByCcw(slnPath) {
  const lock = path.join(path.dirname(slnPath), "UserAccess.CCW.tmp");
  if (!fs.existsSync(lock)) return false;
  try { fs.closeSync(fs.openSync(lock, "r+")); return false; } catch { return true; }
}

export function ccwProcesses() {
  try {
    const out = execFileSync("tasklist", ["/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
    return out.split(/\r?\n/).map((l) => l.split('","')[0]?.replace(/^"/, "")).filter((n) => /^(CCW\.Shell|Micro800Sim)\.exe$/i.test(n || ""));
  } catch { return []; }
}

function bridgeError(errors) {
  const msg = [].concat(errors).join(" | ");
  const hint = /open by another process|UserAccess\.CCW\.tmp/i.test(msg)
    ? " -> The solution is open in CCW. Close it in CCW (or use ccw_ccw_status) and retry."
    : "";
  return new Error(msg + hint);
}

// ---------- long-lived bridge processes ----------

/** Waits for p, at most ms (the timer keeps Node alive meanwhile: the bridge process itself is unref'd). */
function within(p, ms) {
  let timer;
  return Promise.race([p, new Promise((r) => { timer = setTimeout(r, ms); })]).finally(() => clearTimeout(timer));
}

class BridgeProcess {
  constructor(kind, tag = "") {
    this.kind = kind;
    this.tag = tag; // HMI stage folder suffix
    this.stage = { sln: null, fp: null }; // HMI: which real solution its copy is of, and the real files' fingerprint then
    this.proc = null;
    this.queue = Promise.resolve();
    this.openSln = null; // staged solution the process keeps open (hmi only)
    this.calls = 0;
    this.onDiscard = null;
  }

  status() {
    return { running: !!this.proc, pid: this.proc?.pid ?? null, openSolution: this.openSln, calls: this.calls };
  }

  /** Runs fn(this) after every earlier job of this process has finished. */
  run(fn) {
    const job = this.queue.then(() => fn(this), () => fn(this));
    this.queue = job.catch(() => {});
    return job;
  }

  start() {
    if (this.proc) return this.ready;
    const proc = spawn(BRIDGE_EXE, ["serve"], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    this.proc = proc;
    this.openSln = null;
    this.pending = new Map();
    this.stderr = "";
    this.exited = new Promise((resolve) => proc.once("close", resolve));
    this.ready = new Promise((resolve, reject) => { this.readyWait = { resolve, reject }; });
    this.ready.catch(() => {});
    readline.createInterface({ input: proc.stdout }).on("line", (line) => {
      if (!line.startsWith(RESULT)) return;
      let msg;
      try { msg = JSON.parse(line.slice(RESULT.length)); } catch { return; }
      if (msg.ready) return this.readyWait.resolve();
      const p = this.pending.get(msg.id);
      if (p) { this.pending.delete(msg.id); p(msg); }
    });
    proc.stderr.on("data", (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    const gone = (why) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.openSln = null;
      clearTimeout(this.idle);
      const err = new Error(`CCW bridge process ${why}${this.stderr ? `: ${this.stderr.slice(-1500)}` : ""}`);
      this.readyWait.reject(err);
      for (const p of this.pending.values()) p({ ok: false, error: [err.message] });
      this.pending.clear();
      if (this.discarding && this.onDiscard) setImmediate(this.onDiscard);
      this.discarding = false;
    };
    proc.on("error", (e) => gone(`could not start (${e.message})`));
    proc.on("close", (code) => gone(`exited (code ${code})`));
    // Never keep a Node process alive just for the bridge: it exits by itself when our stdin closes.
    proc.unref();
    for (const s of [proc.stdin, proc.stdout, proc.stderr]) s.unref?.();
    // ...but while we wait for it to come up, this (ref'd) timer keeps us alive.
    const startTimer = setTimeout(() => { if (this.proc === proc) { proc.kill(); gone("did not start within 2 min"); } }, 120_000);
    this.ready.then(() => clearTimeout(startTimer), () => clearTimeout(startTimer));
    return this.ready;
  }

  /** One request. Only call inside run(). */
  async call(cmd, sln, args = {}, { keepOpen = false, discard = "close", timeoutMs = 10 * 60_000 } = {}) {
    await this.start();
    const proc = this.proc;
    const id = ++this.calls;
    clearTimeout(this.idle);
    const msg = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        proc.kill();
        resolve({ ok: false, error: [`CCW bridge timed out after ${Math.round(timeoutMs / 1000)} s (${cmd})`] });
      }, timeoutMs);
      this.pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
      proc.stdin.write(JSON.stringify({ id, cmd, sln, args, keepOpen, discard }) + "\n");
    });
    if (this.proc === proc) {
      this.openSln = msg.kept ? sln : null;
      if (msg.exiting) {
        // The process threw away unsaved in-memory edits by exiting; wait so the next request starts clean.
        this.discarding = true;
        await within(this.exited, 15_000);
      }
      if (this.proc === proc) {
        this.idle = setTimeout(() => this.stop(), IDLE_MS);
        this.idle.unref();
      }
    }
    if (!msg.ok) throw bridgeError(msg.error);
    return msg.result;
  }

  /** Ends the process. An open HMI stage is a throwaway copy: nothing is lost. */
  async stop() {
    const proc = this.proc;
    if (!proc) return;
    proc.kill();
    await within(this.exited, 10_000);
  }
}

// hmi = keeps the HMI copy open and does all real work; hmiScratch = started on the first dry run / schema
// probe, which leave unsaved edits in memory that only a process exit drops (~6 s to reopen) - so they never
// cost the main HMI process its open project.
const procs = { controller: new BridgeProcess("controller"), hmi: new BridgeProcess("hmi"), hmiScratch: new BridgeProcess("hmi", "scratch") };

/** Which bridge processes are running (for ccw_ccw_status). */
export function bridgeStatus() {
  return {
    mode: ONESHOT ? "one process per call (CCW_BRIDGE_ONESHOT=1)" : "long-lived",
    controller: procs.controller.status(), hmi: procs.hmi.status(), hmiScratch: procs.hmiScratch.status(),
  };
}

/** Stops the bridge processes (they also stop by themselves when this process exits or after the idle time). */
export async function stopBridges() {
  await Promise.all(Object.values(procs).map((p) => p.stop()));
}

/** Relative paths of all files under dir. (fs.readdirSync {recursive:true} throws ENOTDIR on Node 24/Windows
 *  for folders with spaces, e.g. "PVc Project".) */
function listFiles(dir, rel = "") {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) out.push(...listFiles(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

/** Top-level HMI project folders of a solution: [{ real, staged }] (staged = the main HMI process's copy). */
export function hmiFolders(slnPath, tag = "") {
  const text = readUtf16(slnPath);
  const tops = new Set();
  for (const m of text.matchAll(/Project\("\{[^}]+\}"\)\s*=\s*"[^"]+",\s*"([^"]+)"/g)) {
    const f = path.join(path.dirname(slnPath), m[1]);
    if (fs.existsSync(f) && /<CAMProjectFile>[^<]*\.pvc<\/CAMProjectFile>/i.test(readUtf16(f))) tops.add(m[1].split(/[\\/]/)[0]);
  }
  const root = stageRoot(slnPath, "hmi", tag);
  return [...tops].map((t) => ({ real: path.join(path.dirname(slnPath), t), staged: path.join(root, t) }));
}

/** Changes whenever a file of the real HMI project changes (size or mtime). */
export function hmiFingerprint(slnPath) {
  const h = crypto.createHash("sha1");
  for (const { real } of hmiFolders(slnPath)) {
    if (!fs.existsSync(real)) continue;
    for (const f of listFiles(real).sort()) {
      const st = fs.statSync(path.join(real, f));
      h.update(`${f}|${st.size}|${st.mtimeMs}\n`);
    }
  }
  return h.digest("hex");
}

/** Staged HMI solution for this request: reused while the real HMI is unchanged, else copied afresh. */
async function prepareHmiStage(bp, slnPath) {
  const fp = hmiFingerprint(slnPath);
  const slnOut = path.join(stageRoot(slnPath, "hmi", bp.tag), path.basename(slnPath));
  if (bp.stage.sln === slnPath && bp.stage.fp === fp && fs.existsSync(slnOut)) {
    if (bp.openSln !== slnOut) {
      // a process that closed or dropped the stage can leave its lock file behind
      try { fs.rmSync(path.join(path.dirname(slnOut), "UserAccess.CCW.tmp"), { force: true }); } catch { /* in use */ }
    }
    return slnOut;
  }
  if (bp.openSln) await bp.stop(); // it holds an outdated copy (or another solution) open
  aiSolutionPath(slnPath, "hmi", bp.tag);
  bp.stage = { sln: slnPath, fp };
  return slnOut;
}

// One process per call (CCW_BRIDGE_ONESHOT=1): the pre-daemon behaviour, kept as a fallback.
function runOneShot(command, slnPath, args, timeoutMs) {
  const argv = [command];
  if (slnPath) argv.push(aiSolutionPath(slnPath, command.startsWith("hmi-") ? "hmi" : "controller"));
  return new Promise((resolve, reject) => {
    const child = execFile(BRIDGE_EXE, argv, { timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const line = String(stdout).split(/\r?\n/).find((l) => l.startsWith(RESULT));
      if (!line) return reject(new Error(`Bridge produced no result${err ? ` (${err.message})` : ""}: ${String(stderr || stdout).slice(-2000)}`));
      const res = JSON.parse(line.slice(RESULT.length));
      if (!res.ok) return reject(bridgeError(res.error));
      resolve(res.result);
    });
    child.stdin.end(JSON.stringify(args));
  });
}

/**
 * Runs one bridge command. Controller commands open the staged controller solution and close it again
 * (~1 s once the process is warm). hmi-* commands (and kind:"hmi") run on this process's HMI copy, which
 * stays open between calls while the real HMI files are unchanged; dry runs and schema probes (and
 * scratch:true) run on a second copy in their own process.
 */
export async function runBridge(command, slnPath, args = {}, { timeoutMs = 10 * 60 * 1000, kind, scratch } = {}) {
  if (!fs.existsSync(BRIDGE_EXE)) throw new Error(`Bridge not built: ${BRIDGE_EXE}. Run: npm run build:bridge`);
  // We open a staged solution, so the AI's own "already open" lock check no longer sees CCW - check here.
  if (slnPath && lockedByCcw(slnPath)) {
    throw new Error("The solution is open in CCW (UserAccess.CCW.tmp is locked). Close it in CCW and retry.");
  }
  if (ONESHOT) return runOneShot(command, slnPath, args, timeoutMs);
  const hmi = (kind ?? (command.startsWith("hmi-") ? "hmi" : "controller")) === "hmi";
  if (!hmi || !slnPath) {
    return procs.controller.run((bp) => bp.call(command, slnPath ? aiSolutionPath(slnPath, "controller") : null, args, { timeoutMs }));
  }
  const discards = (command === "hmi-apply" && args.dryRun) || (command === "hmi-schema" && args.probeDevices);
  const bp = (scratch ?? discards) ? procs.hmiScratch : procs.hmi;
  return bp.run(async () => bp.call(command, await prepareHmiStage(bp, slnPath), args, { keepOpen: true, discard: "exit", timeoutMs }));
}

// A process that dropped unsaved edits by exiting (dry run, probe, failed or aborted write): reopen its copy now.
for (const bp of [procs.hmi, procs.hmiScratch]) {
  bp.onDiscard = () => {
    const sln = bp.stage.sln;
    if (sln && fs.existsSync(sln)) runBridge("warm", sln, {}, { kind: "hmi", scratch: bp === procs.hmiScratch }).catch(() => {});
  };
}

/**
 * Starts the bridge processes in the background so the first real call is fast: boots CCW's CAM
 * environment with the controller solution and opens the HMI copy (and reads the PanelView tree into the
 * dump cache if it is out of date); scratch:true also opens the dry-run copy. No-op off Windows, without the bridge, when CCW has the solution
 * open, or with CCW_BRIDGE_PREWARM=0.
 */
export function prewarmBridge(slnPath, { controller = true, hmi = true, scratch = false } = {}) {
  if (ONESHOT || process.env.CCW_BRIDGE_PREWARM === "0" || process.platform !== "win32") return false;
  if (!slnPath || !fs.existsSync(slnPath) || !fs.existsSync(BRIDGE_EXE) || lockedByCcw(slnPath)) return false;
  if (controller) runBridge("warm", slnPath).catch(() => {});
  try {
    if ((hmi || scratch) && hmiFolders(slnPath).length) {
      if (hmi && !procs.hmi.proc) {
        const fresh = readDumpCache(slnPath)?.fp === hmiFingerprint(slnPath);
        (fresh ? runBridge("warm", slnPath, {}, { kind: "hmi" }) : hmiDump(slnPath)).catch(() => {});
      }
      if (scratch && !procs.hmiScratch.proc) runBridge("warm", slnPath, {}, { kind: "hmi", scratch: true }).catch(() => {}); // for dry runs
    }
  } catch { /* unreadable solution: the real call reports it */ }
  return true;
}

// ---------- PanelView tree cache ----------

const DUMP_DEPTH = 12;
const dumpsInFlight = new Map();
const dumpCacheFile = (slnPath) => path.join(DATA_DIR, "hmi-dump", `${slnHash(slnPath)}.json`);

function readDumpCache(slnPath) {
  try { const c = JSON.parse(fs.readFileSync(dumpCacheFile(slnPath), "utf8")); return c.v === 1 ? c : null; } catch { return null; }
}

function writeDumpCache(slnPath, fp, dump) {
  fs.mkdirSync(path.dirname(dumpCacheFile(slnPath)), { recursive: true });
  fs.writeFileSync(dumpCacheFile(slnPath), JSON.stringify({ v: 1, fp, sln: slnPath, at: new Date().toISOString(), dump }));
}

/** Same cut as the bridge's DumpData(node, depth, max): children below `max` become "N (truncated)". */
export function truncateDump(node, max, depth = 0) {
  if (!node || !Array.isArray(node.children) || !node.children.length) return node;
  if (depth >= max) return { ...node, children: `${node.children.length} (truncated)` };
  return { ...node, children: node.children.map((c) => truncateDump(c, max, depth + 1)) };
}

/**
 * Bridge `hmi-dump` result ({ChaFilePath, Order, Data}), from the cache while the real HMI files are
 * unchanged (instant), else read from CCW (~15 s) and cached. depth > 12 always reads from CCW.
 */
export async function hmiDump(slnPath, { depth = DUMP_DEPTH, refresh = false } = {}) {
  if (ONESHOT || depth > DUMP_DEPTH) return runBridge("hmi-dump", slnPath, { depth });
  const fp = hmiFingerprint(slnPath);
  const cached = refresh ? null : readDumpCache(slnPath);
  let dump = cached?.fp === fp ? cached.dump : null;
  if (!dump) {
    // one full read per HMI state, however many callers (prewarm + the first tool call) ask at once
    const key = `${slnPath}|${fp}`;
    let p = dumpsInFlight.get(key);
    if (!p) {
      p = runBridge("hmi-dump", slnPath, { depth: DUMP_DEPTH }).then((d) => { writeDumpCache(slnPath, fp, d); return d; });
      dumpsInFlight.set(key, p);
      p.finally(() => dumpsInFlight.delete(key)).catch(() => {});
    }
    dump = await p;
  }
  return depth === DUMP_DEPTH ? dump : { ...dump, Data: truncateDump(dump.Data, depth) };
}

/** Patches a full dump with a bridge `hmi-dump {parts}` result; null when the two don't line up. */
export function mergeDumpParts(dump, parts) {
  if (!dump?.Data || !Array.isArray(dump.Order) || JSON.stringify(dump.Order) !== JSON.stringify(parts.Order)) return null;
  const root = structuredClone(dump.Data);
  if (!Array.isArray(root.children) || root.children.length !== dump.Order.length) return null;
  for (const [cls, node] of Object.entries(parts.Managers ?? {})) {
    const i = dump.Order.indexOf(cls);
    if (i < 0) return null;
    root.children[i] = node;
  }
  const si = dump.Order.findIndex((c) => /ScreenManager$/.test(c));
  if (si >= 0 && !parts.Managers?.[dump.Order[si]]) {
    const sm = root.children[si];
    const old = new Map((Array.isArray(sm.children) ? sm.children : []).map((n) => [n.props?.Name, n]));
    const kids = [];
    for (const name of parts.ScreenOrder ?? []) {
      const n = parts.Screens?.[name] ?? old.get(name);
      if (!n) return null;
      kids.push(n);
    }
    if (kids.length) sm.children = kids; else delete sm.children;
  }
  return { ...dump, ChaFilePath: parts.ChaFilePath ?? dump.ChaFilePath, Data: root };
}

/** What an hmi-apply spec can have changed, as an hmi-dump {parts} request. */
export function touchedParts(spec) {
  const managers = [];
  if ((spec.externalTags?.length ?? 0) + (spec.memoryTags?.length ?? 0) + (spec.deleteTags?.length ?? 0)) managers.push("GraphicTerminalTagManager");
  if (spec.alarms?.length || spec.replaceAlarms) managers.push("GraphicTerminalAlarmManager");
  const screens = [...new Set((spec.screens ?? []).map((s) => s.props?.Name).filter(Boolean))];
  return { managers, screens };
}

/**
 * Runs an HMI write command (e.g. hmi-apply) on the throwaway HMI copy, then copies the saved HMI files
 * back into the real HMI project folder. Library.pvc is never copied back (it points at the copy).
 * The dump cache is then patched with just the screens/tags/alarms the write touched.
 * Caller is responsible for the backup (writeOp).
 */
export async function runHmiWrite(command, slnPath, args = {}) {
  const fpBefore = ONESHOT ? null : hmiFingerprint(slnPath);
  const res = await runBridge(command, slnPath, args);
  if (!res.saved) return res;
  const copied = [];
  for (const { real, staged } of hmiFolders(slnPath)) {
    for (const f of listFiles(staged)) {
      const src = path.join(staged, f);
      if (f.toLowerCase().endsWith(".pvc")) continue;
      const dst = path.join(real, f);
      const same = fs.existsSync(dst) && fs.readFileSync(dst).equals(fs.readFileSync(src));
      if (same) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      copied.push(path.relative(path.dirname(slnPath), dst));
    }
  }
  if (ONESHOT) return { ...res, copiedBack: copied };
  const fp = hmiFingerprint(slnPath);
  const main = procs.hmi;
  if (main.stage.sln === slnPath && main.stage.fp === fpBefore) main.stage.fp = fp; // the open copy matches the real files again
  // the scratch copy is now outdated: recopy and reopen it in the background so the next dry run is quick
  if (procs.hmiScratch.proc && procs.hmiScratch.stage.sln === slnPath) runBridge("warm", slnPath, {}, { kind: "hmi", scratch: true }).catch(() => {});
  let cache = "none";
  if (command === "hmi-apply") {
    const cached = readDumpCache(slnPath);
    if (cached?.fp === fpBefore) {
      try {
        const parts = await runBridge("hmi-dump", slnPath, { depth: DUMP_DEPTH, parts: touchedParts(args) });
        const merged = mergeDumpParts(cached.dump, parts);
        if (merged) { writeDumpCache(slnPath, fp, merged); cache = "patched"; }
      } catch { /* next hmiDump reads everything */ }
    }
  }
  return { ...res, copiedBack: copied, dumpCache: cache };
}

// ---------- build in the CCW GUI (ccw_build) ----------
// The Automation Interface has no Build(), so bridge `build` drives CCW.Shell itself (DTE from the Running
// Object Table + UI Automation to read the Output window, see GuiBuild in CcwBridge.cs). It never opens the
// real solution: it builds a fresh controller-only COPY (no HMI project -> gotcha 0 can't happen, and CCW's
// build outputs / "dirty" state never touch the real project). If the user already has the solution open in
// CCW, it builds in that window instead (what they would get by pressing Build).

/** Fresh controller-only copy of the solution for a GUI build: <DATA_DIR>/stage/<hash>-build/<Name>/<Name>.ccwsln */
export function stageBuildCopy(slnPath) {
  const text = readUtf16(slnPath);
  const root = stageRoot(slnPath, "build");
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  fs.mkdirSync(root, { recursive: true });
  const skip = new Set(["dawncache", "gpucache", "spylistpersistence"]);
  const isHmi = (rel) => {
    const f = path.join(path.dirname(slnPath), rel);
    return fs.existsSync(f) && /<CAMProjectFile>[^<]*\.pvc<\/CAMProjectFile>/i.test(readUtf16(f));
  };
  let projectFile = null;
  for (const m of text.matchAll(/Project\("\{[^}]+\}"\)\s*=\s*"[^"]+",\s*"([^"]+)"/g)) {
    const rel = m[1];
    if (isHmi(rel)) continue;
    const top = rel.split(/[\\/]/)[0];
    fs.cpSync(path.join(path.dirname(slnPath), top), path.join(root, top), {
      recursive: true,
      filter: (src) => !skip.has(path.basename(src).toLowerCase()) && !/UserAccess\.CCW\.tmp$/i.test(src),
    });
    if (!projectFile && /\.accdb<\/CAMProjectFile>/i.test(readUtf16(path.join(path.dirname(slnPath), rel)))) projectFile = path.join(root, rel);
  }
  const slnOut = path.join(root, path.basename(slnPath));
  writeUtf16(slnOut, filterSln(text, (rel) => !isHmi(rel)));
  return { sln: slnOut, dir: root, projectFile };
}

/** Runs one bridge command in its own process, on exactly the solution path given (no staging). */
function runBridgeDirect(command, slnPath, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = execFile(BRIDGE_EXE, [command, slnPath], { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const line = String(stdout).split(/\r?\n/).find((l) => l.startsWith(RESULT));
      if (!line) return reject(new Error(`Bridge produced no result${err ? ` (${err.message})` : ""}: ${String(stderr || stdout).slice(-2000)}`));
      const res = JSON.parse(line.slice(RESULT.length));
      if (!res.ok) return reject(bridgeError(res.error));
      resolve(res.result);
    });
    child.stdin.end(JSON.stringify(args));
  });
}

let buildQueue = Promise.resolve();

/**
 * Builds the controller project with CCW's real compiler. Returns the bridge result (raw Output window text,
 * Error List rows) plus mode "copy" | "attached" and the staged folder. attach: "auto" (build in the user's
 * CCW window when it has the solution open, else on a copy), "always" (only attach), "never" (refuse when open).
 */
export function ccwBuild(slnPath, { attach = "auto", keepOpen = false, visible = false, timeoutMs = 15 * 60_000 } = {}) {
  const job = buildQueue.then(async () => {
    if (process.platform !== "win32") throw new Error("ccw_build needs Windows with CCW installed.");
    if (!fs.existsSync(BRIDGE_EXE)) throw new Error(`Bridge not built: ${BRIDGE_EXE}. Run: npm run build:bridge`);
    const open = lockedByCcw(slnPath);
    if (open && attach === "never") throw new Error("The solution is open in CCW. Close it, or pass attach:\"auto\" to build in that CCW window.");
    if (open || attach === "always") {
      const res = await runBridgeDirect("build", slnPath, { attachOnly: true }, timeoutMs);
      return { ...res, mode: "attached", stageDir: null, realDir: path.dirname(slnPath) };
    }
    const st = stageBuildCopy(slnPath);
    const res = await runBridgeDirect("build", st.sln, { projectFile: st.projectFile, keepOpen, visible }, timeoutMs);
    return { ...res, mode: "copy", stageDir: st.dir, realDir: path.dirname(slnPath) };
  });
  buildQueue = job.catch(() => {});
  return job;
}

/** Copies the solution (minus browser caches) to DATA_DIR/backups/<name>/<timestamp>. */
export function backupSolution(sol, reason = "manual") {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = path.join(DATA_DIR, "backups", sol.name, `${stamp}_${reason.replace(/[^\w-]+/g, "_").slice(0, 40)}`);
  const skip = new Set(["dawncache", "gpucache", "spylistpersistence", "ccw-mcp", "node_modules", ".git"]);
  fs.cpSync(sol.dir, dest, {
    recursive: true,
    filter: (src) => !skip.has(path.basename(src).toLowerCase()) && !/UserAccess\.CCW\.tmp$/i.test(src),
  });
  return dest;
}

export function listBackups(solName) {
  const d = path.join(DATA_DIR, "backups", solName);
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).sort().reverse().map((n) => ({ name: n, path: path.join(d, n) }));
}
