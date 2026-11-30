// HMI model cache shared by the screen editor and the simulator (Node only).
// The model is read from CCW with bridge hmi-dump (bridge.mjs caches the tree until the HMI files change;
// a fresh read is ~15-30 s, solution closed in CCW) and cached per solution
// in %LOCALAPPDATA%\ccw-mcp\hmi-editor\<hash>\model.json, so both tools open instantly afterwards.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { hmiDump, DATA_DIR } from "../src/bridge.mjs";
import { dumpToModel } from "./model.mjs";

export const CCW_DIR = process.env.CCW_INSTALL_DIR || "C:\\Program Files (x86)\\Rockwell Automation\\CCW";
export const IMAGE_DIR = path.join(CCW_DIR, "PVcRuntime", "Images");

export function hmiCacheDir(sln) {
  const dir = path.join(DATA_DIR, "hmi-editor", crypto.createHash("sha1").update(sln.toLowerCase()).digest("hex").slice(0, 10));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
export const hmiModelFile = (sln) => path.join(hmiCacheDir(sln), "model.json");

export function readCachedModel(sln) {
  const f = hmiModelFile(sln);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
}

/** Reads the HMI (bridge hmi-dump on a throwaway copy, cached while the HMI files are unchanged) and refreshes the model cache. */
export async function loadHmiModel(sln) {
  const res = await hmiDump(sln);
  const model = { ...dumpToModel(res.Data), loadedAt: new Date().toISOString() };
  fs.writeFileSync(hmiModelFile(sln), JSON.stringify(model));
  return model;
}

/** The solution's own PanelView application file (.cha), or null. */
export function chaFileOf(sol) {
  const p = (sol.projects ?? []).find((x) => x.kind === "hmi" && x.hmi?.chaFile);
  return p ? p.hmi.chaFile : null;
}

/** True when the .cha changed after the cached model was read from CCW. */
export function isModelStale(sol, model) {
  const cha = chaFileOf(sol);
  if (!model || !cha || !fs.existsSync(cha)) return false;
  return fs.statSync(cha).mtimeMs > Date.parse(model.loadedAt) + 2000;
}

/** Serves one built-in PanelView image (CCW\PVcRuntime\Images) or returns false. */
export function sendBuiltinImage(res, name) {
  const base = path.basename(String(name ?? ""));
  const file = path.join(IMAGE_DIR, base);
  if (!base || !file.startsWith(IMAGE_DIR) || !fs.existsSync(file)) return false;
  const type = { ".bmp": "image/bmp", ".png": "image/png", ".jpg": "image/jpeg", ".gif": "image/gif" }[path.extname(file).toLowerCase()] ?? "application/octet-stream";
  res.writeHead(200, { "content-type": type, "cache-control": "max-age=86400", "x-content-type-options": "nosniff" });
  res.end(fs.readFileSync(file));
  return true;
}
