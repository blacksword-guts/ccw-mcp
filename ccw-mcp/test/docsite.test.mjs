// Unit tests for src/summaries.mjs + src/docsite.mjs: synthetic project -> vault -> summaries -> static site.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { parseStf } from "../src/ladder.mjs";
import { buildVault, writeVault } from "../src/vault.mjs";
import { listSummaries, setSummaries, readPages } from "../src/summaries.mjs";
import { buildSite, renderMarkdown } from "../src/docsite.mjs";

const main = parseStf([
  "PROGRAM Main", "#info= QLD", "BOF", "",
  "(*Run the motor*)", "",
  "SOR  [0,1] (**) (**)  XIC  [1,0] (*Start_Cmd*) (**)  XIO  [2,0] (*_IO_EM_DI_00*) (*DI_Stop*)  FB  [3,0] (*TON*) (*RunTimer*) ( (*IN:IN*)(**) (**)  , (*PT:PT*)(*T#5s*) (**) ; (*Q:Q*)(**) (**)  , (*ET:ET*)(**) (**) )  OTE  [5,0] (*_IO_EM_DO_00*) (*DO_Motor*)",
  "EOR [6,0]", "EOF", "END_PROGRAM",
].join("\r\n"));
const other = parseStf("PROGRAM Other\r\n(* set start *)\r\nIF NOT Start_Cmd THEN\r\n  Start_Cmd := TRUE;\r\nEND_IF;\r\nEND_PROGRAM");

const model = (extraComment) => ({
  solution: { name: "Demo", path: "C:\\x\\Demo.ccwsln" },
  controller: { catalog: "Micro850", ip: "10.0.0.5" },
  pous: [
    { name: "Main", type: "program", language: "LD", order: 1, comment: null, parsed: main, locals: [{ name: "RunTimer", type: "TON" }] },
    { name: "Other", type: "program", language: "ST", order: 2, comment: extraComment ?? null, parsed: other, locals: [] },
    { name: "FB_Valve", type: "function_block", language: "ST", order: null, comment: null, parsed: parseStf("FUNCTION_BLOCK FB_Valve\r\nQ := IN;\r\nEND_FUNCTION_BLOCK"), locals: [{ name: "IN", type: "BOOL", direction: "input" }, { name: "Q", type: "BOOL", direction: "output" }] },
  ],
  globals: [
    { name: "Start_Cmd", type: "BOOL", kind: "variable", scope: "global", comment: "Start | request" },
    { name: "Recipe", type: "RECIPE_T", kind: "variable", scope: "global" },
    { name: "_IO_EM_DI_00", alias: "DI_Stop", type: "BOOL", kind: "io", direction: "input", wiring: "%IX0.0.0", comment: "Stop PB" },
    { name: "_IO_EM_DO_00", alias: "DO_Motor", type: "BOOL", kind: "io", direction: "output", wiring: "%QX0.0.0" },
  ],
  dataTypes: [{ name: "RECIPE_T", class: "structure", user: true, fields: [{ name: "Temp", type: "REAL" }, { name: "Minutes", type: "INT" }] }],
  hmiTags: [{ name: "HMI_Start", address: "Start_Cmd", controller: "PLC-1" }],
});

// ---- vault with data types ----
const pages = buildVault(model());
assert.ok(pages.has("DataTypes/RECIPE_T") && pages.has("Data Types"));
assert.match(pages.get("DataTypes/RECIPE_T").body, /\[\[Recipe\]\]/);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-docs-"));
const vault = path.join(root, "Demo_Vault"), out = path.join(root, "Demo_Docs");
writeVault(vault, pages);

// ---- summaries: missing -> set -> ok -> regenerate keeps them -> logic change makes them stale ----
let todo = listSummaries(vault);
assert.equal(todo.items.at(-1).page, "Index", "project overview comes last");
assert.ok(!todo.items.some((i) => i.kind === "local"), "locals excluded by default");
assert.ok(todo.items.find((i) => i.page === "POUs/Main").context.includes("XIC(Start_Cmd)"), "context has links collapsed to labels");
assert.ok(!todo.items.find((i) => i.page === "POUs/Main").context.includes("```text"), "raw rung text dropped");

