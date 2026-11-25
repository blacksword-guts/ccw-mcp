#!/usr/bin/env node
// Virtual staging UI server (zero dependencies, localhost only).
//   node sim/server.mjs [solution] [--port 5180] [--open]
// Serves the browser UI and the CCW project (read fresh from disk on every /api/project call, so
// "Reload project" in the UI picks up edits made in CCW or through ccw-mcp).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { loadBundle, bundleStamp } from "./project.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const solution = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--port") || process.env.CCW_SOLUTION;
const port = Number(opt("--port", 5180));
if (!solution) { console.error("usage: node sim/server.mjs <solution.ccwsln|folder> [--port 5180] [--open]"); process.exit(2); }

// Only these files/folders are served.
const ALLOWED = [/^\/sim\/ui\/[\w.-]+$/, /^\/sim\/[\w-]+\.mjs$/, /^\/sim\/plants\/[\w-]+\.mjs$/, /^\/src\/ladder\.mjs$/];
const MIME = { ".html": "text/html; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json" };

const send = (res, code, body, type = "text/plain; charset=utf-8") => {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(body);
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method !== "GET") return send(res, 405, "GET only");
  try {
    if (url.pathname === "/" || url.pathname === "/index.html") return send(res, 200, fs.readFileSync(path.join(here, "ui", "index.html")), MIME[".html"]);
    if (url.pathname === "/api/project") return send(res, 200, JSON.stringify(loadBundle(solution)), MIME[".json"]);
    if (url.pathname === "/api/stamp") return send(res, 200, JSON.stringify({ stamp: bundleStamp(solution) }), MIME[".json"]);
    if (ALLOWED.some((re) => re.test(url.pathname))) {
      const file = path.join(root, url.pathname);
      if (!file.startsWith(root) || !fs.existsSync(file)) return send(res, 404, "not found");
      return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || "application/octet-stream");
    }
    return send(res, 404, "not found");
  } catch (e) {
    return send(res, 500, JSON.stringify({ error: e.message }), MIME[".json"]);
  }
});

server.listen(port, "127.0.0.1", () => {
  const url = `http://localhost:${port}/`;
  console.log(`Virtual staging for ${solution}\n  ${url}  (Ctrl+C to stop)`);
  if (args.includes("--open")) {
    const cmd = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
    spawn(cmd[0], cmd[1], { stdio: "ignore", detached: true }).unref();
  }
});
