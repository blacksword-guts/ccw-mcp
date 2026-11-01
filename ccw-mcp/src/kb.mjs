// Knowledge base inside the Obsidian vault: ingest documents (PDF manuals, specs, sign-off sheets, notes) as
// cited source pages, and search everything in the vault with BM25 so answers can cite [[Page#Section]].
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { GEN_START, GEN_END, writePage } from "./vault.mjs";

export const KB_EXTENSIONS = [".pdf", ".md", ".markdown", ".txt", ".csv", ".log", ".html", ".htm"];

/** Extracts text as an array of "pages" (PDF pages; one entry for text formats). */
export async function extractText(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".pdf") {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)), useSystemFonts: true, isEvalSupported: false, verbosity: 0 });
    const doc = await task.promise;
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const tc = await (await doc.getPage(i)).getTextContent();
      // Rebuild lines from text items using their end-of-line flags / vertical position.
      let out = "", lastY = null;
      for (const it of tc.items) {
        const y = it.transform?.[5];
        if (lastY !== null && y !== undefined && Math.abs(y - lastY) > 2 && !out.endsWith("\n")) out += "\n";
        out += it.str;
        if (it.hasEOL) out += "\n";
        lastY = y ?? lastY;
      }
      pages.push(out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim());
    }
    await task.destroy(); // pdfjs v6: destroy() lives on the loading task
    return { format: "pdf", pages };
  }
  let text = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  if (ext === ".html" || ext === ".htm") {
    text = text.replace(/<(script|style)[\s\S]*?<\/\1>/gi, "").replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, "\n").replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\n{3,}/g, "\n\n");
    return { format: "html", pages: [text.trim()] };
  }
  const isMd = ext === ".md" || ext === ".markdown";
  // A Markdown source's own YAML front matter is metadata, not content - keep it out of the body and search.
  if (isMd) text = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
  return { format: isMd ? "markdown" : "text", pages: [text] };
}