const tagFile = path.join(vault, "Tags", "Start_Cmd.md");
fs.appendFileSync(tagFile, "Operator note: pressed from the HMI.\n");
const res = setSummaries(vault, [
  { page: "POUs/Main", summary: "Runs the motor while Start is on and Stop is not pressed." },
  { page: "Other", summary: "Forces the start request on." },
  { page: "Start_Cmd", summary: "Start request from the HMI." },
  { page: "Index", summary: "Demo machine: one motor.\n\nSecond paragraph." },
  { page: "Nope", summary: "x" },
  { page: "POUs/Main", summary: "  " },
]);
assert.equal(res.filter((r) => r.error).length, 2);
assert.ok(fs.readFileSync(tagFile, "utf8").includes("Operator note"), "user notes kept when a summary is added");
assert.equal(setSummaries(vault, [{ page: "Start_Cmd", summary: "Start request (HMI button)." }])[0].status, "updated");
assert.equal((fs.readFileSync(tagFile, "utf8").match(/\[!summary\]/g) ?? []).length, 1, "summary replaced, not duplicated");

const status = (rel) => readPages(vault).find((p) => p.rel === rel).status;
assert.equal(status("POUs/Main"), "ok");
writeVault(vault, buildVault(model()));
assert.equal(status("POUs/Main"), "ok", "regenerate keeps summary + hash");
assert.equal(readPages(vault).find((p) => p.rel === "Tags/Start_Cmd").summary, "Start request (HMI button).");
writeVault(vault, buildVault(model("changed comment")));
assert.equal(status("POUs/Other"), "stale", "changed generated block -> stale");
assert.equal(listSummaries(vault, { status: "stale" }).items.length >= 1, true);

// ---- site ----
const t0 = Date.now();
const site = buildSite(vault, out, { name: "Demo" });
assert.ok(Date.now() - t0 < 2000, "build is fast");
for (const f of ["index.html", "programs.html", "function-blocks.html", "io.html", "tags.html", "data-types.html", "hmi.html", "pous/Main.html", "pous/FB_Valve.html", "io/_IO_EM_DI_00.html", "types/RECIPE_T.html", "locals/Main.RunTimer.html", "assets/style.css", "assets/app.js", "assets/nav.js", "assets/search.js", "server.js", "package.json", "404.html"]) {
  assert.ok(fs.existsSync(path.join(out, f)), `missing ${f}`);
}
const html = (f) => fs.readFileSync(path.join(out, f), "utf8");
assert.match(html("index.html"), /Demo machine: one motor\.<\/p>\s*<p>Second paragraph/);
assert.match(html("pous/Main.html"), /Runs the motor while Start is on/);
assert.match(html("pous/Main.html"), /class="rung"/, "ladder strip rendered");
assert.match(html("pous/Main.html"), /<a href="\.\.\/tags\/Start_Cmd\.html">Start_Cmd<\/a>/);
assert.match(html("pous/Other.html"), /<span class="k">IF<\/span>/, "ST highlighted");
assert.match(html("pous/Other.html"), /<a href="\.\.\/tags\/Start_Cmd\.html">Start_Cmd<\/a>/, "ST identifiers linked");
assert.match(html("tags/Start_Cmd.html"), /Operator note: pressed from the HMI\./, "vault notes published");
assert.ok(!html("tags/Start_Cmd.html").includes("ccw-summary-of"), "summary hash hidden");
assert.match(html("tags/Start_Cmd.html"), /Start \| request/, "escaped pipe in a table cell");
assert.match(html("tags/Start_Cmd.html"), /href="\.\.\/pous\/Main\.html#rung-1"/, "heading links");
assert.match(html("programs.html"), /Forces the start request on\./);
assert.match(html("tags.html"), /Start request \(HMI button\)\./);
assert.match(html("locals/Main.RunTimer.html"), /href="\.\.\/pous\/Main\.html">Main<\/a><\/div>/, "local crumb -> its POU");
assert.deepEqual(site.summaries, { ok: 3, missing: 6, stale: 1 });

