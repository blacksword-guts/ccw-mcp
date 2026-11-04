// Short plain-language summaries of vault pages (project, POUs, tags, I/O, data types, HMI tags), written by
// Claude and kept in the vault so they survive regeneration and can be edited in Obsidian.
//
// A summary lives in the notes area of a generated page, right after GEN_END:
//
//   > [!summary] Summary
//   > Fills bay 1 with seed, then ...
//
//   %% ccw-summary-of: 3f9c0a12be %%
//
// The hash is of the generated block the summary was written against. When the generated block changes
// (logic, usage, comments), the summary is reported as "stale" so it can be reviewed.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { GEN_START, GEN_END } from "./vault.mjs";

/** Vault folders / root pages that get summaries, in the order they should be written (project last). */
export const SUMMARY_KINDS = ["pou", "io", "tag", "data_type", "hmi", "local", "project"];
const FOLDER_KIND = { POUs: "pou", IO: "io", Tags: "tag", DataTypes: "data_type", HMI: "hmi", Locals: "local" };

const BLOCK_RE = /\n*> \[!summary\][^\n]*\n((?:>[^\n]*(?:\n|$))*)\s*%% ccw-summary-of: ([0-9a-f]*) %%[ \t]*\n?/;

/** Minimal parser for the frontmatter vault.mjs writes (scalars, JSON-quoted strings, "  - item" lists). */
export function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!m) return { fm: {}, rest: text };
  const fm = {};
  const val = (s) => {
    if (/^".*"$/.test(s)) { try { return JSON.parse(s); } catch { return s.slice(1, -1); } }
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    if (s === "true" || s === "false") return s === "true";
    return s;
  };
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const item = line.match(/^\s+- (.*)$/);
    if (item && key) { if (!Array.isArray(fm[key])) fm[key] = []; fm[key].push(val(item[1])); continue; }
    const kv = line.match(/^([\w-]+):\s?(.*)$/);
    if (kv) { key = kv[1]; fm[key] = kv[2] === "" ? [] : val(kv[2]); }
  }
  return { fm, rest: text.slice(m[0].length) };
}

/** Hash of a generated block, ignoring logbook / knowledge-base links (new entries are not a change to the item). */
export function genHash(gen) {
  const core = gen.replace(/\r\n/g, "\n").replace(/\n## Logbook\n[\s\S]*$/, "").replace(/^- (\[\[Log\]\]|Knowledge base:).*\n?/gm, "").trim();
  return crypto.createHash("sha1").update(core).digest("hex").slice(0, 10);
}

/** Splits one vault page into frontmatter, generated block, summary and the rest of the notes. */
export function parsePage(text) {
  const { fm, rest } = parseFrontmatter(text);
  const s = rest.indexOf(GEN_START), e = rest.indexOf(GEN_END);
  if (s < 0 || e < 0) return { fm, gen: null, notes: rest, summary: null, summaryOf: null };
  const gen = rest.slice(s + GEN_START.length, e).trim();
  let notes = rest.slice(e + GEN_END.length);
  let summary = null, summaryOf = null;
  const m = notes.match(BLOCK_RE);
  if (m) {
    summary = m[1].split("\n").map((l) => l.replace(/^> ?/, "")).join("\n").trim();
    summaryOf = m[2];
    notes = notes.replace(BLOCK_RE, "\n");
  }
  return { fm, gen, notes, summary, summaryOf };
}

const walkMd = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.name.startsWith(".") ? [] : e.isDirectory() ? walkMd(path.join(d, e.name)) : e.name.endsWith(".md") ? [path.join(d, e.name)] : []);

/** Every summarisable page of the vault: { rel, note, kind, file, fm, gen, notes, summary, status }. */
export function readPages(vaultDir) {
  const out = [];
  for (const [folder, kind] of Object.entries(FOLDER_KIND)) {
    const d = path.join(vaultDir, folder);
    if (!fs.existsSync(d)) continue;
    for (const f of walkMd(d)) out.push({ rel: `${folder}/${path.basename(f, ".md")}`, kind, file: f });
  }
  const idx = path.join(vaultDir, "Index.md");
  if (fs.existsSync(idx)) out.push({ rel: "Index", kind: "project", file: idx });
  return out.map((p) => {
    const parsed = parsePage(fs.readFileSync(p.file, "utf8"));
    const status = parsed.gen === null ? "user-page" : !parsed.summary ? "missing" : parsed.summaryOf !== genHash(parsed.gen) ? "stale" : "ok";
    return { ...p, note: p.rel.split("/").pop(), ...parsed, status };
  });
}

