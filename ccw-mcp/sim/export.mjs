#!/usr/bin/env node
// Exports a self-contained snapshot of the virtual staging UI: ONE .html file with the project (as JSON),
// the interpreter, the plant model and the UI inlined. Opens offline in any browser, or can be shared
// as a web page. Nothing in it can touch the real project or a PLC.
//   node sim/export.mjs <solution> [out.html]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadBundle } from "./project.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

// Modules in dependency order (ids are paths relative to the package root).
const MODULES = ["src/ladder.mjs", "sim/st.mjs", "sim/runtime.mjs", "sim/session.mjs", "sim/plants/sanitizer_centrifuge.mjs",
  "sim/plants/index.mjs", "sim/scenarios.mjs", "sim/ui/app.js"];

function resolveId(from, spec) {
  if (spec.startsWith("/")) return spec.slice(1);
  return path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
}

/** Rewrites one ES module into a function body: imports -> __req(), exports collected at the end. */
function wrap(id) {
  let src = fs.readFileSync(path.join(root, id), "utf8");
  const names = [];
  src = src.replace(/^import\s+\*\s+as\s+(\w+)\s+from\s+["']([^"']+)["'];?/gm, (_, ns, spec) => `const ${ns} = __req(${JSON.stringify(resolveId(id, spec))});`);
  src = src.replace(/^import\s+\{([^}]*)\}\s+from\s+["']([^"']+)["'];?/gm, (_, list, spec) =>
    `const { ${list.split(",").map((x) => x.trim()).filter(Boolean).map((x) => x.replace(/\s+as\s+/, ": ")).join(", ")} } = __req(${JSON.stringify(resolveId(id, spec))});`);
  if (/^import\s/m.test(src)) throw new Error(`${id}: unsupported import form`);
  src = src.replace(/^export\s+((?:async\s+)?function\*?|const|let|class)\s+(\w+)/gm, (_, kw, name) => { names.push(name); return `${kw} ${name}`; });
  if (/^export\s/m.test(src)) throw new Error(`${id}: unsupported export form`);
  return `__def(${JSON.stringify(id)}, function (__exports) {\n${src}\nObject.assign(__exports, { ${names.join(", ")} });\n});`;
}

export function exportSnapshot(solution, outFile) {
  const bundle = loadBundle(solution);
  // keep the snapshot free of local paths
  bundle.solutionPath = `${bundle.name}.ccwsln`;
  bundle.exportedAt = new Date().toISOString().slice(0, 16).replace("T", " ");
  for (const p of bundle.pous) delete p.mtimeMs;

  const html = fs.readFileSync(path.join(here, "ui", "index.html"), "utf8");
  const css = fs.readFileSync(path.join(here, "ui", "style.css"), "utf8");
  const body = html.slice(html.indexOf("<body>") + 6, html.indexOf("</body>")).replace(/<script type="module"[^>]*><\/script>\s*/, "");
  const code = [
    "const __mods = {}, __cache = {};",
    "function __def(id, fn) { __mods[id] = fn; }",
    "function __req(id) { if (!__cache[id]) { if (!__mods[id]) throw new Error('module not bundled: ' + id); __cache[id] = {}; __mods[id](__cache[id]); } return __cache[id]; }",
    ...MODULES.map(wrap),
    '__req("sim/ui/app.js");',
  ].join("\n").replace(/<\/script/gi, "<\\/script");
  const data = JSON.stringify(bundle).replace(/</g, "\\u003c");

  const out = `<title>${bundle.name.replace(/_/g, " ")} Virtual Staging</title>
<style>
${css}
</style>
${body}
<script type="application/json" id="bundle-data">${data}</script>
<script type="module">
${code}
</script>
`;
  fs.writeFileSync(outFile, out);
  return { outFile, bytes: Buffer.byteLength(out), pous: bundle.pous.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [solution = process.env.CCW_SOLUTION, out] = process.argv.slice(2);
  if (!solution) { console.error("usage: node sim/export.mjs <solution> [out.html]"); process.exit(2); }
  const name = path.basename(String(solution)).replace(/\.ccwsln$/i, "");
  const r = exportSnapshot(solution, out || path.resolve(`${name}_Staging.html`));
  console.log(`wrote ${r.outFile} (${(r.bytes / 1024).toFixed(0)} KB, ${r.pous} POUs)`);
}