// Every relative link in the site points at an existing file.
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
for (const f of walk(out).filter((f) => f.endsWith(".html") && !f.endsWith("404.html"))) {
  for (const [, href] of fs.readFileSync(f, "utf8").matchAll(/href="([^"#]+)(?:#[^"]*)?"/g)) {
    if (/^https?:/.test(href)) continue;
    assert.ok(fs.existsSync(path.resolve(path.dirname(f), href)), `${path.relative(out, f)}: broken link ${href}`);
  }
}
const nav = JSON.parse(html("assets/nav.js").replace(/^window\.NAV=|;$/g, ""));
assert.deepEqual(nav.find((g) => g.t === "Programs").items.map((i) => i.t), ["Main", "Other"], "programs in scan order");

// Rebuilding into the same folder works; a foreign non-empty folder is refused.
buildSite(vault, out, { name: "Demo" });
const foreign = path.join(root, "foreign");
fs.mkdirSync(foreign);
fs.writeFileSync(path.join(foreign, "keep.txt"), "x");
assert.throws(() => buildSite(vault, foreign), /not made by ccw-mcp/);

// Markdown edge cases.
assert.equal(renderMarkdown("%% hidden %%\ntext").html, "<p>text</p>");
assert.match(renderMarkdown("> [!warning] Careful\n> body").html, /callout warning/);
assert.match(renderMarkdown("a <b> & c").html, /a &lt;b&gt; &amp; c/);
assert.match(renderMarkdown("**[[X\\|y]]**", { linker: () => "x.html" }).html, /<strong><a href="x.html">y<\/a><\/strong>/);

// The bundled server serves pages and refuses to leak server.js.
const port = 20000 + Math.floor(Math.random() * 20000);
const srv = spawn(process.execPath, ["server.js"], { cwd: out, env: { ...process.env, PORT: String(port) }, stdio: "pipe" });
await new Promise((r) => srv.stdout.once("data", r));
try {
  const get = async (p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`); return { status: r.status, text: await r.text(), type: r.headers.get("content-type") }; };
  assert.equal((await get("/")).status, 200);
  assert.match((await get("/pous/Main.html")).text, /Runs the motor/);
  assert.equal((await get("/server.js")).status, 404);
  assert.equal((await get("/../package.json")).status, 404);
  assert.match((await get("/assets/style.css")).type, /text\/css/);
} finally {
  // Wait for the server to exit: Windows can't remove a folder that is a running process's cwd.
  if (srv.exitCode === null && srv.signalCode === null) await new Promise((r) => { srv.once("exit", r); srv.kill(); });
}

// Without a password it is local-only; with DOCS_PASSWORD every request needs Basic auth.
const stop = async (p) => { if (p.exitCode === null && p.signalCode === null) await new Promise((r) => { p.once("exit", r); p.kill(); }); };
const localOnly = spawn(process.execPath, ["server.js"], { cwd: out, env: { ...process.env, PORT: String(port + 1), DOCS_PASSWORD: "", DOCS_PUBLIC: "" }, stdio: "pipe" });
try {
  assert.match(String(await new Promise((r) => localOnly.stdout.once("data", r))), /127\.0\.0\.1:\d+ \(local only\)/);
} finally { await stop(localOnly); }

const authed = spawn(process.execPath, ["server.js"], { cwd: out, env: { ...process.env, PORT: String(port + 2), DOCS_USER: "eng", DOCS_PASSWORD: "s3cret-pw" }, stdio: "pipe" });
try {
  assert.match(String(await new Promise((r) => authed.stdout.once("data", r))), /0\.0\.0\.0:\d+ \(basic auth\)/);
  const get = (p, cred) => fetch(`http://127.0.0.1:${port + 2}${p}`, { headers: cred ? { authorization: `Basic ${Buffer.from(cred).toString("base64")}` } : {} });
  const anon = await get("/");
  assert.equal(anon.status, 401);
  assert.match(anon.headers.get("www-authenticate"), /^Basic /);
  assert.doesNotMatch(await anon.text(), /Runs the motor/);
  assert.equal((await get("/pous/Main.html")).status, 401);
  assert.equal((await get("/", "eng:wrong")).status, 401);
  assert.equal((await get("/", "ccw:s3cret-pw")).status, 401);
  const ok = await get("/pous/Main.html", "eng:s3cret-pw");
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /Runs the motor/);
  assert.match(ok.headers.get("x-robots-tag"), /noindex/);
  assert.match(ok.headers.get("cache-control"), /private/);
} finally { await stop(authed); }

fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log("docsite tests passed");
