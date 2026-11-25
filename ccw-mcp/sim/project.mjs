// Node-only: reads a CCW solution from disk into the plain "bundle" the simulator runs
// (globals + every POU's source text, locals and FB parameters). Read-only; CCW may stay open.
import fs from "node:fs";
import path from "node:path";
import { resolveSolution, parseSolution, controllerProject, resourceDir, findPouFile } from "../src/solution.mjs";
import { openDb } from "../src/projectdb.mjs";

const DIR = { Input: "in", Output: "out", InOut: "inout" };

export function loadBundle(solution) {
  const slnPath = resolveSolution(solution);
  const sol = parseSolution(slnPath);
  const ctrl = controllerProject(sol);
  const db = openDb(ctrl.dbPath);
  const resDir = resourceDir(ctrl, db.configuration ?? "Micro850", db.resource?.name ?? "Micro850");

  const globals = db.variables.filter((v) => v.scope === "global").map((v) => ({
    name: v.name, type: v.type, kind: v.kind, retain: v.retain, initialValue: v.initialValue,
    dimensions: v.dimensions, comment: v.comment, alias: v.alias, wiring: v.wiring, access: v.access,
  }));

  const pous = [];
  const missing = [];
  for (const p of db.pous) {
    const file = findPouFile(resDir, p.name, ".stf");
    if (!file) { missing.push(p.name); continue; }
    const source = fs.readFileSync(file, "latin1");
    let vars;
    if (p.type === "program") {
      vars = db.variables.filter((v) => v.scope === "local" && v.pou && v.pou.toLowerCase() === p.name.toLowerCase())
        .map((v) => ({ name: v.name, type: v.type, dir: "local", initialValue: v.initialValue, dimensions: v.dimensions }));
    } else {
      const sig = db.blockSignature(p.name);
      vars = (sig?.params ?? []).map((x) => ({ name: x.name, type: x.type, dir: DIR[x.direction] ?? "local", initialValue: x.initialValue }));
    }
    pous.push({ name: p.name, type: p.type, language: p.language, order: p.order, source, vars, file: path.basename(file), mtimeMs: fs.statSync(file).mtimeMs });
  }

  return {
    name: sol.name,
    solutionPath: slnPath,
    controller: db.configuration,
    buildDone: !!db.project?.isBuildDone,
    loadedAt: new Date().toISOString(),
    globals,
    pous,
    missing,
  };
}

/** Latest modification time of the project's sources + database (for "project changed" detection). */
export function bundleStamp(solution) {
  const sol = parseSolution(resolveSolution(solution));
  const ctrl = controllerProject(sol);
  const db = openDb(ctrl.dbPath);
  const resDir = resourceDir(ctrl, db.configuration ?? "Micro850", db.resource?.name ?? "Micro850");
  let t = fs.statSync(ctrl.dbPath).mtimeMs;
  for (const f of fs.readdirSync(resDir)) if (/\.stf$/i.test(f)) t = Math.max(t, fs.statSync(path.join(resDir, f)).mtimeMs);
  return t;
}
