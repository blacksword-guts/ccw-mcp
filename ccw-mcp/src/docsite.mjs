// Builds a static documentation website from a project's Obsidian vault (see vault.mjs / summaries.mjs):
// overview page with the project summary and findings, one listing page per section (programs, function
// blocks, I/O, tags, data types, HMI) with each item's one-line summary, and one page per item with its
// summary on top and the full generated detail plus the user's vault notes below.
//
// Output is plain HTML + one CSS + two small scripts (nav, search) - no build tools, no dependencies - plus a
// tiny zero-dependency server.js/package.json so the folder can be deployed as-is to a Node host (Railway).
import fs from "node:fs";
import path from "node:path";
import { readPages, parsePage } from "./summaries.mjs";

const SECTIONS = [
  { id: "programs", title: "Programs", dir: "pous", match: (p) => p.kind === "pou" && p.fm.kind !== "function_block" && p.fm.kind !== "function" },
  { id: "function-blocks", title: "Function blocks", dir: "pous", match: (p) => p.kind === "pou" && (p.fm.kind === "function_block" || p.fm.kind === "function") },
  { id: "io", title: "I/O points", dir: "io", match: (p) => p.kind === "io" },
  { id: "tags", title: "Tags", dir: "tags", match: (p) => p.kind === "tag" },
  { id: "data-types", title: "Data types", dir: "types", match: (p) => p.kind === "data_type" },
  { id: "hmi", title: "HMI tags", dir: "hmi", match: (p) => p.kind === "hmi" },
  { id: "locals", title: "Local variables", dir: "locals", match: (p) => p.kind === "local", hidden: true },
];

const KIND_LABEL = { pou: "POU", io: "I/O", tag: "Tag", data_type: "Data type", hmi: "HMI", local: "Local", project: "Overview" };

export const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const slug = (s) => String(s).toLowerCase().replace(/[^\w]+/g, "-").replace(/^-|-$/g, "") || "section";

// ---------- Markdown (the subset vault.mjs writes, plus what people commonly type in notes) ----------
const OPS = {
  XIC: ["┤ ├", "Examine if closed: passes when this bit is ON"],
  XIO: ["┤/├", "Examine if open: passes when this bit is OFF"],
  OTE: ["( )", "Output energize: bit is ON while the rung is true"],
  OTL: ["(L)", "Output latch: turns the bit ON and keeps it ON"],
  OTU: ["(U)", "Output unlatch: turns the bit OFF"],
  OTN: ["(/)", "Negated output: bit is OFF while the rung is true"],
  OTP: ["(P)", "Positive transition output"],
};
const BRANCH = { BST: ["branch", "Start of parallel branches (OR)"], NXB: ["or", "Next parallel branch"], BND: ["end", "End of parallel branches"] };
const ST_KW = new Set("IF THEN ELSIF ELSE END_IF CASE OF END_CASE FOR TO BY DO END_FOR WHILE END_WHILE REPEAT UNTIL END_REPEAT RETURN EXIT AND OR XOR NOT MOD TRUE FALSE VAR VAR_INPUT VAR_OUTPUT END_VAR PROGRAM END_PROGRAM FUNCTION_BLOCK END_FUNCTION_BLOCK FUNCTION END_FUNCTION".split(" "));

/**
 * linker(note, heading) -> href | null.  identLinker(identifier) -> href | null (ST code).
 */
