// Generates an Obsidian vault (plain Markdown + [[wikilinks]]) describing a CCW controller project:
// one page per POU, global variable, POU-local variable and HMI tag, plus index / map-of-content pages.
//
// Regeneration is safe for hand-written notes: each generated page has a generated block between
// GEN_START and GEN_END; everything after GEN_END (the "Notes" section) is kept as-is. Pages without the
// markers are treated as the user's own and never overwritten.
import fs from "node:fs";
import path from "node:path";
import { rungToText, references } from "./ladder.mjs";

export const GEN_START = "<!-- ccw-mcp:generated:start - edits above the end marker are overwritten on regenerate -->";
export const GEN_END = "<!-- ccw-mcp:generated:end - write your own notes below this line -->";

const DEFAULT_NOTES = "\n## Notes\n\n";
const WRITE_OPS = ["OTE", "OTS", "OTR", "OTN", "OTP"];
const OP_NAME = { XIC: "XIC", XIO: "XIO", OTE: "OTE", OTS: "OTL", OTR: "OTU" };

/** Characters Obsidian can't have in a note name / link target. */
function safeName(s) { return String(s).replace(/[\\/:*?"<>|#^[\]]/g, "_"); }

function yamlValue(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.length ? `\n${v.map((x) => `  - ${yamlValue(x)}`).join("\n")}` : null;
  const s = String(v);
  return /^[\w.\-%# ]+$/.test(s) && !/^(true|false|null|yes|no|\d.*)$/i.test(s) ? s : JSON.stringify(s);
}

export function frontmatter(obj) {
  const lines = Object.entries(obj).map(([k, v]) => [k, yamlValue(v)]).filter(([, v]) => v !== null).map(([k, v]) => `${k}:${v.startsWith("\n") ? "" : " "}${v}`);
  return `---\n${lines.join("\n")}\n---\n`;
}

const mdCell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

/**
 * @param model {
 *   solution: { name, path },
 *   controller: { catalog?, firmware?, ip?, resource? },
 *   pous: [{ name, type, language, order, comment, parsed, locals: [{name,type,direction,initialValue,comment}] }],
 *   globals: [variable objects from projectdb (scope global)],
 *   hmiTags?: [{ name, address, dataType, access, description }]
 * }
 * @returns Map<relativePath, { frontmatter, body }>
 */
export function buildVault(model) {
  const pages = new Map();
  const pouNames = new Map(model.pous.map((p) => [p.name.toLowerCase(), p.name]));
  const globals = new Map(model.globals.map((v) => [v.name.toLowerCase(), v]));
  const aliasToGlobal = new Map(model.globals.filter((v) => v.alias).map((v) => [v.alias.toLowerCase(), v]));
  const localsOf = new Map(model.pous.map((p) => [p.name.toLowerCase(), new Map(p.locals.map((l) => [l.name.toLowerCase(), l]))]));

  const pouPage = (n) => `POUs/${safeName(n)}`;
  const globalPage = (v) => `${v.kind === "io" ? "IO" : "Tags"}/${safeName(v.name)}`;
  const localPage = (pou, l) => `Locals/${safeName(pou)}.${safeName(l.name)}`;

  /** Resolves an operand inside POU `pou` to { page, label } or null (literal / unknown / library block). */
  function resolve(pou, operand) {
    if (!operand) return null;
    const base = operand.split(/[.[]/)[0].toLowerCase();
    const loc = localsOf.get(pou.toLowerCase())?.get(base);
    if (loc) return { page: localPage(pou, loc), key: `${pou}.${loc.name}` };
    const g = globals.get(base) ?? aliasToGlobal.get(base);
    if (g) return { page: globalPage(g), key: g.name };
    return null;
  }

  const link = (page, label) => {
    const target = page.split("/").pop();
    return label && label !== target ? `[[${target}\\|${label}]]` : `[[${target}]]`;
  };
  // Pipes inside table cells must be escaped; outside tables use a plain pipe.
  const plainLink = (page, label) => link(page, label).replace("\\|", "|");

  // usage index: key -> [{ pou, rung, usage, write }]
  const usage = new Map();
  const addUse = (key, u) => { if (!usage.has(key)) usage.set(key, []); usage.get(key).push(u); };

  // ---------- POU pages ----------
  for (const p of model.pous) {
    const opLink = (operand, alias) => {
      if (!operand) return "";
      const r = resolve(p.name, operand);
      const shown = alias ? `${operand}{${alias}}` : operand;
      return r ? plainLink(r.page, shown) : shown;
    };
    const lines = [];
    lines.push(`# ${p.name}`, "");
    lines.push(`**${p.type.replace("_", " ")}** · ${p.language}${p.order != null ? ` · scan order ${p.order}` : ""}`, "");
    if (p.comment) lines.push(`> ${p.comment}`, "");
    if (p.locals.length) {
      lines.push(p.type === "program" ? "## Local variables" : "## Parameters and locals", "");
      lines.push("| Name | Dir | Type | Initial | Comment |", "|---|---|---|---|---|");
      for (const l of p.locals) {
        const typeCell = pouNames.has(String(l.type).toLowerCase()) ? link(pouPage(pouNames.get(l.type.toLowerCase()))) : mdCell(l.type);
        lines.push(`| ${link(localPage(p.name, l), l.name)} | ${mdCell(l.direction ?? "")} | ${typeCell} | ${mdCell(l.initialValue ?? "")} | ${mdCell(l.comment ?? "")} |`);
      }
      lines.push("");
    }
    if (p.parsed?.format === "LD") {
      lines.push("## Rungs", "");
      for (const r of p.parsed.rungs) {
        lines.push(`### Rung ${r.number}`, "");
        if (r.comment) lines.push(...r.comment.split(/\r?\n/).map((c) => `> ${c}`), "");
        const parts = r.elements.map((e) => {
          if (["BST", "NXB", "BND"].includes(e.op)) return `**${e.op}**`;
          if (e.op === "FB") {
            const type = pouNames.has(String(e.block).toLowerCase()) ? plainLink(pouPage(pouNames.get(e.block.toLowerCase())), e.block) : e.block;
            const inst = e.instance && !/^\d+$/.test(e.instance) ? `:${opLink(e.instance)}` : "";
            const pins = [
              ...e.inputs.filter((x) => x.operand).map((x) => `${x.pin}:=${opLink(x.operand, x.alias)}`),
              ...e.outputs.filter((x) => x.operand).map((x) => `${x.pin}=>${opLink(x.operand, x.alias)}`),
            ];
            return `\\[${type}${inst}(${pins.join(", ")})\\]`;
          }
          return `${OP_NAME[e.op] ?? e.op}(${opLink(e.operand, e.alias)})`;
        });
        lines.push(parts.join(" "), "");
        lines.push("```text", rungToText(r), "```", "");
      }
      for (const ref of references(p.parsed)) {
        const r = resolve(p.name, ref.name);
        if (r) addUse(r.key, { pou: p.name, rung: ref.rung, usage: ref.usage, write: /write/.test(ref.usage) });
      }
    } else if (p.parsed) {
      lines.push("## Source (ST)", "", "```iecst", p.parsed.body.trim(), "```", "");
      const body = p.parsed.body;
      const ids = new Set([...body.matchAll(/[A-Za-z_]\w*/g)].map((m) => m[0]));
      for (const id of ids) {
        const r = resolve(p.name, id);
        if (r) addUse(r.key, { pou: p.name, rung: null, usage: new RegExp(`\\b${id}\\b[^;=]*:=`).test(body) ? "assigned in ST" : "used in ST", write: new RegExp(`\\b${id}\\s*:=`).test(body) });
      }
    }
    pages.set(pouPage(p.name), {
      frontmatter: { type: "pou", kind: p.type, language: p.language, scan_order: p.order, rungs: p.parsed?.rungs?.length, tags: ["ccw/pou", `ccw/${p.type}`] },
      body: lines.join("\n"),
    });
  }

  // Back-links from POU pages: which variables each POU reads/writes.
  const perPou = new Map();
  for (const [key, uses] of usage) for (const u of uses) {
    if (!perPou.has(u.pou)) perPou.set(u.pou, { reads: new Set(), writes: new Set() });
    perPou.get(u.pou)[u.write ? "writes" : "reads"].add(key);
  }
  const keyPage = (key) => {
    const [a, b] = key.includes(".") && localsOf.has(key.split(".")[0].toLowerCase()) ? key.split(".") : [null, key];
    if (a) return localPage(pouNames.get(a.toLowerCase()) ?? a, { name: b });
    return globalPage(globals.get(key.toLowerCase()));
  };
  for (const [pou, rw] of perPou) {
    const pg = pages.get(pouPage(pou));
    const fmt = (set) => [...set].sort().map((k) => plainLink(keyPage(k), k.includes(".") ? k.split(".")[1] : k)).join(" · ") || "_none_";
    pg.body += `\n## Writes\n\n${fmt(rw.writes)}\n\n## Reads\n\n${fmt(new Set([...rw.reads].filter((k) => !rw.writes.has(k))))}\n`;
  }

  // ---------- variable pages ----------
  const hmiByVar = new Map();
  for (const t of model.hmiTags ?? []) {
    const r = t.address ? (globals.get(t.address.split(/[.[]/)[0].toLowerCase()) ?? aliasToGlobal.get(t.address.split(/[.[]/)[0].toLowerCase())) : null;
    if (r) { if (!hmiByVar.has(r.name)) hmiByVar.set(r.name, []); hmiByVar.get(r.name).push(t); }
  }
  const usageSection = (key) => {
    const uses = usage.get(key) ?? [];
    if (!uses.length) return "## Used in\n\n_Not referenced by any POU._\n";
    const rows = uses.map((u) => `| ${link(pouPage(u.pou), u.pou)} | ${u.rung ? link(`${pouPage(u.pou)}#Rung ${u.rung}`, `Rung ${u.rung}`) : ""} | ${mdCell(u.usage)} |`);
    return `## Used in\n\n| POU | Rung | Usage |\n|---|---|---|\n${rows.join("\n")}\n`;
  };

  for (const v of model.globals) {
    const uses = usage.get(v.name) ?? [];
    const lines = [`# ${v.name}`, ""];
    if (v.alias) lines.push(`**Alias:** ${v.alias}`, "");
    if (v.comment) lines.push(`> ${v.comment}`, "");
    lines.push("| Property | Value |", "|---|---|");
    for (const [k, val] of [["Type", v.type], ["Kind", v.kind], ["Direction", v.direction], ["Address", v.wiring], ["I/O device", v.ioDevice], ["Slot", v.ioSlot], ["Channel", v.ioChannel], ["Initial value", v.initialValue], ["Retain", v.retain ? "yes" : null], ["Access", v.access]]) {
      if (val !== null && val !== undefined && val !== "") lines.push(`| ${k} | ${mdCell(val)} |`);
    }
    lines.push("", usageSection(v.name));
    const hmi = hmiByVar.get(v.name) ?? [];
    if (hmi.length) lines.push("## Shown on HMI", "", ...hmi.map((t) => `- ${plainLink(`HMI/${safeName(t.name)}`, t.name)} (\`${t.address}\`)`), "");
    pages.set(globalPage(v), {
      frontmatter: {
        type: v.kind === "io" ? "io" : "tag", data_type: v.type, kind: v.kind, direction: v.direction, address: v.wiring,
        aliases: v.alias ? [v.alias] : null, writers: uses.filter((u) => u.write).length, readers: uses.filter((u) => !u.write).length,
        on_hmi: hmi.length || null,
        tags: [v.kind === "io" ? "ccw/io" : "ccw/tag", ...(uses.length ? [] : [hmi.length ? "ccw/hmi-only" : "ccw/unused"])],
      },
      body: lines.join("\n"),
    });
  }

  for (const p of model.pous) {
    for (const l of p.locals) {
      const key = `${p.name}.${l.name}`;
      const lines = [`# ${p.name}.${l.name}`, "", `Local of ${link(pouPage(p.name), p.name)}${l.direction ? ` · ${l.direction}` : ""}`, ""];
      if (l.comment) lines.push(`> ${l.comment}`, "");
      const typeLink = pouNames.has(String(l.type).toLowerCase()) ? plainLink(pouPage(pouNames.get(l.type.toLowerCase()))) : `\`${l.type}\``;
      lines.push(`**Type:** ${typeLink}${l.initialValue ? ` · **Initial:** \`${l.initialValue}\`` : ""}`, "", usageSection(key));
      pages.set(localPage(p.name, l), {
        frontmatter: { type: "local", pou: p.name, data_type: l.type, direction: l.direction, tags: ["ccw/local"] },
        body: lines.join("\n"),
      });
    }
  }

  // ---------- HMI pages ----------
  for (const t of model.hmiTags ?? []) {
    const base = t.address ? t.address.split(/[.[]/)[0].toLowerCase() : null;
    const g = base ? (globals.get(base) ?? aliasToGlobal.get(base)) : null;
    const lines = [`# ${t.name}`, "", `PanelView tag → ${g ? plainLink(globalPage(g), t.address) : `\`${t.address ?? "(memory tag)"}\`${t.address ? " ⚠️ **no matching PLC variable**" : ""}`}`, ""];
    if (t.description) lines.push(`> ${t.description}`, "");
    lines.push(`| Property | Value |`, `|---|---|`, `| Controller | ${mdCell(t.controller ?? "")} |`, `| Data type code | ${mdCell(t.dataType ?? "")} |`, `| Access | ${mdCell(t.access ?? "")} |`, "");
    pages.set(`HMI/${safeName(t.name)}`, {
      frontmatter: { type: "hmi_tag", address: t.address, plc_variable_exists: t.address ? !!g : null, tags: ["ccw/hmi", ...(t.address && !g ? ["ccw/broken-binding"] : [])] },
      body: lines.join("\n"),
    });
  }

  // ---------- user data types ----------
  const dataTypes = model.dataTypes ?? [];
  for (const d of dataTypes) {
    const lines = [`# ${d.name}`, "", `**${d.class ?? "data type"}**${d.baseType ? ` of \`${d.baseType}\`` : ""}`, ""];
    if (d.comment) lines.push(`> ${d.comment}`, "");
    if (d.fields?.length) {
      lines.push("## Fields", "", "| Field | Type | Comment |", "|---|---|---|", ...d.fields.map((f) => `| ${mdCell(f.name)} | ${mdCell(f.type)} | ${mdCell(f.comment ?? "")} |`), "");
    }
    if (d.elementType) lines.push(`**Elements:** \`${d.elementType}\` · **Bounds:** ${(d.dimensions ?? []).map(([a, b]) => `[${a}..${b}]`).join(" ") || "?"}`, "");
    const users = [
      ...model.globals.filter((v) => String(v.type).toLowerCase() === d.name.toLowerCase()).map((v) => link(globalPage(v), v.name)),
      ...model.pous.flatMap((p) => p.locals.filter((l) => String(l.type).toLowerCase() === d.name.toLowerCase()).map((l) => link(localPage(p.name, l), `${p.name}.${l.name}`))),
    ];
    lines.push("## Used by", "", users.length ? users.map((u) => `- ${u.replace("\\|", "|")}`).join("\n") : "_No variables of this type._", "");
    pages.set(`DataTypes/${safeName(d.name)}`, { frontmatter: { type: "data_type", class: d.class, users: users.length, tags: ["ccw/data-type"] }, body: lines.join("\n") });
  }

  // ---------- maps of content ----------
  const io = model.globals.filter((v) => v.kind === "io");
  const tags = model.globals.filter((v) => v.kind !== "io" && v.kind !== "system");
  // CCW auto-creates GENERIC_DEVICE_* tags for configured devices (e.g. PanelView800_I/O/C) - not user logic.
  const notLogic = tags.filter((v) => !(usage.get(v.name)?.length) && !/^GENERIC_DEVICE/i.test(String(v.type)));
  const unused = notLogic.filter((v) => !hmiByVar.has(v.name));
  const hmiOnly = notLogic.filter((v) => hmiByVar.has(v.name));
  const multiWriters = model.globals.filter((v) => new Set((usage.get(v.name) ?? []).filter((u) => u.write).map((u) => u.pou)).size > 1);
  const broken = (model.hmiTags ?? []).filter((t) => t.address && !globals.has(t.address.split(/[.[]/)[0].toLowerCase()) && !aliasToGlobal.has(t.address.split(/[.[]/)[0].toLowerCase()));

  pages.set("Programs", {
    frontmatter: { type: "moc", tags: ["ccw/moc"] },
    body: ["# Programs and function blocks", "", "| POU | Kind | Language | Order | Rungs |", "|---|---|---|---|---|",
      ...model.pous.map((p) => `| ${link(pouPage(p.name))} | ${p.type} | ${p.language} | ${p.order ?? ""} | ${p.parsed?.rungs?.length ?? ""} |`), ""].join("\n"),
  });
  pages.set("IO Map", {
    frontmatter: { type: "moc", tags: ["ccw/moc"] },
    body: ["# I/O map", "", "| Address | Point | Alias | Dir | Comment | Used |", "|---|---|---|---|---|---|",
      ...io.sort((a, b) => String(a.wiring).localeCompare(String(b.wiring), undefined, { numeric: true }))
        .map((v) => `| ${mdCell(v.wiring)} | ${link(globalPage(v), v.name)} | ${mdCell(v.alias ?? "")} | ${v.direction ?? ""} | ${mdCell(v.comment ?? "")} | ${(usage.get(v.name)?.length ?? 0) || ""} |`), ""].join("\n"),
  });
  pages.set("Tags", {
    frontmatter: { type: "moc", tags: ["ccw/moc"] },
    body: ["# Global variables", "", "| Variable | Type | Writers | Readers | Comment |", "|---|---|---|---|---|",
      ...tags.sort((a, b) => a.name.localeCompare(b.name)).map((v) => {
        const u = usage.get(v.name) ?? [];
        return `| ${link(globalPage(v))} | ${mdCell(v.type)} | ${u.filter((x) => x.write).length} | ${u.filter((x) => !x.write).length} | ${mdCell(v.comment ?? "")} |`;
      }), ""].join("\n"),
  });
  if (dataTypes.length) {
    pages.set("Data Types", {
      frontmatter: { type: "moc", tags: ["ccw/moc"] },
      body: ["# User data types", "", "| Type | Class | Comment |", "|---|---|---|",
        ...dataTypes.map((d) => `| ${link(`DataTypes/${safeName(d.name)}`)} | ${mdCell(d.class ?? "")} | ${mdCell(d.comment ?? "")} |`), ""].join("\n"),
    });
  }
  if (model.hmiTags) {
    pages.set("HMI Tags", {
      frontmatter: { type: "moc", tags: ["ccw/moc"] },
      body: ["# HMI tags", "", "| HMI tag | PLC address | OK |", "|---|---|---|",
        ...model.hmiTags.map((t) => `| ${link(`HMI/${safeName(t.name)}`)} | ${mdCell(t.address ?? "(memory)")} | ${t.address ? (broken.includes(t) ? "⚠️ missing" : "✓") : ""} |`), ""].join("\n"),
    });
  }
  const c = model.controller ?? {};
  pages.set("Index", {
    frontmatter: { type: "index", solution: model.solution.name, generated: new Date().toISOString(), tags: ["ccw/moc"] },
    body: [
      `# ${model.solution.name}`, "",
      `Controller: **${c.catalog ?? "Micro800"}**${c.firmware ? ` · firmware ${c.firmware}` : ""}${c.ip ? ` · ${c.ip}` : ""}`, "",
      `- [[Programs]] - ${model.pous.length} POUs`,
      `- [[Tags]] - ${tags.length} global variables`,
      `- [[IO Map]] - ${io.length} I/O points (${io.filter((v) => usage.get(v.name)?.length).length} used)`,
      ...(dataTypes.length ? [`- [[Data Types]] - ${dataTypes.length} user data types`] : []),
      ...(model.hmiTags ? [`- [[HMI Tags]] - ${model.hmiTags.length} PanelView tags`] : []),
      ...(model.logEntries?.length ? [`- [[Log]] - ${model.logEntries.length} logbook entries (${model.logEntries.filter((e) => e.status === "open").length} open)`] : []),
      ...(model.sources?.length ? [`- Knowledge base: ${model.sources.map((s) => plainLink(s.page)).join(" · ")}`] : []), "",
      "## Findings", "",
      `- **Unused global variables - no logic${model.hmiTags ? " and no HMI" : ""} (${unused.length}):** ${unused.map((v) => plainLink(globalPage(v))).join(" · ") || "none"}`,
      ...(model.hmiTags ? [`- **On the HMI but not used by any logic (${hmiOnly.length}):** ${hmiOnly.map((v) => plainLink(globalPage(v))).join(" · ") || "none"}`] : []),
      `- **Written by more than one POU (${multiWriters.length}):** ${multiWriters.map((v) => plainLink(globalPage(v), v.name)).join(" · ") || "none"}`,
      ...(model.hmiTags ? [`- **HMI tags pointing at missing PLC variables (${broken.length}):** ${broken.map((t) => plainLink(`HMI/${safeName(t.name)}`)).join(" · ") || "none"}`] : []),
      "", `_Generated by ccw-mcp from \`${model.solution.path}\`. Regenerate with \`ccw_export_vault\`; your notes below the marker on each page are kept._`, "",
    ].join("\n"),
  });

  // ---------- logbook back-links ----------
  if (model.logEntries?.length) {
    const idx = linkIndex(pages);
    const byPage = new Map();
    for (const e of model.logEntries) {
      for (const r of e.related) {
        const note = idx.get(String(r).toLowerCase());
        if (!note) continue;
        const rel = [...pages.keys()].find((k) => k.split("/").pop() === note);
        if (!byPage.has(rel)) byPage.set(rel, []);
        byPage.get(rel).push(e);
      }
    }
    for (const [rel, entries] of byPage) {
      const lines = entries.sort((a, b) => String(b.date).localeCompare(String(a.date)))
        .map((e) => `- ${String(e.date).replace("T", " ")} · ${e.kind}${e.status ? ` (${e.status})` : ""} · [[${e.page.split("/").pop()}|${e.title}]]`);
      pages.get(rel).body += `\n## Logbook\n\n${lines.join("\n")}\n`;
      pages.get(rel).frontmatter.log_entries = entries.length;
    }
  }
  return pages;
}

/** lowercase identifier (note name, alias, "Pou.local") -> note name, for linking from KB and log pages. */
export function linkIndex(pages) {
  const idx = new Map();
  for (const [rel, p] of pages) {
    if (!/^(POUs|Tags|IO|Locals|HMI|DataTypes)\//.test(rel)) continue;
    const note = rel.split("/").pop();
    idx.set(note.toLowerCase(), note);
    for (const a of p.frontmatter.aliases ?? []) idx.set(String(a).toLowerCase(), note);
  }
  return idx;
}

/** Obsidian graph colours per folder - written only if the vault has no .obsidian/graph.json yet. */
const GRAPH = {
  colorGroups: [
    { query: "path:POUs", color: { a: 1, rgb: 0x4f7cff } },
    { query: "path:IO", color: { a: 1, rgb: 0x2fb36e } },
    { query: "path:Tags", color: { a: 1, rgb: 0xf0a020 } },
    { query: "path:Locals", color: { a: 1, rgb: 0x999999 } },
    { query: "path:HMI", color: { a: 1, rgb: 0xd94fd9 } },
    { query: "path:DataTypes", color: { a: 1, rgb: 0x8a6fd1 } },
    { query: "path:Sources", color: { a: 1, rgb: 0x20b2c8 } },
    { query: "path:Log", color: { a: 1, rgb: 0xe0483c } },
  ],
};

/**
 * Writes one generated page, keeping everything after GEN_END (the user's notes).
 * Returns "created" | "updated" | "unchanged" | "skipped" (existing page without markers = user-owned).
 */
export function writePage(dir, rel, fm, body) {
  const file = path.join(dir, `${rel}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let notes = DEFAULT_NOTES;
  let existing = null;
  if (fs.existsSync(file)) {
    existing = fs.readFileSync(file, "utf8");
    const i = existing.indexOf(GEN_END);
    if (i < 0) return "skipped";
    notes = existing.slice(i + GEN_END.length);
  }
  const content = `${frontmatter(fm)}${GEN_START}\n\n${body.trimEnd()}\n\n${GEN_END}${notes}`;
  // Ignore timestamps when deciding whether anything changed.
  const norm = (s) => s.replace(/^(generated|ingested): .*$/gm, "");
  if (existing !== null && norm(existing) === norm(content)) return "unchanged";
  fs.writeFileSync(file, content, "utf8");
  return existing === null ? "created" : "updated";
}

/** Folders (and root pages) owned by ccw_export_vault; Sources/ and Log/ belong to the KB and logbook. */
const EXPORT_DIRS = ["POUs", "Tags", "IO", "Locals", "HMI", "DataTypes"];

/** Writes pages into `dir`, preserving the notes section of existing generated pages. */
export function writeVault(dir, pages) {
  const stats = { created: 0, updated: 0, unchanged: 0, skippedUserFiles: [], stale: [] };
  fs.mkdirSync(dir, { recursive: true });
  const written = new Set();
  for (const [rel, page] of pages) {
    written.add(path.resolve(path.join(dir, `${rel}.md`)).toLowerCase());
    const r = writePage(dir, rel, page.frontmatter, page.body);
    if (r === "skipped") stats.skippedUserFiles.push(rel); else stats[r]++;
  }
  // Generated pages that no longer correspond to anything (e.g. a deleted variable) - reported, never deleted.
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.name.startsWith(".") ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  for (const sub of EXPORT_DIRS.map((s) => path.join(dir, s)).filter((s) => fs.existsSync(s))) {
    for (const f of walk(sub).filter((f) => f.endsWith(".md"))) {
      if (!written.has(path.resolve(f).toLowerCase()) && fs.readFileSync(f, "utf8").includes(GEN_END)) stats.stale.push(path.relative(dir, f));
    }
  }
  const graph = path.join(dir, ".obsidian", "graph.json");
  if (!fs.existsSync(graph)) { fs.mkdirSync(path.dirname(graph), { recursive: true }); fs.writeFileSync(graph, JSON.stringify(GRAPH, null, 2)); }
  return stats;
}
