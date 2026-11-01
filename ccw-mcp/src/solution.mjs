// Locating and parsing a CCW solution on disk (.ccwsln, .acfproj, PrjLibrary.accdb, POU source files).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Reads a text file that may be UTF-16LE (with BOM, like .ccwsln) or UTF-8. */
export function readText(file) {
  const buf = fs.readFileSync(file);
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString("utf8");
  return buf.toString("utf8");
}

/** Single .ccwsln in the working directory or in the folder that contains ccw-mcp/, if any. */
function autoSolution() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  for (const d of [process.cwd(), repoRoot]) {
    const slns = fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.toLowerCase().endsWith(".ccwsln")) : [];
    if (slns.length === 1) return path.join(d, slns[0]);
  }
  return null;
}

/** Resolves a solution path: explicit arg, CCW_SOLUTION env, the single .ccwsln in a directory, or auto-detect. */
export function resolveSolution(p) {
  const cand = p || process.env.CCW_SOLUTION || autoSolution();
  if (!cand) throw new Error("No solution given. Pass `solution` (path to .ccwsln or its folder), set CCW_SOLUTION, or put one .ccwsln next to ccw-mcp/.");
  const abs = path.resolve(cand);
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    const slns = fs.readdirSync(abs).filter((f) => f.toLowerCase().endsWith(".ccwsln"));
    if (slns.length !== 1) throw new Error(`Expected exactly one .ccwsln in ${abs}, found ${slns.length}`);
    return path.join(abs, slns[0]);
  }
  if (!fs.existsSync(abs)) throw new Error(`Solution not found: ${abs}`);
  return abs;
}

/** Parses the Visual-Studio style .ccwsln into its project entries. */
export function parseSolution(slnPath) {
  const text = readText(slnPath);
  const version = (text.match(/# CCW Solution File, CCW Software ([\d.]+)/) || [])[1] || null;
  const projects = [];
  const re = /Project\("\{([^}]+)\}"\)\s*=\s*"([^"]+)",\s*"([^"]+)",\s*"\{([^}]+)\}"/g;
  let m;
  while ((m = re.exec(text))) {
    const file = path.join(path.dirname(slnPath), m[3]);
    projects.push({ name: m[2], file, guid: m[4].toLowerCase(), ...parseAcfproj(file) });
  }
  return { name: path.basename(slnPath, ".ccwsln"), path: slnPath, dir: path.dirname(slnPath), ccwVersion: version, projects };
}

function parseAcfproj(file) {
  if (!fs.existsSync(file)) return { missing: true };
  const x = readText(file);
  const tag = (t) => (x.match(new RegExp(`<${t}>([^<]*)</${t}>`)) || [])[1] || null;
  const camFile = tag("CAMProjectFile");
  const projDir = path.dirname(file);
  const out = { camProjectFile: camFile, camProjectVersion: tag("CAMProjectVersion") };
  if (camFile && camFile.toLowerCase().endsWith(".accdb")) {
    out.kind = "controller";
    out.dbPath = path.join(projDir, camFile);
    out.camDir = path.dirname(out.dbPath);
  } else if (camFile && camFile.toLowerCase().endsWith(".pvc")) {
    out.kind = "hmi";
    const lib = path.join(projDir, camFile);
    if (fs.existsSync(lib)) {
      const [app, model, dir] = readText(lib).trim().split(";");
      out.hmi = { application: app, catalog: model, recordedDir: dir, chaFile: path.join(projDir, `${app}.cha`) };
      out.hmi.chaExists = fs.existsSync(out.hmi.chaFile);
      // Library.pvc stores an absolute folder; after a project copy/move it still points at the old location.
      out.hmi.recordedDirMatches = !!dir && path.resolve(dir).toLowerCase() === projDir.toLowerCase();
    }
  } else out.kind = "other";
  return out;
}

export function controllerProject(sol) {
  const p = sol.projects.find((x) => x.kind === "controller");
  if (!p) throw new Error(`Solution ${sol.name} has no Micro800 controller project`);
  return p;
}

/** Folder that holds POU sources: <camDir>/<Configuration>/<Resource>. */
export function resourceDir(ctrl, configName, resourceName) {
  const d = path.join(ctrl.camDir, configName, resourceName);
  if (fs.existsSync(d)) return d;
  // Fallback: first nested folder pair containing .stf files.
  for (const a of fs.readdirSync(ctrl.camDir, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    const sub = path.join(ctrl.camDir, a.name);
    for (const b of fs.readdirSync(sub, { withFileTypes: true }).filter((e) => e.isDirectory())) {
      const dd = path.join(sub, b.name);
      if (fs.readdirSync(dd).some((f) => f.toLowerCase().endsWith(".stf"))) return dd;
    }
  }
  return d;
}

/** Finds a POU file case-insensitively (CCW mixes Main.stf / MAIN.txt casing). */
export function findPouFile(dir, pou, ext) {
  const want = `${pou}${ext}`.toLowerCase();
  const f = fs.existsSync(dir) ? fs.readdirSync(dir).find((n) => n.toLowerCase() === want) : null;
  return f ? path.join(dir, f) : null;
}

/** Simple XML element text getter for the small CCW config XML files. */
export function xmlTag(text, tag) {
  return (text.match(new RegExp(`<${tag}>([^<]*)</${tag}>`)) || [])[1] ?? null;
}