export function renderMarkdown(md, { linker, identLinker = () => null, ladder = false } = {}) {
  const ids = new Map();
  const headings = [];
  const uniqueId = (t) => { const b = slug(t); const n = (ids.get(b) ?? 0) + 1; ids.set(b, n); return n > 1 ? `${b}-${n}` : b; };

  function inline(text) {
    const ph = [];
    const keep = (html) => `\u0000${ph.push(html) - 1}\u0000`;
    let t = String(text);
    t = t.replace(/`([^`]+)`/g, (m, c) => keep(`<code>${esc(c)}</code>`));
    t = t.replace(/\[\[([^\]|#\\]*)(#[^\]|\\]+)?(?:\\?\|([^\]]+))?\]\]/g, (m, note, h, label) => {
      const shown = label ?? (note ? `${note}${h ?? ""}` : h.slice(1));
      const href = linker ? linker(note, h ? h.slice(1) : null) : null;
      return keep(href ? `<a href="${esc(href)}">${esc(shown)}</a>` : `<span class="nolink">${esc(shown)}</span>`);
    });
    t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, l, u) => keep(`<a href="${esc(u)}" rel="noopener">${esc(l)}</a>`));
    t = t.replace(/\\([\\`*_[\]#|{}()!>-])/g, (m, c) => keep(esc(c)));
    t = esc(t)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[\s(])_([^_\n]+?)_(?=[\s.,;:)!?]|$)/g, "$1<em>$2</em>")
      .replace(/(^|[\s(])\*([^*\n]+?)\*(?=[\s.,;:)!?]|$)/g, "$1<em>$2</em>");
    // Placeholders can nest (a link label containing an escape), so restore until none are left.
    while (/\u0000\d+\u0000/.test(t)) t = t.replace(/\u0000(\d+)\u0000/g, (m, i) => ph[i]);
    return t;
  }

  function rungStrip(line) {
    const re = /\*\*(BST|NXB|BND)\*\*|\\\[(.*?)\\\](?=\s|$)|(XIC|XIO|OTE|OTL|OTU|OTN|OTP)\((.*?)\)(?=\s|$)/g;
    const parts = [];
    for (const m of line.matchAll(re)) {
      if (m[1]) parts.push(`<span class="br" title="${BRANCH[m[1]][1]}">${BRANCH[m[1]][0]}</span>`);
      else if (m[3]) parts.push(`<span class="el ${/^OT/.test(m[3]) ? "coil" : "contact"}" title="${m[3]} - ${OPS[m[3]][1]}"><span class="sym">${OPS[m[3]][0]}</span><span class="opnd">${inline(m[4])}</span></span>`);
      else {
        const fb = m[2].match(/^(\[\[[^\]]+\]\]|[\w]+)(?::(\[\[[^\]]+\]\]|[\w.]+))?\(([\s\S]*)\)$/);
        if (!fb) { parts.push(`<span class="el">${inline(m[2])}</span>`); continue; }
        const pins = fb[3] ? fb[3].split(/, (?=\w+(?::=|=>))/).map((p) => {
          const pm = p.match(/^(\w+)(:=|=>)([\s\S]*)$/);
          return pm ? `<span class="pin"><b>${esc(pm[1])}</b> ${pm[2] === ":=" ? "←" : "→"} ${inline(pm[3])}</span>` : `<span class="pin">${inline(p)}</span>`;
        }).join("") : "";
        parts.push(`<span class="fb"><span class="fbh">${inline(fb[1])}${fb[2] ? ` <span class="inst">${inline(fb[2])}</span>` : ""}</span>${pins}</span>`);
      }
    }
    return parts.length ? `<div class="rung"><span class="rail"></span>${parts.join('<span class="wire"></span>')}<span class="rail"></span></div>` : null;
  }

  function code(lang, text) {
    if (!/^(iecst|st)$/i.test(lang)) return `<pre class="code"><code>${esc(text)}</code></pre>`;
    const html = text.replace(/\(\*[\s\S]*?\*\)|\/\/[^\n]*|'(?:[^'$]|\$.)*'|\b[TtDd]#[\w.]+|[A-Za-z_]\w*|\d+(?:\.\d+)?|[\s\S]/g, (tok) => {
      if (/^(\(\*|\/\/)/.test(tok)) return `<span class="c">${esc(tok)}</span>`;
      if (/^'/.test(tok) || /^\d/.test(tok) || /^[TtDd]#/.test(tok)) return `<span class="n">${esc(tok)}</span>`;
      if (/^[A-Za-z_]/.test(tok)) {
        if (ST_KW.has(tok.toUpperCase())) return `<span class="k">${esc(tok)}</span>`;
        const href = identLinker(tok);
        return href ? `<a href="${esc(href)}">${esc(tok)}</a>` : esc(tok);
      }
      return esc(tok);
    });
    return `<pre class="code st"><code>${html}</code></pre>`;
  }

  function blocks(src) {
    const lines = src.replace(/\r\n/g, "\n").split("\n");
    const out = [];
    let i = 0;
    const isStart = (l) => /^(```|#{1,6} |>|\s*[-*] |\s*\d+\. |\||---+\s*$|%%|<!--)/.test(l);
    while (i < lines.length) {
      const l = lines[i];
      if (!l.trim()) { i++; continue; }
      let m;
      if ((m = l.match(/^```(\w*)/))) {
        const buf = [];
        for (i++; i < lines.length && !/^```/.test(lines[i]); i++) buf.push(lines[i]);
        i++;
        const c = code(m[1], buf.join("\n"));
        out.push(m[1] === "text" && ladder ? `<details class="raw"><summary>Rung as text</summary>${c}</details>` : c);
      } else if ((m = l.match(/^(#{1,6}) (.*)$/))) {
        const level = m[1].length, label = m[2].trim();
        const id = uniqueId(label.replace(/\[\[([^\]|]*)(?:\\?\|([^\]]+))?\]\]/g, (x, a, b) => b ?? a));
        if (level === 2) headings.push({ id, text: label });
        out.push(`<h${level} id="${id}">${inline(label)}${level > 1 ? ` <a class="anchor" href="#${id}">#</a>` : ""}</h${level}>`);
        i++;
      } else if (l.startsWith("|") && /^\|[-:| ]+\|\s*$/.test(lines[i + 1] ?? "")) {
        const row = (r) => r.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim());
        const head = row(l);
        i += 2;
        const body = [];
        for (; i < lines.length && lines[i].startsWith("|"); i++) body.push(row(lines[i]));
        out.push(`<div class="tablewrap"><table><thead><tr>${head.map((h) => `<th>${inline(h)}</th>`).join("")}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      } else if (l.startsWith(">")) {
        const buf = [];
        for (; i < lines.length && lines[i].startsWith(">"); i++) buf.push(lines[i].replace(/^> ?/, ""));
        const call = buf[0].match(/^\[!(\w+)\][-+]?\s*(.*)$/);
        if (call) out.push(`<div class="callout ${esc(call[1].toLowerCase())}">${call[2] ? `<div class="ctitle">${inline(call[2])}</div>` : ""}${blocks(buf.slice(1).join("\n"))}</div>`);
        else out.push(`<blockquote>${blocks(buf.join("\n"))}</blockquote>`);
      } else if (/^\s*([-*]|\d+\.) /.test(l)) {
        const ordered = /^\s*\d+\./.test(l);
        const items = [];
        for (; i < lines.length && /^\s*([-*]|\d+\.) /.test(lines[i]); i++) items.push(lines[i].replace(/^\s*([-*]|\d+\.) /, ""));
        out.push(`<${ordered ? "ol" : "ul"}>${items.map((x) => `<li>${inline(x.replace(/^\[( |x)\] /i, (c) => (c[1] === " " ? "☐ " : "☑ ")))}</li>`).join("")}</${ordered ? "ol" : "ul"}>`);
      } else if (/^---+\s*$/.test(l)) { out.push("<hr>"); i++; }
      else if (/^%%/.test(l)) {
        // Obsidian comment: one line (%% x %%) or a block up to the closing %%.
        if (l.trim().length > 4 && l.trim().endsWith("%%")) { i++; continue; }
        for (i++; i < lines.length && !/%%\s*$/.test(lines[i]); i++);
        i++;
      }
      else if (/^<!--/.test(l)) { for (; i < lines.length && !/-->/.test(lines[i]); i++); i++; }
      else {
        const buf = [];
        for (; i < lines.length && lines[i].trim() && !isStart(lines[i]); i++) buf.push(lines[i]);
        if (!buf.length) { buf.push(lines[i]); i++; }
        const strip = ladder && buf.length === 1 ? rungStrip(buf[0]) : null;
        out.push(strip ?? `<p>${buf.map(inline).join("<br>")}</p>`);
      }
    }
    return out.join("\n");
  }

  return { html: blocks(md), headings };
}