function sha256(file) { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); }
const safe = (s) => String(s).replace(/[\\/:*?"<>|#^[\]]/g, "_").trim();

/**
 * Ingests one file. The original is copied untouched to Sources/_raw/<sha8>-<name>; the readable page is
 * Sources/<title>.md. `known` = Set of lowercase project identifiers (tags, POUs, aliases) to cross-link.
 */
export async function ingestFile(vaultDir, file, { title, kind = "document", known = new Map() } = {}) {
  const hash = sha256(file);
  const rawRel = path.join("Sources", "_raw", `${hash.slice(0, 8)}-${path.basename(file)}`);
  const rawAbs = path.join(vaultDir, rawRel);
  fs.mkdirSync(path.dirname(rawAbs), { recursive: true });
  if (!fs.existsSync(rawAbs)) fs.copyFileSync(file, rawAbs);

  const { format, pages } = await extractText(file);
  const name = safe(title || path.basename(file, path.extname(file)));
  const body = [`# ${name}`, "", `Source file: \`${path.basename(file)}\` · ${format}${format === "pdf" ? ` · ${pages.length} pages` : ""} · original kept at \`${rawRel.replace(/\\/g, "/")}\``, ""];
  const chars = pages.reduce((n, p) => n + p.length, 0);
  if (format === "pdf" && chars < 20 * pages.length) body.push("> [!warning] Little or no text could be extracted - this PDF is probably scanned images and needs OCR.", "");

  // Project identifiers mentioned in the document become links, so the graph connects manuals to tags.
  const all = pages.join("\n");
  const mentions = [];
  for (const id of new Set([...all.matchAll(/[A-Za-z_][A-Za-z0-9_]{3,}/g)].map((m) => m[0].toLowerCase()))) {
    if (known.has(id)) mentions.push(known.get(id));
  }
  if (mentions.length) body.push(`**Mentions project items:** ${[...new Set(mentions)].sort().map((m) => `[[${m}]]`).join(" · ")}`, "");

  if (format === "pdf") {
    pages.forEach((p, i) => body.push(`## Page ${i + 1}`, "", escapeBody(p) || "_(no text)_", ""));
  } else if (format === "markdown") {
    body.push("## Content", "", demote(pages[0]), "");
  } else {
    body.push("## Content", "", escapeBody(pages[0]), "");
  }
  const rel = `Sources/${name}`;
  const res = writePage(vaultDir, rel, { type: "source", kind, format, pages: pages.length, sha256: hash, original: path.basename(file), ingested: new Date().toISOString().slice(0, 10), tags: ["ccw/source", `ccw/source/${kind}`] }, body.join("\n"));
  return { page: rel, status: res, pages: pages.length, chars, mentions: mentions.length };
}

/** Keeps document headings below our own "## Content" level so citations stay unambiguous. */
function demote(md) {
  return md.replace(/^(#{1,5}) /gm, (m, h) => `${"#".repeat(Math.min(h.length + 2, 6))} `).replace(new RegExp(GEN_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"), "");
}
/** Text from PDFs/plain files: neutralise lines Markdown would treat as headings or our markers. */
function escapeBody(t) {
  return t.replace(/^(#+)/gm, "\\$1").replaceAll(GEN_START, "").replaceAll(GEN_END, "");
}

// ---------- search ----------
const STOP = new Set("a an and are as at be by for from has have in is it its of on or that the this to was were will with not no can do does".split(" "));
const tokenize = (s) => (s.toLowerCase().match(/0x[0-9a-f]+|[a-z0-9_]+/g) || []).filter((t) => !STOP.has(t) && t.length > 1);

function chunks(vaultDir) {
  const out = [];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.name.startsWith(".") || e.name === "_raw") ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith(".md") ? [path.join(d, e.name)] : []);
  for (const f of fs.existsSync(vaultDir) ? walk(vaultDir) : []) {
    const rel = path.relative(vaultDir, f).replace(/\\/g, "/");
    const note = path.basename(f, ".md");
    const area = rel.startsWith("Sources/") ? "sources" : rel.startsWith("Log/") ? "log" : "project";
    const text = fs.readFileSync(f, "utf8").replace(/^---[\s\S]*?\n---\n/, "").replace(/<!-- ccw-mcp:generated:(start|end)[^>]*-->/g, "");
    let heading = null, buf = [];
    const flush = () => { const t = buf.join("\n").trim(); if (t) out.push({ note, rel, area, heading, text: t }); buf = []; };
    for (const line of text.split(/\r?\n/)) {
      const h = line.match(/^#{2,6} (.+)$/);
      if (h) { flush(); heading = h[1].trim(); } else buf.push(line);
    }
    flush();
  }
  return out;
}

/** BM25 over vault sections. scope: all | sources | log | project. */
export function search(vaultDir, query, { limit = 8, scope = "all" } = {}) {
  const docs = chunks(vaultDir).filter((c) => scope === "all" || c.area === scope);
  const q = [...new Set(tokenize(query))];
  if (!q.length || !docs.length) return [];
  const toks = docs.map((d) => tokenize(`${d.note} ${d.heading ?? ""} ${d.text}`));
  const avg = toks.reduce((n, t) => n + t.length, 0) / toks.length;
  const df = new Map(q.map((t) => [t, toks.filter((ts) => ts.includes(t)).length]));
  const k1 = 1.4, b = 0.75, N = docs.length;
  const scored = docs.map((d, i) => {
    const tf = new Map();
    for (const t of toks[i]) if (df.has(t)) tf.set(t, (tf.get(t) ?? 0) + 1);
    let s = 0;
    for (const t of q) {
      const f = tf.get(t) ?? 0;
      if (!f) continue;
      const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
      s += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * toks[i].length / avg));
    }
    return { d, s };
  }).filter((x) => x.s > 0).sort((a, b2) => b2.s - a.s).slice(0, limit);
  return scored.map(({ d, s }) => ({
    cite: d.heading ? `[[${d.note}#${d.heading}]]` : `[[${d.note}]]`,
    area: d.area, file: d.rel, score: Number(s.toFixed(2)), snippet: snippet(d.text, q),
  }));
}

function snippet(text, q) {
  const flat = text.replace(/\s+/g, " ");
  const lower = flat.toLowerCase();
  const hit = q.map((t) => lower.indexOf(t)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, hit - 160);
  return (start ? "…" : "") + flat.slice(start, start + 420) + (start + 420 < flat.length ? "…" : "");
}

export function listSources(vaultDir) {
  const d = path.join(vaultDir, "Sources");
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter((f) => f.endsWith(".md")).map((f) => {
    const fm = fs.readFileSync(path.join(d, f), "utf8").match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    const get = (k) => fm.match(new RegExp(`^${k}: (.*)$`, "m"))?.[1]?.replace(/^"|"$/g, "") ?? null;
    return { page: `Sources/${f.slice(0, -3)}`, kind: get("kind"), format: get("format"), pages: Number(get("pages")) || null, original: get("original"), ingested: get("ingested") };
  });
}
