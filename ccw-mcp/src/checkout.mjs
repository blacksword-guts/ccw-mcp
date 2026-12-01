// Electrical I/O checkout sheet: one row per physical I/O point with its terminal, the PLC tag(s) it is
// mapped to, the PanelView objects that show those tags and a test step, so a technician can ring out
// the I/O on the floor and sign each point off. Pure functions (no CCW, no file system) - index.mjs
// gathers the inputs and writes the files.

const IDENT = /[A-Za-z_][A-Za-z0-9_]*/g;
const ST_WORDS = new Set(["TRUE", "FALSE", "NOT", "AND", "OR", "XOR", "MOD", "IF", "THEN", "ELSE", "ELSIF", "END_IF"]);
const WRITE_OPS = new Set(["OTE", "OTS", "OTR", "OTN", "OTP"]);

const isAnalog = (p) => String(p.type ?? "").toUpperCase() !== "BOOL";
const two = (n) => String(n).padStart(2, "0");

/**
 * Default terminal label from the I/O point. Embedded I/O uses the base's terminal block labels (I-00, O-00);
 * plug-in (slot 1xx) and expansion (slot 2xx) modules get "P<n> CH<c>" / "X<n> CH<c>" - module terminal
 * numbering differs per catalog number, so pass `terminals` overrides for the real wiring diagram labels.
 */
export function defaultTerminal(p) {
  const ch = p.ioChannel ?? Number(String(p.wiring ?? p.address ?? "").split(".").pop());
  const slot = p.ioSlot ?? 0;
  const m = /^_IO_(EM|P(\d+)|X(\d+))_/i.exec(p.name ?? "");
  if (slot >= 200 || m?.[3]) return `X${m?.[3] ?? slot - 200} CH${ch}`;
  if (slot >= 100 || m?.[2]) return `P${m?.[2] ?? slot - 100} CH${ch}`;
  const io = p.direction === "output" ? "O" : "I";
  return isAnalog(p) ? `${p.direction === "output" ? "AO" : "AI"}-${two(ch)}` : `${io}-${two(ch)}`;
}

/** Module label for grouping: "Embedded (digitIn_Base)", "Plug-in 2 (digitOut_UP)", "Expansion 1 (...)". */
export function moduleOf(p) {
  const slot = p.ioSlot ?? 0;
  const dev = p.ioDevice ? ` (${p.ioDevice})` : "";
  if (slot >= 200) return `Expansion ${slot - 200}${dev}`;
  if (slot >= 100) return `Plug-in ${slot - 100}${dev}`;
  return `Embedded${dev}`;
}

function stripComments(line) {
  let comment = null;
  const code = line.replace(/\(\*([\s\S]*?)\*\)/g, (_, c) => { comment = comment ?? c.trim(); return " "; }).replace(/\/\/(.*)$/, (_, c) => { comment = comment ?? c.trim(); return ""; });
  return { code, comment };
}

/**
 * How each I/O point reaches the program: the I/O alias, ST copy lines (`DI_X := _IO_EM_DI_00;`,
 * `_IO_EM_DO_00 := DO_Y;`, scaling expressions) and simple LD copy rungs (`XIC(_IO_..) OTE(DI_X)`).
 * Analog inputs also follow one more ST hop (`AI_Level_Pct := f(AI_Level_mA)`) into `derived`, because the
 * engineering-unit tag is usually the one the HMI shows. Config/scaling tags (CFG_*) go to `scaling`.
 * Returns Map(lowercase io name -> { tags, derived, scaling, via, comment, spare, direct: [pou names] }).
 */