// ---------- site ----------
function fileSlug(note) { return note.replace(/[^\w.\-]+/g, "_"); }

/** Reads the vault and assigns every page a URL; returns pages + lookup tables. */
function siteModel(vaultDir) {
  const pages = readPages(vaultDir).filter((p) => p.gen !== null);
  const taken = new Set();
  for (const p of pages) {
    if (p.kind === "project") { p.url = "index.html"; continue; }
    const sec = SECTIONS.find((s) => s.match(p));
    p.section = sec;
    let base = `${sec.dir}/${fileSlug(p.note)}`, u = base, n = 1;
    while (taken.has(u.toLowerCase())) u = `${base}-${++n}`;
    taken.add(u.toLowerCase());
    p.url = `${u}.html`;
    p.title = p.note;
  }
  const byNote = new Map(pages.map((p) => [p.note.toLowerCase(), p]));
  // Root map-of-content pages of the vault map onto the site's section pages.
  const moc = { programs: "programs.html", tags: "tags.html", "io map": "io.html", "hmi tags": "hmi.html", "data types": "data-types.html", index: "index.html" };
  return { pages, byNote, moc };
}

function pageShell({ title, root, url, body, toc, site }) {
  const tocHtml = toc?.length ? `<aside class="toc"><div class="toctitle">On this page</div>${toc.map((h) => `<a href="#${h.id}">${esc(h.text.replace(/\[\[[^\]]*?\|?([^\]|]*)\]\]/g, "$1"))}</a>`).join("")}</aside>` : `<aside class="toc"></aside>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · ${esc(site.name)} docs</title>
<link rel="stylesheet" href="${root}assets/style.css">
<script>window.ROOT=${JSON.stringify(root)};</script>
<script defer src="${root}assets/nav.js"></script><script defer src="${root}assets/app.js"></script>
</head><body data-page="${esc(url)}">
<header class="top"><button class="menu" aria-label="Menu">☰</button><a class="brand" href="${root}index.html">${esc(site.name)}<span>docs</span></a>
<div class="search"><input id="q" type="search" placeholder="Search programs, tags, I/O…  ( / )" autocomplete="off"><div id="results" hidden></div></div></header>
<div class="layout"><nav id="nav" class="side"></nav><main class="content">${body}
<footer>Generated ${esc(site.generated)} by ccw-mcp from <code>${esc(site.name)}</code>. Summaries are AI-written; details come straight from the PLC project.</footer></main>${tocHtml}</div>
</body></html>`;
}

const summaryBox = (p) => p.summary
  ? `<div class="summary"><div class="slabel">Summary</div>${renderMarkdown(p.summary).html}</div>`
  : `<div class="summary empty">No summary written yet.</div>`;

