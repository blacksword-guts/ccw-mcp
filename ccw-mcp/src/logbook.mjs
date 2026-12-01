// Machine logbook inside the Obsidian vault: one note per diagnosis / change / commissioning step / maintenance
// event, linked to the tags and POUs involved. Entries are records - written once, never regenerated.
// Log.md (generated) lists them; ccw_export_vault adds a "Logbook" section to every related page.
import fs from "node:fs";
import path from "node:path";
import { frontmatter, writePage } from "./vault.mjs";

export const LOG_KINDS = ["diagnosis", "change", "commissioning", "maintenance", "incident", "note", "plc-write"];

const safe = (s) => String(s).replace(/[\\/:*?"<>|#^[\]]/g, "_").replace(/\s+/g, " ").trim().slice(0, 80);

/** Parses the YAML subset we write (scalars and "- item" lists). */
export function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const out = {};
  if (!m) return out;
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const item = line.match(/^\s+- (.*)$/);
    if (item && key) { (out[key] = Array.isArray(out[key]) ? out[key] : []).push(unq(item[1])); continue; }
    const kv = line.match(/^([\w-]+):\s?(.*)$/);
    if (kv) { key = kv[1]; out[key] = kv[2] === "" ? [] : unq(kv[2]); }
  }
  return out;
}
const unq = (s) => { s = s.trim(); if (s.startsWith('"')) { try { return JSON.parse(s); } catch { /* fallthrough */ } } return s; };

/**
 * Adds an entry. `known` maps lowercase identifiers -> note names (links only for things that exist).
 * Returns { page, file }.
 */
export function addEntry(vaultDir, entry, known = new Map()) {
  const kind = LOG_KINDS.includes(entry.kind) ? entry.kind : "note";
  const now = entry.date ? new Date(entry.date) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error(`Invalid date: ${entry.date}`);
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}${pad(now.getMinutes())}`;
  const dir = path.join(vaultDir, "Log");
  fs.mkdirSync(dir, { recursive: true });
  let base = `${stamp} ${safe(entry.title)}`, n = 2;
  while (fs.existsSync(path.join(dir, `${base}.md`))) base = `${stamp} ${safe(entry.title)} (${n++})`;

  const related = [...new Set((entry.related ?? []).map(String).filter(Boolean))];
  const linkOf = (r) => { const k = known.get(r.toLowerCase()); return k ? `[[${k}]]` : `\`${r}\``; };
  const fm = {
    type: "log", kind, date: `${stamp.slice(0, 10)}T${stamp.slice(11, 13)}:${stamp.slice(13)}`,
    author: entry.author || null, status: entry.status || (kind === "diagnosis" || kind === "incident" ? "open" : null),
    related: related.length ? related : null, recorded_by: entry.recordedBy || null,
    tags: ["ccw/log", `ccw/log/${kind}`],
  };
  const body = [
    `# ${entry.title}`, "",
    `**${kind[0].toUpperCase()}${kind.slice(1)}** · ${stamp.slice(0, 10)} ${stamp.slice(11, 13)}:${stamp.slice(13)}${entry.author ? ` · ${entry.author}` : ""}${fm.status ? ` · status: ${fm.status}` : ""}`, "",
    ...(related.length ? [`**Related:** ${related.map(linkOf).join(" · ")}`, ""] : []),
    "## Summary", "", String(entry.summary ?? "").trim() || "_(none)_", "",
    ...(entry.details ? ["## Details", "", String(entry.details).trim(), ""] : []),
  ].join("\n");
  const file = path.join(dir, `${base}.md`);
  fs.writeFileSync(file, `${frontmatter(fm)}${body}\n`, "utf8");
  refreshIndex(vaultDir);
  return { page: `Log/${base}`, file };
}

export function listEntries(vaultDir, { related, kind, since, status, limit } = {}) {
  const dir = path.join(vaultDir, "Log");
  if (!fs.existsSync(dir)) return [];
  let rows = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => {
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    const fm = parseFrontmatter(text);
    const title = text.match(/^# (.+)$/m)?.[1] ?? f.slice(17, -3);
    const summary = text.split(/^## Summary\s*$/m)[1]?.split(/^## /m)[0]?.trim() ?? "";
    return { page: `Log/${f.slice(0, -3)}`, title, kind: fm.kind, date: fm.date, status: fm.status ?? null, author: fm.author ?? null, related: Array.isArray(fm.related) ? fm.related : fm.related ? [fm.related] : [], summary };
  });
  if (related) rows = rows.filter((r) => r.related.some((x) => x.toLowerCase() === related.toLowerCase()));
  if (kind) rows = rows.filter((r) => r.kind === kind);
  if (status) rows = rows.filter((r) => r.status === status);
  if (since) rows = rows.filter((r) => String(r.date) >= since);
  rows.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  return limit ? rows.slice(0, limit) : rows;
}

/** Updates the status line of an entry (e.g. open -> resolved) and appends a dated follow-up. */
export function updateEntry(vaultDir, page, { status, followUp, author }) {
  const file = path.join(vaultDir, `${page}.md`);
  if (!fs.existsSync(file)) throw new Error(`Log entry not found: ${page}`);
  let text = fs.readFileSync(file, "utf8");
  if (status) {
    text = /^status: .*$/m.test(text) ? text.replace(/^status: .*$/m, `status: ${status}`) : text.replace(/^type: log$/m, `type: log\nstatus: ${status}`);
    text = text.replace(/ · status: \w+/, ` · status: ${status}`);
  }
  if (followUp) {
    const d = new Date().toISOString().slice(0, 16).replace("T", " ");
    if (!/^## Follow-up\s*$/m.test(text)) text = `${text.trimEnd()}\n\n## Follow-up\n`;
    text = `${text.trimEnd()}\n\n- **${d}**${author ? ` (${author})` : ""}${status ? ` [${status}]` : ""}: ${followUp.trim()}\n`;
  }
  fs.writeFileSync(file, text, "utf8");
  refreshIndex(vaultDir);
  return { page, status: status ?? null };
}

export function refreshIndex(vaultDir) {
  const rows = listEntries(vaultDir);
  const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const open = rows.filter((r) => r.status === "open");
  const body = [
    "# Logbook", "",
    `${rows.length} entries · ${open.length} open`, "",
    ...(open.length ? ["## Open", "", ...open.map((r) => `- [[${r.page.slice(4)}\\|${r.title}]] (${r.kind})`.replace("\\|", "|")), ""] : []),
    "## All entries", "",
    "| Date | Kind | Entry | Status | Related |", "|---|---|---|---|---|",
    ...rows.map((r) => `| ${cell(String(r.date).replace("T", " "))} | ${r.kind} | [[${r.page.slice(4)}\\|${cell(r.title)}]] | ${r.status ?? ""} | ${cell(r.related.join(", "))} |`),
    "",
  ].join("\n");
  writePage(vaultDir, "Log", { type: "moc", tags: ["ccw/moc"] }, body);
}