export function mapIoToTags({ ioPoints, globals = [], pous = [] }) {
  const known = new Map(globals.map((g) => [g.name.toLowerCase(), g.name]));
  const ioNames = new Map(ioPoints.map((p) => [p.name.toLowerCase(), p]));
  const res = new Map(ioPoints.map((p) => [p.name.toLowerCase(), { tags: [], derived: [], scaling: [], via: [], comment: null, spare: false, direct: [] }]));
  const addTag = (io, tag, via) => {
    const r = res.get(io);
    if (!r || !tag) return;
    const list = /^CFG_/i.test(tag) ? r.scaling : r.tags;
    if (!list.some((t) => t.toLowerCase() === tag.toLowerCase())) list.push(tag);
    if (!r.via.includes(via)) r.via.push(via);
  };
  for (const p of ioPoints) if (p.alias) addTag(p.name.toLowerCase(), p.alias, "alias");
  const assigns = []; // every ST assignment, for the analog "derived" hop

  for (const pou of pous) {
    const parsed = pou.parsed;
    if (!parsed) continue;
    if (parsed.format === "LD") {
      for (const r of parsed.rungs ?? []) {
        const els = (r.elements ?? []).filter((e) => !["BST", "NXB", "BND"].includes(e.op));
        const ios = els.filter((e) => e.operand && ioNames.has(e.operand.toLowerCase()));
        if (!ios.length) continue;
        const contacts = els.filter((e) => e.op === "XIC" || e.op === "XIO");
        const coils = els.filter((e) => WRITE_OPS.has(e.op));
        // a plain copy rung: one contact -> one coil, one side is the I/O point
        if (els.length === 2 && contacts.length === 1 && coils.length === 1) {
          const [c, o] = [contacts[0], coils[0]];
          if (ioNames.has(c.operand?.toLowerCase()) && o.operand && !ioNames.has(o.operand.toLowerCase())) { addTag(c.operand.toLowerCase(), o.operand, `${pou.name} rung ${r.number}`); continue; }
          if (ioNames.has(o.operand?.toLowerCase()) && c.operand && !ioNames.has(c.operand.toLowerCase())) { addTag(o.operand.toLowerCase(), c.operand, `${pou.name} rung ${r.number}`); continue; }
        }
        for (const e of ios) { const d = res.get(e.operand.toLowerCase()).direct; if (!d.includes(pou.name)) d.push(pou.name); }
      }
      continue;
    }
    String(parsed.body ?? "").split(/\r?\n/).forEach((raw, i) => {
      const { code, comment } = stripComments(raw);
      const a0 = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:=\s*(.+?);?\s*$/.exec(code);
      if (a0) assigns.push({ lhs: a0[1], rhs: new Set((a0[2].match(IDENT) ?? []).map((w) => w.toLowerCase())) });
      const ids = (code.match(IDENT) ?? []).filter((w) => !ST_WORDS.has(w.toUpperCase()));
      const ioHere = ids.filter((w) => ioNames.has(w.toLowerCase()));
      if (!ioHere.length) return;
      const where = `${pou.name} line ${i + 1}`;
      const asg = /^\s*([A-Za-z_][A-Za-z0-9_.[\]]*)\s*:=\s*(.+?);?\s*$/.exec(code);
      if (!asg) { for (const w of ioHere) { const d = res.get(w.toLowerCase()).direct; if (!d.includes(pou.name)) d.push(pou.name); } return; }
      const lhs = asg[1];
      const lhsBase = lhs.split(/[.[]/)[0].toLowerCase();
      const rhsIds = (asg[2].match(IDENT) ?? []).filter((w) => !ST_WORDS.has(w.toUpperCase()));
      if (ioNames.has(lhsBase)) {
        // output point written from tag(s); config/scaling tags (CFG_) go last
        const r = res.get(lhsBase);
        if (comment && !r.comment) r.comment = comment;
        const tags = rhsIds.filter((w) => known.has(w.toLowerCase()) && !ioNames.has(w.toLowerCase())).map((w) => known.get(w.toLowerCase()));
        if (!tags.length && /^\s*(FALSE|TRUE|0|0\.0)\s*;?\s*$/i.test(asg[2])) r.spare = true;
        for (const t of tags) addTag(lhsBase, t, where);
      } else {
        for (const w of rhsIds.filter((x) => ioNames.has(x.toLowerCase()))) {
          const r = res.get(w.toLowerCase());
          if (comment && !r.comment) r.comment = comment;
          addTag(w.toLowerCase(), known.get(lhsBase) ?? lhs, where);
        }
      }
    });
  }
  for (const p of ioPoints) {
    const r = res.get(p.name.toLowerCase());
    if (/\bspare\b/i.test(r.comment ?? "") && !r.tags.length) r.spare = true;
    if (p.direction === "output" || !isAnalog(p) || !r.tags.length) continue;
    const from = r.tags.map((t) => t.toLowerCase());
    for (const a of assigns) {
      const lhs = known.get(a.lhs.toLowerCase());
      if (!lhs || from.includes(lhs.toLowerCase()) || r.derived.includes(lhs) || r.derived.length >= 3) continue;
      if (from.some((t) => a.rhs.has(t))) r.derived.push(lhs);
    }
  }
  return res;
}

/** HMI objects that show or write any of `names` (PLC tags): via HMI tags whose Address points at them. */
export function hmiIndicators(hmi, names) {
  if (!hmi) return [];
  const want = new Set(names.map((n) => n.toLowerCase()));
  const hmiTags = new Set(hmi.tags.filter((t) => t.address && want.has(t.address.toLowerCase().split(/[.[]/)[0])).map((t) => t.name.toLowerCase()));
  const out = [];
  for (const s of hmi.screens ?? []) for (const o of s.objects ?? []) {
    const props = Object.entries(o.tags ?? {}).filter(([, t]) => hmiTags.has(String(t).toLowerCase()));
    if (!props.length) continue;
    const type = String(o.type ?? "object").split(/[ |(]/)[0] || "object";
    const write = props.some(([k]) => /write/i.test(k));
    out.push({ screen: s.name, screenNumber: s.number ?? null, object: o.name, type, tag: props[0][1], access: write ? "write" : "read" });
  }
  return out;
}

function testStep(p, terminal, tag, shown) {
  const t = tag ?? p.name;
  if (p.direction === "output") {
    return isAnalog(p)
      ? { action: `Machine safe. Command ${t} to 0 / 50 / 100 %`, expect: `Meter at ${terminal} reads 0 / 50 / 100 % of the signal range; field device follows` }
      : { action: `Machine safe (LOTO driven equipment as required). Energize ${t} from the HMI or force ${p.name} online in CCW`, expect: `Output LED ${terminal} ON; field device energizes; off when released` };
  }
  return isAnalog(p)
    ? { action: `Inject 4 / 12 / 20 mA (or 0 / 5 / 10 V) at ${terminal}, or stroke the transmitter`, expect: `${shown} reads 0 / 50 / 100 % of range; no channel fault` }
    : { action: `Operate the field device (or jumper ${terminal})`, expect: `Input LED ${terminal} ON; ${t} changes state in CCW / HMI; returns when released` };
}

/** Module status words (_IO_X1_ST_00 ...) are not wired to terminals. */
export const isStatusPoint = (p) => /^_IO_\w+_ST_\d+$/i.test(p.name ?? "");

/**
 * Build the sheet. ioPoints = db I/O variables ({name, alias, type, direction, wiring, ioDevice, ioSlot, ioChannel, comment});
 * globals = global variables (for tag comments); pous = [{name, parsed}] (ladder.mjs parseStf output);
 * hmi = summarizeHmi() result or null; terminals = overrides keyed by I/O name, alias or address
 * -> "X1:12" or { terminal, wire, device }.
 */
export function buildCheckout({ solution = {}, controller = {}, ioPoints = [], globals = [], pous = [], hmi = null, terminals = {}, includeSpares = false, generated = new Date().toISOString() }) {
  const map = mapIoToTags({ ioPoints, globals, pous });
  const gByName = new Map(globals.map((g) => [g.name.toLowerCase(), g]));
  const ovr = new Map(Object.entries(terminals ?? {}).map(([k, v]) => [k.toLowerCase(), typeof v === "string" ? { terminal: v } : v ?? {}]));
  const used = new Set();
  const sorted = [...ioPoints].sort((a, b) => (a.ioSlot ?? 0) - (b.ioSlot ?? 0) || (a.direction === "output") - (b.direction === "output") || isAnalog(a) - isAnalog(b) || (a.ioChannel ?? 0) - (b.ioChannel ?? 0));
  const rows = [];
  let spares = 0, status = 0;
  for (const p of sorted) {
    if (isStatusPoint(p)) { status++; continue; }
    const m = map.get(p.name.toLowerCase());
    const o = [p.name, p.alias, p.wiring].filter(Boolean).map((k) => ovr.get(k.toLowerCase())).find(Boolean);
    [p.name, p.alias, p.wiring].filter(Boolean).forEach((k) => { if (ovr.has(k.toLowerCase())) used.add(k.toLowerCase()); });
    const spare = !o && !m.tags.length && !m.direct.length && !p.comment;
    if (spare || m.spare) spares++;
    if ((spare || m.spare) && !includeSpares) continue;
    const tag = m.tags[0] ?? null;
    const tagComment = [...m.tags, ...m.derived].map((t) => gByName.get(t.toLowerCase())?.comment).find(Boolean);
    const description = o?.device || p.comment || m.comment || tagComment || null;
    const hmiObjs = hmiIndicators(hmi, [p.name, ...(p.alias ? [p.alias] : []), ...m.tags, ...m.derived]);
    const terminal = o?.terminal || defaultTerminal(p);
    const step = testStep(p, terminal, tag, [tag ?? p.name, ...m.derived].join(" / "));
    rows.push({
      module: moduleOf(p), terminal, terminalSource: o?.terminal ? "override" : "default",
      wire: o?.wire ?? "", address: p.wiring, point: p.name, direction: p.direction, signal: isAnalog(p) ? "analog" : "digital", type: p.type,
      tag, tags: m.tags, derived: m.derived, scaling: m.scaling, mappedVia: m.via.join("; "), usedDirectlyIn: m.direct, description,
      hmi: hmiObjs, spare: spare || m.spare, action: step.action, expect: step.expect,
    });
  }
  const unknownOverrides = [...ovr.keys()].filter((k) => !used.has(k));
  const warnings = [];
  if (unknownOverrides.length) warnings.push(`terminal overrides matched no I/O point: ${unknownOverrides.join(", ")}`);
  const unmapped = rows.filter((r) => !r.tag && !r.spare && !r.usedDirectlyIn.length).map((r) => r.point);
  if (unmapped.length) warnings.push(`I/O points with a comment/override but no PLC tag found: ${unmapped.join(", ")}`);
  if (rows.some((r) => r.terminalSource === "default" && !r.module.startsWith("Embedded"))) {
    warnings.push("plug-in/expansion terminals are shown as module + channel (P2 CH0, X1 CH0); pass terminals overrides with the wiring diagram labels");
  }
  return {
    title: `${solution.name ?? "Project"} - Electrical I/O Checkout`,
    solution, controller, generated, hmiIncluded: !!hmi,
    summary: {
      points: ioPoints.length, rows: rows.length, spares, statusWords: status, inputs: rows.filter((r) => r.direction !== "output").length, outputs: rows.filter((r) => r.direction === "output").length,
      mapped: rows.filter((r) => r.tag).length, onHmi: rows.filter((r) => r.hmi.length).length,
    },
    rows, warnings,
  };
}

const hmiText = (r) => r.hmi.map((h) => `${h.screen}: ${h.object ?? "?"} (${h.type}${h.access === "write" ? ", write" : ""})`).join("; ");

export const CSV_COLUMNS = ["Module", "Terminal", "Wire", "Address", "I/O Point", "Dir", "Signal", "PLC Tag", "Description", "HMI Indicator", "Test Action", "Expected Result", "Result (P/F)", "Initials", "Date", "Notes"];

function csvCell(v) {
  const s = String(v ?? "");
  // leading = + - @ would make a spreadsheet evaluate the cell as a formula
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** CSV with a UTF-8 BOM so Excel opens it with the right encoding; blank sign-off columns to fill in. */
export function toCsv(sheet) {
  const lines = [CSV_COLUMNS.map(csvCell).join(",")];
  for (const r of sheet.rows) {
    lines.push([r.module, r.terminal, r.wire, r.address, r.point, r.direction === "output" ? "OUT" : "IN", r.signal, [r.tags.join(" / "), r.derived.length ? `-> ${r.derived.join(" / ")}` : ""].filter(Boolean).join(" ") || (r.spare ? "(spare)" : ""), r.description, hmiText(r), r.action, r.expect, "", "", "", ""].map(csvCell).join(","));
  }
  return "﻿" + lines.join("\r\n") + "\r\n";
}

const mdCell = (v) => String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

/** Printable Markdown: header + sign-off block, one table per module, checkbox column. */
export function toMarkdown(sheet) {
  const s = sheet.summary;
  const out = [
    `# ${sheet.title}`, "",
    `| | |`, `|---|---|`,
    `| Solution | ${mdCell(sheet.solution.name)} |`,
    `| Controller | ${mdCell(sheet.controller.catalog ?? "")}${sheet.controller.ip ? ` @ ${mdCell(sheet.controller.ip)}` : ""} |`,
    `| Generated | ${sheet.generated.slice(0, 16).replace("T", " ")} |`,
    `| Points | ${s.rows} to check (${s.inputs} in, ${s.outputs} out), ${s.spares} spare${s.spares === 1 ? "" : "s"}${sheet.hmiIncluded ? `, ${s.onHmi} shown on the HMI` : ", HMI not included"} |`,
    `| Technician | ________________________  Date: ____________ |`, "",
    "> **Safety:** verify each output with the driven equipment isolated or safe to move. Lock out / tag out per site procedure. Forcing I/O requires the controller online in CCW.", "",
  ];
  if (sheet.warnings.length) out.push(...sheet.warnings.map((w) => `> [!warning] ${mdCell(w)}`), "");
  const groups = new Map();
  for (const r of sheet.rows) { if (!groups.has(r.module)) groups.set(r.module, []); groups.get(r.module).push(r); }
  for (const [mod, rows] of groups) {
    out.push(`## ${mod}`, "", "| ✓ | Terminal | Wire | Address | I/O Point | PLC Tag | Description | HMI | Test | Expected | Result | Init. |", "|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const r of rows) {
      out.push(`| ☐ | **${mdCell(r.terminal)}** | ${mdCell(r.wire)} | \`${mdCell(r.address)}\` | ${mdCell(r.point)} | ${r.tags.length ? [r.tags, r.derived].filter((l) => l.length).map((l) => l.map((t) => `\`${mdCell(t)}\``).join(" / ")).join(" → ") : r.spare ? "_spare_" : "_(none)_"} | ${mdCell(r.description)} | ${mdCell(hmiText(r))} | ${mdCell(r.action)} | ${mdCell(r.expect)} | | |`);
    }
    out.push("");
  }
  out.push("## Sign-off", "", "| Role | Name | Signature | Date |", "|---|---|---|---|", "| Electrician | | | |", "| Controls engineer | | | |", "| Customer / owner | | | |", "");
  return out.join("\n");
}

/** Minimal CSV parser (quoted fields, "" escapes, , or ; separator). */
export function parseCsv(text) {
  const src = String(text ?? "").replace(/^﻿/, "");
  const sep = (src.split(/\r?\n/)[0].match(/;/g) ?? []).length > (src.split(/\r?\n/)[0].match(/,/g) ?? []).length ? ";" : ",";
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (q) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && src[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim()));
}

/**
 * Terminal overrides from a wiring-list CSV. Header row needed; recognised columns (case-insensitive):
 * point | address | name | io | tag (the key), terminal, wire, device | description.
 */
export function parseTerminalsCsv(text) {
  const [head, ...rows] = parseCsv(text);
  if (!head) return {};
  const h = head.map((x) => x.trim().toLowerCase());
  const col = (...names) => h.findIndex((x) => names.includes(x));
  const key = col("point", "address", "name", "io", "i/o point", "tag");
  const term = col("terminal", "terminal number", "term");
  if (key < 0 || term < 0) throw new Error(`terminals CSV needs a header with a point/address/name column and a terminal column (got: ${head.join(", ")})`);
  const wire = col("wire", "wire number", "wire no");
  const dev = col("device", "description");
  const out = {};
  for (const r of rows) {
    const k = r[key]?.trim();
    if (!k) continue;
    out[k] = { terminal: r[term]?.trim() || undefined, wire: wire >= 0 ? r[wire]?.trim() || undefined : undefined, device: dev >= 0 ? r[dev]?.trim() || undefined : undefined };
  }
  return out;
}