function facts(p) {
  const f = p.fm, chip = (k, v) => (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length)) ? "" : `<span class="chip"><b>${esc(k)}</b> ${esc(Array.isArray(v) ? v.join(", ") : v)}</span>`;
  switch (p.kind) {
    case "pou": return chip("Kind", String(f.kind ?? "").replace("_", " ")) + chip("Language", f.language) + chip("Scan order", f.scan_order) + chip("Rungs", f.rungs);
    case "io": return chip("Address", f.address) + chip("Alias", f.aliases) + chip("Direction", f.direction) + chip("Type", f.data_type);
    case "tag": return chip("Type", f.data_type) + chip("Written by", f.writers) + chip("Read by", f.readers) + (f.on_hmi ? chip("On HMI", "yes") : "");
    case "local": return chip("POU", f.pou) + chip("Type", f.data_type) + chip("Direction", f.direction);
    case "data_type": return chip("Class", f.class) + chip("Used by", f.users);
    case "hmi": return chip("PLC address", f.address) + (f.plc_variable_exists === false ? `<span class="chip warn">PLC variable missing</span>` : "");
    default: return "";
  }
}

/** Columns for a section listing: [header, cell(page)]. */
function listColumns(sec) {
  const f = (k) => (p) => esc(Array.isArray(p.fm[k]) ? p.fm[k].join(", ") : p.fm[k] ?? "");
  return {
    programs: [["Language", f("language")], ["Order", f("scan_order")]],
    "function-blocks": [["Language", f("language")]],
    io: [["Address", f("address")], ["Alias", f("aliases")]],
    tags: [["Type", f("data_type")]],
    "data-types": [["Class", f("class")]],
    hmi: [["PLC address", f("address")]],
    locals: [["POU", f("pou")], ["Type", f("data_type")]],
  }[sec.id] ?? [];
}

const writeFile = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, "utf8"); };
const MARKER = ".ccw-docs";

/**
 * Builds the site from `vaultDir` into `outDir`. outDir must be empty, missing, or a previous output
 * (has the .ccw-docs marker) - old pages are removed first so deleted items don't linger.
 */
