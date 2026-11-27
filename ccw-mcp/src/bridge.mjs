// Runs bridge/CcwBridge.exe (CCW Automation Interface, .NET/x86) and handles its quirks:
//  - the solution must sit in a folder with the same name as the .ccwsln -> we use a junction otherwise
//  - CCW holds an exclusive lock while the solution is open in the GUI
//  - every call is a fresh, slow (~20 s) process
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BRIDGE_EXE = path.join(HERE, "..", "bridge", "CcwBridge.exe");
export const DATA_DIR = process.env.CCW_MCP_DATA_DIR || path.join(process.env.LOCALAPPDATA || os.tmpdir(), "ccw-mcp");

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

function stageRoot(slnPath, kind) {
  const hash = crypto.createHash("sha1").update(path.dirname(slnPath).toLowerCase()).digest("hex").slice(0, 10);
  return path.join(DATA_DIR, "stage", `${hash}-${kind}`, path.basename(slnPath, ".ccwsln"));
}

/**
 * Builds the solution the Automation Interface is allowed to see. The AI rewrites the PanelView .cha on
 * open/close, and that project's Library.pvc holds an ABSOLUTE folder (often another copy of the project),
 * so the HMI project must never be in a solution the bridge opens for controller work.
 *  - "controller": staged folder <SolName>/ with a controller-only .ccwsln + a junction to the real
 *    controller project folder (edits land in the real project; also satisfies the folder==name rule).
 *  - "hmi": throwaway COPY of the HMI project with Library.pvc repointed at the copy (read-only use).
 */
export function aiSolutionPath(slnPath, kind = "controller") {
  const text = readUtf16(slnPath);
  const root = stageRoot(slnPath, kind);
  const slnOut = path.join(root, path.basename(slnPath));
  const projects = [...text.matchAll(/Project\("\{[^}]+\}"\)\s*=\s*"[^"]+",\s*"([^"]+)"/g)].map((m) => m[1]);
  const isHmi = (rel) => {
    const f = path.join(path.dirname(slnPath), rel);
    return fs.existsSync(f) && /<CAMProjectFile>[^<]*\.pvc<\/CAMProjectFile>/i.test(readUtf16(f));
  };
  if (kind === "hmi") fs.rmSync(path.dirname(root), { recursive: true, force: true });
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

export function runBridge(command, slnPath, args = {}, { timeoutMs = 10 * 60 * 1000 } = {}) {
  if (!fs.existsSync(BRIDGE_EXE)) {
    return Promise.reject(new Error(`Bridge not built: ${BRIDGE_EXE}. Run: npm run build:bridge`));
  }
  // We open a staged solution, so the AI's own "already open" lock check no longer sees CCW - check here.
  if (slnPath && lockedByCcw(slnPath)) {
    return Promise.reject(new Error("The solution is open in CCW (UserAccess.CCW.tmp is locked). Close it in CCW and retry."));
  }
  const argv = [command];
  if (slnPath) argv.push(aiSolutionPath(slnPath, command.startsWith("hmi-") ? "hmi" : "controller"));
  return new Promise((resolve, reject) => {
    const child = execFile(BRIDGE_EXE, argv, { timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const line = String(stdout).split(/\r?\n/).find((l) => l.startsWith("@@CCWBRIDGE@@"));
      if (!line) return reject(new Error(`Bridge produced no result${err ? ` (${err.message})` : ""}: ${String(stderr || stdout).slice(-2000)}`));
      const res = JSON.parse(line.slice("@@CCWBRIDGE@@".length));
      if (!res.ok) {
        const msg = res.error.join(" | ");
        const hint = /open by another process|UserAccess\.CCW\.tmp/i.test(msg)
          ? " -> The solution is open in CCW. Close it in CCW (or use ccw_ccw_status) and retry."
          : "";
        return reject(new Error(msg + hint));
      }
      resolve(res.result);
    });
    child.stdin.end(JSON.stringify(args));
  });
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

// Relative paths of all files under dir. (fs.readdirSync {recursive:true} throws ENOTDIR on Node 24/Windows
// for folders with spaces, e.g. "PVc Project".)
function listFiles(dir, rel = "") {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) out.push(...listFiles(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

/** Top-level HMI project folders of a solution: [{ real, staged }] (staged = the "hmi" throwaway copy). */
export function hmiFolders(slnPath) {
  const text = readUtf16(slnPath);
  const tops = new Set();
  for (const m of text.matchAll(/Project\("\{[^}]+\}"\)\s*=\s*"[^"]+",\s*"([^"]+)"/g)) {
    const f = path.join(path.dirname(slnPath), m[1]);
    if (fs.existsSync(f) && /<CAMProjectFile>[^<]*\.pvc<\/CAMProjectFile>/i.test(readUtf16(f))) tops.add(m[1].split(/[\\/]/)[0]);
  }
  const root = stageRoot(slnPath, "hmi");
  return [...tops].map((t) => ({ real: path.join(path.dirname(slnPath), t), staged: path.join(root, t) }));
}

/**
 * Runs an HMI write command (e.g. hmi-apply) on the throwaway HMI copy, then copies the saved HMI files
 * back into the real HMI project folder. Library.pvc is never copied back (it points at the copy).
 * Caller is responsible for the backup (writeOp).
 */
export async function runHmiWrite(command, slnPath, args = {}) {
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
  return { ...res, copiedBack: copied };
}
