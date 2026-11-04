// Publishes a generated docs folder (docsite.mjs) to Railway with the Railway CLI (`npm i -g @railway/cli`).
// The folder carries its own zero-dependency server.js + package.json, so Railway builds it as a Node app.
// The first deploy creates a Railway project + service (or uses the ones given); later deploys reuse them.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const isWin = process.platform === "win32";
const quote = (a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

function run(args, { cwd, timeout = 600000 } = {}) {
  return new Promise((resolve) => {
    let out = "";
    // npm installs the CLI as railway.cmd on Windows, which needs a shell; pass one pre-quoted command line.
    const p = isWin
      ? spawn(["railway", ...args].map(quote).join(" "), { cwd, shell: true, windowsHide: true, env: process.env })
      : spawn("railway", args, { cwd, windowsHide: true, env: process.env });
    const t = setTimeout(() => { out += "\n[timed out]"; p.kill(); }, timeout);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", (e) => { clearTimeout(t); resolve({ code: -1, out: `${out}${e.message}` }); });
    p.on("close", (code) => { clearTimeout(t); resolve({ code, out: out.replace(/\x1b\[[0-9;]*m/g, "").trim() }); });
  });
}

const tail = (s, n = 1500) => (s.length > n ? `…${s.slice(-n)}` : s);
const findUrl = (s) => (s.match(/https?:\/\/[\w.-]+\.up\.railway\.app\b/) ?? s.match(/\b[\w-]+(?:\.[\w-]+)*\.up\.railway\.app\b/) ?? [])[0];

/**
 * Deploys `outDir`. target = { project, service, environment, name } (all optional).
 * Returns { url, created, target, log }.
 */
export async function deployRailway(outDir, target = {}) {
  const v = await run(["--version"]);
  if (v.code !== 0) throw new Error("Railway CLI not found. Install it with `npm i -g @railway/cli`, then run `railway login` once.");
  if (!process.env.RAILWAY_TOKEN && !process.env.RAILWAY_API_TOKEN) {
    const who = await run(["whoami"]);
    if (who.code !== 0) throw new Error("Railway CLI is not logged in. Run `railway login` in a terminal once (it opens the browser), then try again.");
  }
  const sel = [...(target.service ? ["--service", target.service] : []), ...(target.environment ? ["--environment", target.environment] : [])];
  const proj = target.project ? ["--project", target.project] : [];
  // A folder linked earlier (railway link / up --new) is remembered by the CLI per directory.
  const linked = target.project || (await run(["status"], { cwd: outDir, timeout: 60000 })).code === 0;
  const created = !linked;
  // No path argument: `railway up .` fails with "prefix not found" once the folder is linked; cwd is the docs folder.
  const up = await run(["up", "--detach", "--yes", "--no-gitignore", "--message", `ccw-mcp docs ${new Date().toISOString().slice(0, 16)}`,
    ...(created ? ["--new", "--name", target.name ?? path.basename(outDir)] : [...proj, ...sel])], { cwd: outDir });
  if (up.code !== 0) throw new Error(`railway up failed:\n${tail(up.out)}`);
  // Remember the ids, so a moved/renamed docs folder still deploys to the same service instead of a new project.
  if (!target.project) {
    const st = (await run(["status"], { cwd: outDir, timeout: 60000 })).out;
    const id = (label) => (st.match(new RegExp(`${label}:\\s*([0-9a-f-]{36})`, "i")) ?? [])[1];
    target = { ...target, project: id("Project ID"), environment: id("Environment ID"), service: id("service ID") };
  }

  // Public URL: reuse the service's railway.app domain, or generate one on the first deploy.
  const domArgs = [...(target.service ? ["--service", target.service] : []), ...(target.environment ? ["--environment", target.environment] : []), ...(target.project ? ["--project", target.project] : [])];
  let dom = await run(["domain", "list", ...domArgs], { cwd: outDir, timeout: 60000 });
  let url = findUrl(dom.out);
  if (!url) { dom = await run(["domain", ...domArgs], { cwd: outDir, timeout: 60000 }); url = findUrl(dom.out); }
  if (url && !/^https?:/.test(url)) url = `https://${url}`;
  return { url: url ?? null, created, target, log: tail(`${up.out}\n${dom.out}`), ...(url ? {} : { note: "Deployed, but no public domain was found - run `railway domain` in the docs folder or add one in the Railway dashboard." }) };
}

/** Saved deploy target per vault (<vault>/.ccw-mcp/docs.json) so later runs hit the same service/URL. */
export function loadDocsConfig(vaultDir) {
  const f = path.join(vaultDir, ".ccw-mcp", "docs.json");
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {};
}
export function saveDocsConfig(vaultDir, cfg) {
  const f = path.join(vaultDir, ".ccw-mcp", "docs.json");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(cfg, null, 2));
}