export function buildSite(vaultDir, outDir, { name } = {}) {
  if (!fs.existsSync(path.join(vaultDir, "Index.md"))) throw new Error(`No vault at ${vaultDir} (run ccw_export_vault first)`);
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length && !fs.existsSync(path.join(outDir, MARKER))) {
    throw new Error(`Refusing to write the site into ${outDir}: folder is not empty and was not made by ccw-mcp.`);
  }
  for (const d of ["assets", ...new Set(SECTIONS.map((s) => s.dir))]) fs.rmSync(path.join(outDir, d), { recursive: true, force: true });
  if (fs.existsSync(outDir)) for (const f of fs.readdirSync(outDir)) if (f.endsWith(".html")) fs.rmSync(path.join(outDir, f));

  const { pages, byNote, moc } = siteModel(vaultDir);
  const index = pages.find((p) => p.kind === "project");
  const site = { name: name ?? index?.fm.solution ?? "PLC project", generated: new Date().toISOString().slice(0, 16).replace("T", " ") };

  const rel = (from, to) => `${from.includes("/") ? "../" : ""}${to}`;
  const linkerFor = (from) => (note, heading) => {
    const key = String(note ?? "").toLowerCase();
    const anchor = heading ? `#${slug(heading)}` : "";
    if (!key) return heading ? anchor : null;
    const p = byNote.get(key);
    if (p) return rel(from, p.url) + anchor;
    return moc[key] ? rel(from, moc[key]) : null;
  };

  const counts = {};
  for (const s of SECTIONS) counts[s.id] = pages.filter((p) => p.section === s).length;

  // ---- item pages ----
  for (const p of pages.filter((x) => x.kind !== "project")) {
    const pouName = p.kind === "pou" ? p.note : p.kind === "local" ? p.fm.pou : null;
    const identLinker = (id) => {
      const hit = (pouName && byNote.get(`${pouName}.${id}`.toLowerCase())) || byNote.get(id.toLowerCase());
      return hit && hit !== p ? rel(p.url, hit.url) : null;
    };
    // Title and the POU "kind · language · order" line are already shown as the page header and fact chips.
    const gen = p.gen.replace(/^# .*\n+/, "").replace(/^\*\*[\w ]+\*\* · .*\n+/, "");
    const detail = renderMarkdown(gen, { linker: linkerFor(p.url), identLinker, ladder: p.kind === "pou" });
    const notesMd = p.notes.replace(/^\s*## Notes\s*$/m, "").trim();
    const notes = notesMd ? renderMarkdown(notesMd, { linker: linkerFor(p.url) }) : null;
    const toc = [...detail.headings, ...(notes ? [{ id: "notes", text: "Notes" }] : [])];
    const owner = p.kind === "local" ? byNote.get(String(p.fm.pou ?? "").toLowerCase()) : null;
    const crumb = owner ? `<a href="${rel(p.url, owner.url)}">${esc(owner.note)}</a>` : `<a href="${rel(p.url, `${p.section.id}.html`)}">${esc(p.section.title)}</a>`;
    const body = `<div class="crumbs"><a href="${rel(p.url, "index.html")}">Overview</a> / ${crumb}</div>
<h1>${esc(p.title)} <span class="kind">${esc(KIND_LABEL[p.kind])}</span></h1>
<div class="facts">${facts(p)}</div>
${summaryBox(p)}
<div class="detail">${detail.html}</div>
${notes ? `<h2 id="notes">Notes <a class="anchor" href="#notes">#</a></h2><div class="notes">${notes.html}</div>` : ""}`;
    writeFile(path.join(outDir, p.url), pageShell({ title: p.title, root: "../", url: p.url, body, toc, site }));
  }

  // ---- section listings ----
  for (const s of SECTIONS.filter((x) => !x.hidden)) {
    const list = pages.filter((p) => p.section === s).sort((a, b) => (a.fm.scan_order ?? 1e9) - (b.fm.scan_order ?? 1e9) || a.note.localeCompare(b.note));
    if (!list.length) continue;
    const cols = listColumns(s);
    const rows = list.map((p) => `<tr><td><a href="${p.url}"><code>${esc(p.note)}</code></a></td>${cols.map(([, c]) => `<td>${c(p)}</td>`).join("")}<td class="sum">${p.summary ? esc(p.summary.replace(/\s+/g, " ")) : '<span class="muted">-</span>'}</td></tr>`).join("");
    const body = `<div class="crumbs"><a href="index.html">Overview</a></div><h1>${esc(s.title)}</h1><p class="lead">${list.length} ${esc(s.title.toLowerCase())}. Click a name for the full detail.</p>
<input class="filter" type="search" placeholder="Filter this list…" data-filter><div class="tablewrap"><table class="list"><thead><tr><th>Name</th>${cols.map(([h]) => `<th>${esc(h)}</th>`).join("")}<th>Summary</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    writeFile(path.join(outDir, `${s.id}.html`), pageShell({ title: s.title, root: "", url: `${s.id}.html`, body, site }));
  }

  // ---- overview ----
  {
    const gen = index?.gen ?? "";
    const ctrl = (gen.match(/^Controller: (.*)$/m) ?? [])[1];
    const findings = (gen.match(/## Findings\n([\s\S]*?)(?=\n_Generated by|\n## |$)/) ?? [])[1] ?? "";
    const f = renderMarkdown(findings, { linker: linkerFor("index.html") });
    const notesMd = index ? index.notes.replace(/^\s*## Notes\s*$/m, "").trim() : "";
    const notes = notesMd ? renderMarkdown(notesMd, { linker: linkerFor("index.html") }) : null;
    const cards = SECTIONS.filter((s) => !s.hidden && counts[s.id]).map((s) => `<a class="card" href="${s.id}.html"><span class="num">${counts[s.id]}</span><span>${esc(s.title)}</span></a>`).join("");
    const body = `<h1>${esc(site.name)}</h1>${ctrl ? `<p class="lead">${renderMarkdown(ctrl).html.replace(/^<p>|<\/p>$/g, "")}</p>` : ""}
${index?.summary ? `<div class="summary hero"><div class="slabel">Project overview</div>${renderMarkdown(index.summary).html}</div>` : `<div class="summary empty">No project overview written yet.</div>`}
<div class="cards">${cards}</div>
<h2 id="findings">Findings <a class="anchor" href="#findings">#</a></h2><div class="findings">${f.html || "<p>None.</p>"}</div>
${notes ? `<h2 id="notes">Notes <a class="anchor" href="#notes">#</a></h2>${notes.html}` : ""}`;
    writeFile(path.join(outDir, "index.html"), pageShell({ title: "Overview", root: "", url: "index.html", body, toc: [{ id: "findings", text: "Findings" }, ...(notes ? [{ id: "notes", text: "Notes" }] : [])], site }));
  }

  // ---- nav, search, assets, server ----
  const nav = [{ t: "Overview", u: "index.html" }, ...SECTIONS.filter((s) => !s.hidden && counts[s.id]).map((s) => ({
    t: s.title, u: `${s.id}.html`, n: counts[s.id],
    // Programs/FBs are few and worth listing; long lists (tags, I/O) stay on their section page.
    items: ["programs", "function-blocks", "data-types"].includes(s.id) ? pages.filter((p) => p.section === s).sort((a, b) => (a.fm.scan_order ?? 1e9) - (b.fm.scan_order ?? 1e9) || a.note.localeCompare(b.note)).map((p) => ({ t: p.note, u: p.url })) : undefined,
  }))];
  const search = pages.map((p) => ({
    t: p.kind === "project" ? site.name : p.note, u: p.url, k: KIND_LABEL[p.kind],
    s: (p.summary ?? "").replace(/\s+/g, " ").slice(0, 220),
    x: [p.fm.aliases, p.fm.address, p.fm.data_type, p.fm.pou].flat().filter(Boolean).join(" "),
  }));
  writeFile(path.join(outDir, "assets", "nav.js"), `window.NAV=${JSON.stringify(nav)};`);
  writeFile(path.join(outDir, "assets", "search.js"), `window.SEARCH=${JSON.stringify(search)};`);
  writeFile(path.join(outDir, "assets", "style.css"), CSS);
  writeFile(path.join(outDir, "assets", "app.js"), APP_JS);
  writeFile(path.join(outDir, "server.js"), SERVER_JS);
  writeFile(path.join(outDir, "package.json"), JSON.stringify({ name: "ccw-docs", private: true, type: "module", scripts: { start: "node server.js" }, engines: { node: ">=18" } }, null, 2));
  writeFile(path.join(outDir, "404.html"), pageShell({ title: "Not found", root: "/", url: "404.html", body: `<h1>Page not found</h1><p>This item may have been removed from the project. <a href="/index.html">Back to the overview</a>.</p>`, site }));
  writeFile(path.join(outDir, MARKER), "Generated by ccw-mcp ccw_generate_documentation. Everything here is overwritten on regenerate.\n");

  const sum = { ok: 0, missing: 0, stale: 0 };
  for (const p of pages) if (p.kind !== "local") sum[p.status]++;
  return { out: outDir, pages: pages.length + SECTIONS.filter((s) => !s.hidden && counts[s.id]).length, counts, summaries: sum };
}

export { parsePage };

// ---------- static assets ----------
const CSS = `:root{--bg:#fff;--fg:#1d2330;--muted:#6b7385;--line:#e6e8ee;--side:#f7f8fa;--accent:#d6243c;--accent2:#fdecee;--code:#f4f5f8;--link:#1f5fbf;--warn:#b25b00;--warnbg:#fff4e5;--ok:#1f8a4c}
@media (prefers-color-scheme:dark){:root{--bg:#14161b;--fg:#e4e7ee;--muted:#9097a6;--line:#2a2e37;--side:#191c22;--accent:#ff5a6e;--accent2:#2c1d22;--code:#1e2129;--link:#7fb0ff;--warn:#ffb35c;--warnbg:#2e2416;--ok:#5fd18f}}
*{box-sizing:border-box}html{scroll-padding-top:72px}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.65 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}code{font:13px/1.4 ui-monospace,"Cascadia Code",Consolas,monospace;background:var(--code);padding:1px 5px;border-radius:4px}
.top{position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:16px;height:60px;padding:0 20px;background:var(--bg);border-bottom:1px solid var(--line)}
.brand{font-weight:700;font-size:17px;color:var(--fg)}.brand span{color:var(--accent);margin-left:6px;font-weight:600}.menu{display:none;background:none;border:0;font-size:22px;color:var(--fg);cursor:pointer}
.search{position:relative;margin-left:auto;width:min(420px,50vw)}.search input{width:100%;padding:8px 12px;border:1px solid var(--line);border-radius:8px;background:var(--side);color:var(--fg);font:inherit}
#results{position:absolute;top:44px;left:0;right:0;max-height:70vh;overflow:auto;background:var(--bg);border:1px solid var(--line);border-radius:10px;box-shadow:0 12px 32px rgba(0,0,0,.18)}
#results a{display:block;padding:9px 14px;border-bottom:1px solid var(--line);color:var(--fg)}#results a.sel,#results a:hover{background:var(--accent2);text-decoration:none}#results small{display:block;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.badge{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--accent);margin-right:8px;font-weight:700}
.layout{display:grid;grid-template-columns:270px minmax(0,1fr) 220px;max-width:1440px;margin:0 auto}
.side{position:sticky;top:60px;height:calc(100vh - 60px);overflow:auto;padding:22px 14px 40px 20px;border-right:1px solid var(--line);background:var(--side);font-size:14px}
.side a{display:block;padding:4px 10px;border-radius:6px;color:var(--fg)}.side a.cur{background:var(--accent2);color:var(--accent);font-weight:600}.side .grp{margin-top:14px}
.side .gt{display:flex;justify-content:space-between;font-weight:600;color:var(--muted);text-transform:uppercase;font-size:12px;letter-spacing:.05em;padding:4px 10px}.side .sub a{padding-left:20px;font-size:13.5px}
.content{padding:32px 48px 60px;min-width:0}.toc{position:sticky;top:60px;height:calc(100vh - 60px);overflow:auto;padding:32px 16px;font-size:13px}.toc a{display:block;color:var(--muted);padding:3px 0}.toctitle{font-weight:700;margin-bottom:6px}
h1{font-size:30px;line-height:1.25;margin:6px 0 10px}h2{font-size:21px;margin:34px 0 10px;padding-top:12px;border-top:1px solid var(--line)}h3{font-size:16px;margin:22px 0 6px}
.anchor{opacity:0;font-weight:400;margin-left:4px}h2:hover .anchor,h3:hover .anchor{opacity:.5}.kind{font-size:12px;vertical-align:middle;background:var(--accent2);color:var(--accent);padding:3px 8px;border-radius:20px;font-weight:600}
.crumbs{font-size:13px;color:var(--muted)}.lead{color:var(--muted);font-size:16px}.muted{color:var(--muted)}
.facts{display:flex;flex-wrap:wrap;gap:8px;margin:6px 0 18px}.chip{font-size:13px;border:1px solid var(--line);border-radius:20px;padding:2px 10px}.chip b{color:var(--muted);font-weight:500}.chip.warn{color:var(--warn);border-color:var(--warn)}
.summary{border-left:4px solid var(--accent);background:var(--accent2);padding:12px 18px;border-radius:0 10px 10px 0;margin:10px 0 24px;font-size:16px}.summary p{margin:4px 0}.summary.hero{font-size:17px}
.summary.empty{border-left-color:var(--line);background:var(--side);color:var(--muted);font-size:14px}.slabel{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--accent);font-weight:700}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px;margin:18px 0}.card{border:1px solid var(--line);border-radius:12px;padding:16px;color:var(--fg);display:flex;flex-direction:column}.card:hover{border-color:var(--accent);text-decoration:none}.card .num{font-size:28px;font-weight:700;color:var(--accent)}
.tablewrap{overflow-x:auto;margin:10px 0}table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
table.list td.sum{color:var(--fg);max-width:520px}.filter{width:100%;max-width:360px;padding:7px 11px;border:1px solid var(--line);border-radius:8px;background:var(--side);color:var(--fg);font:inherit;margin:6px 0}
blockquote{margin:10px 0;padding:4px 16px;border-left:3px solid var(--line);color:var(--muted)}.callout{border:1px solid var(--line);border-radius:10px;padding:10px 16px;margin:12px 0}.callout.warning{background:var(--warnbg);border-color:var(--warn)}.ctitle{font-weight:700}
pre.code{background:var(--code);padding:14px 16px;border-radius:10px;overflow:auto}pre.code code{background:none;padding:0}.st .k{color:var(--accent);font-weight:600}.st .c{color:var(--muted);font-style:italic}.st .n{color:var(--ok)}
.rung{display:flex;flex-wrap:wrap;align-items:center;gap:0;margin:8px 0 4px;padding:10px 0}.rail{width:3px;align-self:stretch;background:var(--fg);border-radius:2px;margin:0 4px}.wire{width:14px;height:2px;background:var(--muted)}
.el{display:inline-flex;flex-direction:column;align-items:center;padding:2px 8px;border-radius:6px;cursor:help}.el .sym{font:600 15px ui-monospace,Consolas,monospace;letter-spacing:1px}.el .opnd{font-size:12.5px}.el.coil .sym{color:var(--accent)}
.br{font-size:11px;text-transform:uppercase;color:var(--muted);border:1px dashed var(--muted);border-radius:4px;padding:0 5px;cursor:help}
.fb{display:inline-flex;flex-direction:column;border:1.5px solid var(--fg);border-radius:6px;font-size:12.5px;min-width:120px}.fbh{font-weight:700;padding:3px 8px;border-bottom:1px solid var(--line);background:var(--code)}.fbh .inst{font-weight:400}.pin{padding:1px 8px}.pin b{font-weight:600;color:var(--muted)}
details.raw{margin:2px 0 16px;font-size:13px}details.raw summary{color:var(--muted);cursor:pointer}.nolink{color:var(--fg)}
footer{margin-top:60px;padding-top:14px;border-top:1px solid var(--line);font-size:12.5px;color:var(--muted)}
@media (max-width:1100px){.layout{grid-template-columns:250px minmax(0,1fr)}.toc{display:none}}
@media (max-width:760px){.layout{display:block}.menu{display:block}.side{display:none;position:fixed;top:60px;left:0;right:0;z-index:9;height:calc(100vh - 60px)}body.nav-open .side{display:block}.content{padding:20px 16px 40px}.search{width:auto;flex:1}}
`;

const APP_JS = `(function(){
var R=window.ROOT||"",cur=document.body.dataset.page,nav=document.getElementById("nav");
function a(t,u,n){var e=document.createElement("a");e.href=R+u;e.textContent=t;if(n!=null){var s=document.createElement("span");s.textContent=n;e.className="gt";e.appendChild(s);}if(u===cur)e.classList.add("cur");return e;}
(window.NAV||[]).forEach(function(g){if(!g.items&&g.n==null){nav.appendChild(a(g.t,g.u));return;}var d=document.createElement("div");d.className="grp";d.appendChild(a(g.t,g.u,g.n));
if(g.items){var s=document.createElement("div");s.className="sub";g.items.forEach(function(i){s.appendChild(a(i.t,i.u));});d.appendChild(s);}nav.appendChild(d);});
var c=nav.querySelector(".cur");if(c)c.scrollIntoView({block:"center"});
document.querySelector(".menu").onclick=function(){document.body.classList.toggle("nav-open");};
var f=document.querySelector("[data-filter]");if(f)f.oninput=function(){var q=f.value.toLowerCase();document.querySelectorAll("table.list tbody tr").forEach(function(r){r.hidden=q&&r.textContent.toLowerCase().indexOf(q)<0;});};
var q=document.getElementById("q"),res=document.getElementById("results"),sel=0,hits=[];
function load(cb){if(window.SEARCH)return cb();var s=document.createElement("script");s.src=R+"assets/search.js";s.onload=cb;document.head.appendChild(s);}
function run(){var v=q.value.trim().toLowerCase();if(!v){res.hidden=true;return;}var w=v.split(/\\s+/);
hits=window.SEARCH.map(function(e){var t=e.t.toLowerCase(),h=t+" "+(e.x||"").toLowerCase()+" "+e.s.toLowerCase();for(var i=0;i<w.length;i++)if(h.indexOf(w[i])<0)return null;
return{e:e,s:t===v?0:t.indexOf(v)===0?1:t.indexOf(v)>=0?2:(e.x||"").toLowerCase().indexOf(v)>=0?3:4};}).filter(Boolean).sort(function(x,y){return x.s-y.s||x.e.t.length-y.e.t.length;}).slice(0,25);
sel=0;res.innerHTML="";if(!hits.length){res.innerHTML='<a><small>No matches</small></a>';}hits.forEach(function(h,i){var l=document.createElement("a");l.href=R+h.e.u;if(i===0)l.className="sel";
var b=document.createElement("span");b.className="badge";b.textContent=h.e.k;l.appendChild(b);l.appendChild(document.createTextNode(h.e.t));var sm=document.createElement("small");sm.textContent=h.e.s||h.e.x||"";l.appendChild(sm);res.appendChild(l);});res.hidden=false;}
q.addEventListener("input",function(){load(run);});
q.addEventListener("keydown",function(ev){var ls=res.querySelectorAll("a[href]");if(ev.key==="ArrowDown"||ev.key==="ArrowUp"){ev.preventDefault();if(!ls.length)return;ls[sel].classList.remove("sel");sel=(sel+(ev.key==="ArrowDown"?1:ls.length-1))%ls.length;ls[sel].classList.add("sel");ls[sel].scrollIntoView({block:"nearest"});}
else if(ev.key==="Enter"&&ls[sel]){location.href=ls[sel].href;}else if(ev.key==="Escape"){res.hidden=true;q.blur();}});
document.addEventListener("keydown",function(ev){if(ev.key==="/"&&document.activeElement!==q&&!/INPUT|TEXTAREA/.test(document.activeElement.tagName)){ev.preventDefault();q.focus();}});
document.addEventListener("click",function(ev){if(!ev.target.closest(".search"))res.hidden=true;});
})();
`;

const SERVER_JS = `// Static file server for the generated docs (no dependencies). Railway sets PORT.
// Access control: with DOCS_PASSWORD set, every request needs HTTP Basic auth (user DOCS_USER, default "ccw") and the
// server listens on all interfaces. Without it the server only listens on 127.0.0.1 (local preview), so a deploy that
// lost its password is unreachable instead of public. DOCS_PUBLIC=1 deliberately serves without a password.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
const root = path.dirname(fileURLToPath(import.meta.url));
const types = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };
const password = process.env.DOCS_PASSWORD || "";
const user = process.env.DOCS_USER || "ccw";
const isPublic = process.env.DOCS_PUBLIC === "1";
const host = password || isPublic ? "0.0.0.0" : "127.0.0.1";
const digest = (s) => crypto.createHash("sha256").update(String(s)).digest();
const expected = digest(user + ":" + password);
function authorized(req) {
  if (!password) return true;
  const m = /^Basic\\s+(\\S+)$/i.exec(req.headers.authorization || "");
  return !!m && crypto.timingSafeEqual(digest(Buffer.from(m[1], "base64").toString("utf8")), expected);
}
http.createServer((req, res) => {
  if (!authorized(req)) { res.writeHead(401, { "www-authenticate": 'Basic realm="docs", charset="UTF-8"', "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }); return res.end("Authentication required"); }
  let p;
  try { p = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch { res.writeHead(400); return res.end(); }
  if (p.endsWith("/")) p += "index.html";
  let f = path.join(root, path.normalize(p));
  if (!f.startsWith(root) || /[\\\\/]\\.|server\\.js$|package\\.json$/.test(path.relative(root, f))) f = null;
  if (f && !fs.existsSync(f) && fs.existsSync(f + ".html")) f += ".html";
  if (!f || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404, { "content-type": types[".html"] }); return fs.createReadStream(path.join(root, "404.html")).pipe(res); }
  const ext = path.extname(f);
  res.writeHead(200, { "content-type": types[ext] ?? "application/octet-stream", "cache-control": password ? "private, no-cache" : ext === ".html" ? "no-cache" : "public, max-age=300", "x-content-type-options": "nosniff", "x-robots-tag": "noindex, nofollow", "referrer-policy": "no-referrer" });
  fs.createReadStream(f).pipe(res);
}).listen(process.env.PORT || 8080, host, () => console.log("docs on " + host + ":" + (process.env.PORT || 8080) + (password ? " (basic auth)" : isPublic ? " (PUBLIC, no auth)" : " (local only)")));
`;