/** Compact text of a generated block for a summary prompt: links -> labels, raw rung text dropped. */
function compact(gen, max) {
  const t = gen.replace(/```text\n[\s\S]*?```\n?/g, "").replace(/\[\[([^\]|]+?)(?:\\?\|([^\]]+))?\]\]/g, (m, a, b) => b ?? a).replace(/\n{3,}/g, "\n\n").trim();
  return t.length > max ? `${t.slice(0, max)}\n… (truncated - read the full page or ccw_read_pou for more)` : t;
}

/**
 * Pages that need a summary. status: "todo" (missing + stale, default) | "missing" | "stale" | "ok" | "all".
 * Locals are skipped unless kinds includes "local". The project page comes last and carries the POU summaries.
 */
export function listSummaries(vaultDir, { status = "todo", kinds, limit = 40, maxChars = 1200 } = {}) {
  const pages = readPages(vaultDir).filter((p) => p.gen !== null);
  const want = kinds?.length ? new Set(kinds) : new Set(SUMMARY_KINDS.filter((k) => k !== "local"));
  const counts = {};
  for (const p of pages) { counts[p.kind] ??= { ok: 0, missing: 0, stale: 0 }; counts[p.kind][p.status]++; }
  const match = (p) => status === "all" || (status === "todo" ? p.status !== "ok" : p.status === status);
  const items = pages.filter((p) => want.has(p.kind) && match(p))
    .sort((a, b) => SUMMARY_KINDS.indexOf(a.kind) - SUMMARY_KINDS.indexOf(b.kind) || a.rel.localeCompare(b.rel));
  const pouSummaries = pages.filter((p) => p.kind === "pou" && p.summary).map((p) => `- ${p.note}: ${p.summary}`).join("\n");
  return {
    counts,
    total: items.length,
    items: items.slice(0, limit).map((p) => ({
      page: p.rel, kind: p.kind, status: p.status, current: p.summary,
      context: p.kind === "project" ? `${compact(p.gen, maxChars)}${pouSummaries ? `\n\nProgram / FB summaries:\n${pouSummaries}` : ""}` : compact(p.gen, maxChars),
    })),
  };
}

/** Resolves "POUs/Main", "Main" or "Index" to a page; throws on unknown or ambiguous names. */
function resolvePage(pages, ref) {
  const r = String(ref).replace(/\\/g, "/").replace(/\.md$/i, "").toLowerCase();
  const hits = pages.filter((p) => p.rel.toLowerCase() === r);
  const byNote = hits.length ? hits : pages.filter((p) => p.note.toLowerCase() === r);
  if (byNote.length === 1) return byNote[0];
  throw new Error(byNote.length ? `Ambiguous page "${ref}": ${byNote.map((p) => p.rel).join(", ")}` : `No generated vault page "${ref}"`);
}

/** Writes summaries [{page, summary}] into the vault. Returns per-item results; other notes are untouched. */
export function setSummaries(vaultDir, items) {
  const pages = readPages(vaultDir).filter((p) => p.gen !== null);
  return items.map(({ page, summary }) => {
    try {
      const text = String(summary ?? "").trim();
      if (!text) throw new Error("empty summary");
      const p = resolvePage(pages, page);
      const raw = fs.readFileSync(p.file, "utf8");
      const e = raw.indexOf(GEN_END) + GEN_END.length;
      const notes = raw.slice(e).replace(BLOCK_RE, "\n").replace(/^\n+/, "\n");
      const block = `\n\n> [!summary] Summary\n${text.split(/\r?\n/).map((l) => `> ${l}`.trimEnd()).join("\n")}\n\n%% ccw-summary-of: ${genHash(p.gen)} %%\n`;
      fs.writeFileSync(p.file, raw.slice(0, e) + block + notes, "utf8");
      return { page: p.rel, status: p.summary ? "updated" : "created" };
    } catch (err) {
      return { page, error: err.message };
    }
  });
}
