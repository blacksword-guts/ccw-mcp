#!/usr/bin/env node
// PanelView 800 screen editor - local web server (zero dependencies, binds 127.0.0.1 only).
//   node hmi-editor/server.mjs <solution.ccwsln|folder> [--port 5181] [--open]
//
// Load:  bridge hmi-dump  -> model (cached per solution, so reopening is instant)
// Schema: bridge hmi-schema {probeDevices} -> every object type's properties (cached per CCW install)
// Save:  backup -> bridge hmi-apply on the throwaway HMI copy -> .cha copied into the project -> reload
// Both bridge calls need the solution CLOSED in CCW (gotcha 3); only one runs at a time.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { resolveSolution, parseSolution } from "../src/solution.mjs";
import { openDb } from "../src/projectdb.mjs";
import { controllerProject } from "../src/solution.mjs";
import { runBridge, runHmiWrite, backupSolution, DATA_DIR } from "../src/bridge.mjs";
import { dumpToModel, reduceSchema, toSaveSpec } from "./model.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const solArg = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--port") || process.env.CCW_SOLUTION;
const port = Number(opt("--port", 5181));
if (!solArg) { console.error("usage: node hmi-editor/server.mjs <solution.ccwsln|folder> [--port 5181] [--open]"); process.exit(2); }
const sln = resolveSolution(solArg);
const sol = parseSolution(sln);

const CCW_DIR = process.env.CCW_INSTALL_DIR || "C:\\Program Files (x86)\\Rockwell Automation\\CCW";
const IMAGE_DIR = path.join(CCW_DIR, "PVcRuntime", "Images");
const cacheDir = path.join(DATA_DIR, "hmi-editor", crypto.createHash("sha1").update(sln.toLowerCase()).digest("hex").slice(0, 10));
fs.mkdirSync(cacheDir, { recursive: true });
const modelFile = path.join(cacheDir, "model.json");
// Schema depends only on the CCW install: key it on the GraphicTerminal assembly's timestamp.
const gtDll = path.join(CCW_DIR, "PackagesToLoad", "RA.CCW.AutomationInterface.GraphicTerminal.dll");
const schemaKey = fs.existsSync(gtDll) ? String(Math.round(fs.statSync(gtDll).mtimeMs)) : "unknown";
const schemaFile = path.join(DATA_DIR, "hmi-editor", `schema-v2-${schemaKey}.json`);

const readJson = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null);
const writeJson = (f, v) => fs.writeFileSync(f, JSON.stringify(v));

let busy = null; // name of the running bridge operation
async function exclusive(name, fn) {
  if (busy) { const e = new Error(`Busy: ${busy} is still running`); e.status = 409; throw e; }
  busy = name;
  try { return await fn(); } finally { busy = null; }
}

async function loadModel() {
  const res = await runBridge("hmi-dump", sln, { depth: 12 });
  const model = { ...dumpToModel(res.Data), loadedAt: new Date().toISOString() };
  writeJson(modelFile, model);
  return model;
}

async function getSchema() {
  const cached = readJson(schemaFile);
  if (cached) return cached;
  const raw = await runBridge("hmi-schema", sln, { depth: 1, probeDevices: true });
  const schema = reduceSchema(raw);
  writeJson(schemaFile, schema);
  return schema;
}

function plcGlobals() {
  try {
    const db = openDb(controllerProject(sol).dbPath);
    return db.variables.filter((v) => v.scope === "global" && v.kind !== "system").map((v) => ({ name: v.alias || v.name, type: v.type, comment: v.comment || "" }));
  } catch (e) { return []; }
}

// ---------- http ----------
const MIME = { ".html": "text/html; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".bmp": "image/bmp", ".png": "image/png", ".jpg": "image/jpeg", ".gif": "image/gif" };
const STATIC = [/^\/hmi-editor\/ui\/[\w.-]+$/, /^\/hmi-editor\/model\.mjs$/, /^\/src\/hmi\.mjs$/];

const send = (res, code, body, type = "application/json") => {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

const readBody = (req) => new Promise((resolve, reject) => {
  let size = 0; const chunks = [];
  req.on("data", (c) => { size += c.length; if (size > 20e6) { reject(new Error("body too large")); req.destroy(); } else chunks.push(c); });
  req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch (e) { reject(e); } });
  req.on("error", reject);
});

// Writes change the CCW project: only accept them from this page (same origin, JSON).
function sameOrigin(req) {
  const o = req.headers.origin;
  return /application\/json/.test(req.headers["content-type"] ?? "") && (!o || o === `http://localhost:${port}` || o === `http://127.0.0.1:${port}`);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (req.method === "GET") {
      if (url.pathname === "/" || url.pathname === "/index.html") return send(res, 200, fs.readFileSync(path.join(here, "ui", "index.html")), MIME[".html"]);
      if (url.pathname === "/api/state") {
        return send(res, 200, { solution: sol.name, path: sln, model: readJson(modelFile), schemaCached: fs.existsSync(schemaFile), plcGlobals: plcGlobals(), busy });
      }
      if (url.pathname === "/api/schema") return send(res, 200, await exclusive("reading the object schema from CCW", getSchema));
      if (url.pathname === "/api/image") {
        const name = path.basename(url.searchParams.get("name") ?? "");
        const file = path.join(IMAGE_DIR, name);
        if (!name || !file.startsWith(IMAGE_DIR) || !fs.existsSync(file)) return send(res, 404, "no such built-in image", "text/plain");
        res.writeHead(200, { "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream", "cache-control": "max-age=86400" });
        return res.end(fs.readFileSync(file));
      }
      if (STATIC.some((re) => re.test(url.pathname))) {
        const file = path.join(root, url.pathname);
        if (!file.startsWith(root) || !fs.existsSync(file)) return send(res, 404, "not found", "text/plain");
        return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] ?? "application/octet-stream");
      }
      return send(res, 404, "not found", "text/plain");
    }
    if (req.method === "POST") {
      if (!sameOrigin(req)) return send(res, 403, { error: "cross-origin request refused" });
      const body = await readBody(req);
      if (url.pathname === "/api/load") return send(res, 200, await exclusive("loading the HMI from CCW", loadModel));
      if (url.pathname === "/api/save") {
        return send(res, 200, await exclusive(body.dryRun ? "checking" : "saving to CCW", async () => {
          const schema = await getSchema();
          const { spec, warnings } = toSaveSpec(body.model, schema, body.save ?? {}, !!body.dryRun);
          if (!spec.screens.length && !spec.externalTags.length && !spec.memoryTags.length && !spec.deleteScreens.length && !spec.deleteTags.length) {
            return { result: { done: [], errors: [], adjusted: [], saved: false }, warnings: [...warnings, "nothing to save"] };
          }
          if (body.dryRun) return { result: await runBridge("hmi-apply", sln, spec), warnings };
          const backup = backupSolution(sol, "hmi-editor");
          const result = await runHmiWrite("hmi-apply", sln, spec);
          const model = await loadModel(); // read back what CCW actually stored
          return { result, warnings, backup, model };
        }));
      }
      return send(res, 404, { error: "not found" });
    }
    return send(res, 405, { error: "method not allowed" });
  } catch (e) {
    return send(res, e.status ?? 500, { error: e.message });
  }
});

server.listen(port, "127.0.0.1", () => {
  const url = `http://localhost:${port}/`;
  console.log(`HMI editor for ${sln}\n  ${url}  (Ctrl+C to stop)`);
  if (args.includes("--open")) {
    const cmd = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
    spawn(cmd[0], cmd[1], { stdio: "ignore", detached: true }).unref();
  }
});
