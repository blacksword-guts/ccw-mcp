#!/usr/bin/env node
// ccw-mcp: MCP server for Rockwell Connected Components Workbench (CCW) / Micro800.
import { DOTENV } from "./env.mjs"; // must stay the first import: loads ccw-mcp/.env before other modules read process.env
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { resolveSolution, parseSolution, controllerProject, resourceDir, findPouFile, readText, xmlTag } from "./solution.mjs";
import { openDb } from "./projectdb.mjs";
import { parseStf, rungToText, references } from "./ladder.mjs";
import { runBridge, runHmiWrite, hmiDump, prewarmBridge, bridgeStatus, backupSolution, listBackups, ccwProcesses, ccwBuild, DATA_DIR } from "./bridge.mjs";
import { lintProject, lintPouWrite, lintCreateVariables, lintCreateDataType, libraryFromDb, parseBuildOutput, formatIssue } from "./lint.mjs";
import { loadBundle } from "../sim/project.mjs";
import { withSession, discover } from "./cip.mjs";
import { buildVault, writeVault, linkIndex } from "./vault.mjs";
import { ingestFile, search, listSources, KB_EXTENSIONS } from "./kb.mjs";
import { addEntry, listEntries, updateEntry, refreshIndex } from "./logbook.mjs";
import { listSummaries, setSummaries } from "./summaries.mjs";
import { buildSite } from "./docsite.mjs";
import { deployRailway, loadDocsConfig, saveDocsConfig, newDocsPassword } from "./deploy.mjs";
import { summarizeHmi, unknownScreenTags, toApplySpec, checkWriteSpec } from "./hmi.mjs";
import { buildCheckout, toCsv, toMarkdown, parseTerminalsCsv, hmiIndicators } from "./checkout.mjs";
import { loadSnapshot, diffSnapshots, diffToMarkdown, resolveSide, namesInChanges } from "./diff.mjs";
import { buildChangeReport, changeReportToMarkdown } from "./changereport.mjs";
import { createSession } from "../sim/session.mjs";
import { pickPlant } from "../sim/plants/index.mjs";
import { scenariosFor } from "../sim/scenarios.mjs";
import { readWritePolicy, describePolicy, checkWrite, ruleText, normSerial } from "./config.mjs";
import { appendWriteLog, readWriteLog, summarizeWrites, valueHolds, newWriteId } from "./plclog.mjs";

const CCW_DIR = process.env.CCW_INSTALL_DIR || "C:\\Program Files (x86)\\Rockwell Automation\\CCW";

const server = new McpServer({ name: "ccw-mcp", version: "1.0.0" });

// Live PLC write policy: read once at start from the REAL environment (the MCP client's config), never from .env.
const PLC_WRITE = readWritePolicy(process.env);
const PLC_WRITE_LOG = path.join(DATA_DIR, "plc-writes.jsonl");
if (DOTENV?.loaded.length) console.error(`ccw-mcp: loaded ${DOTENV.loaded.join(", ")} from ${DOTENV.file}`);
if (DOTENV?.ignored.length) console.error(`ccw-mcp: WARNING ignored ${DOTENV.ignored.join(", ")} in ${DOTENV.file} - live-write settings are only read from the MCP client's config, never from .env`);
console.error(`ccw-mcp: ${describePolicy(PLC_WRITE)}`);

// ---------- shared helpers ----------
function ctx(solution) {
  const slnPath = resolveSolution(solution);
  const sol = parseSolution(slnPath);
  const ctrl = controllerProject(sol);
  const db = openDb(ctrl.dbPath);
  const resDir = resourceDir(ctrl, db.configuration ?? "Micro850", db.resource?.name ?? "Micro850");
  return { sol, ctrl, db, resDir };
}

const ok = (data) => ({ content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: "text", text: `Error: ${e?.message ?? e}` }] });

function tool(name, description, shape, handler) {
  server.registerTool(name, { description, inputSchema: shape }, async (args) => {
    try { return ok(await handler(args ?? {})); } catch (e) { return fail(e); }
  });
}

const solutionArg = { solution: z.string().optional().describe("Path to the .ccwsln (or its folder). Defaults to env CCW_SOLUTION.") };
const plcArg = {
  ip: z.string().optional().describe("Controller IP. Defaults to the IP in the project's DevicePref.xml connection path."),
  solution: solutionArg.solution,
};

function readPou(c, pou) {
  const meta = c.db.pous.find((p) => p.name.toLowerCase() === pou.toLowerCase());
  if (!meta) throw new Error(`POU not found: ${pou}. Known: ${c.db.pous.map((p) => p.name).join(", ")}`);
  const file = findPouFile(c.resDir, meta.name, ".stf");
  if (!file) throw new Error(`Source file ${meta.name}.stf not found in ${c.resDir}`);
  return { meta, file, text: fs.readFileSync(file, "latin1") };
}

function defaultIp(c) {
  const f = path.join(c.ctrl.camDir, "DevicePref.xml");
  if (!fs.existsSync(f)) return null;
  const p = xmlTag(readText(f), "Micro800ConnectionPath") || "";
  return (p.match(/(\d{1,3}(?:\.\d{1,3}){3})\s*$/) || [])[1] || null;
}

function plcIp(args) {
  if (args.ip) return args.ip;
  const ip = defaultIp(ctx(args.solution));
  if (!ip) throw new Error("No IP given and none found in DevicePref.xml");
  return ip;
}

async function writeOp(args, reason, fn) {
  const c = ctx(args.solution);
  const backup = args.backup === false ? null : backupSolution(c.sol, reason);
  const result = await fn(c);
  // If the project has a vault, every edit made through the server is recorded in its logbook.
  let logged = null;
  const vault = path.join(c.sol.dir, `${c.sol.name}_Vault`);
  if (args.log !== false && fs.existsSync(vault)) {
    try {
      const { solution, backup: _b, body, log: _l, ...rest } = args;
      const details = [
        "Made through ccw-mcp (not yet built or downloaded - Build in CCW to verify).", "",
        "```json", JSON.stringify(rest, null, 2), "```",
        ...(body ? ["", "Source:", "", "```", body, "```"] : []),
        ...(backup ? ["", `Backup taken before the change: \`${backup}\``] : []),
      ].join("\n");
      logged = addEntry(vault, {
        title: reason.replace(/-/g, " "), kind: "change", summary: `Project edit: ${reason.replace(/-/g, " ")}.`, details,
        related: [args.name, args.pou].filter(Boolean), status: null, recordedBy: "ccw-mcp (automatic)",
      }, linkIndex(buildVault(projectModel(ctx(args.solution))))).page;
    } catch (e) { logged = `not logged: ${e.message}`; }
  }
  return { result, backup, logged, note: "Saved to disk. If the solution is open in CCW, reopen it to see the change; then Build in CCW." };
}

// ---------- pre-flight linter (src/lint.mjs) ----------
const preflightArgs = {
  preflight: z.boolean().optional().describe("Run the offline pre-flight linter first (default true). Errors stop the write before the bridge is called"),
  force: z.boolean().optional().describe("Write even when the pre-flight linter reports errors"),
};

/** Project + CCW library signatures, as the linter needs them (offline, < 1 s). */
function lintEnv(c) {
  return { bundle: loadBundle(c.sol.path), library: libraryFromDb(c.db), dataTypes: c.db.dataTypes };
}

/** Runs a pre-flight check; throws (nothing written) on errors unless force. Returns the report to attach, or null. */
function preflight(a, check) {
  if (a.preflight === false) return null;
  const r = check();
  if (r.errors && !a.force) {
    const lines = r.issues.filter((i) => i.level === "error").slice(0, 40).map((i) => "- " + formatIssue(i));
    const head = `Pre-flight found ${r.errors} error(s) that CCW's build would reject - nothing was written (fix them, or pass force:true to write anyway):`;
    throw new Error([head, ...lines].join("\n"));
  }
  return r.issues.length ? r : null;
}

const withPreflight = (pre, out) => (pre ? { ...out, preflight: pre } : out);

/** Default vault folder; refuses locations inside the CCW project itself. */
function vaultDirOf(c, dir) {
  const d = path.resolve(dir ?? path.join(c.sol.dir, `${c.sol.name}_Vault`));
  const projectDirs = c.sol.projects.map((p) => path.dirname(p.file).toLowerCase());
  if (d.toLowerCase() === c.sol.dir.toLowerCase() || projectDirs.some((p) => (d.toLowerCase() + path.sep).startsWith(p + path.sep))) {
    throw new Error(`Refusing to use a vault inside the CCW project itself (${d}); pick a separate folder.`);
  }
  return d;
}

/** Project data for buildVault (everything except HMI tags, logbook and sources). */
function projectModel(c) {
  const pous = c.db.pous.map((p) => {
    const f = findPouFile(c.resDir, p.name, ".stf");
    const locals = p.type === "program"
      ? c.db.variables.filter((v) => v.pou?.toLowerCase() === p.name.toLowerCase()).map((v) => ({ name: v.name, type: v.type, direction: v.direction === "internal" ? null : v.direction, initialValue: v.initialValue, comment: v.comment }))
      : (c.db.blockSignature(p.name)?.params ?? []).map((x) => ({ name: x.name, type: x.type, direction: String(x.direction).toLowerCase() === "local" ? null : String(x.direction).toLowerCase(), initialValue: x.initialValue, comment: x.comment }));
    return { ...p, locals, parsed: f ? parseStf(fs.readFileSync(f, "latin1")) : null };
  });
  return {
    solution: { name: c.sol.name, path: c.sol.path },
    controller: { catalog: c.db.configuration, ip: defaultIp(c), resource: c.db.resource?.name },
    pous,
    globals: c.db.variables.filter((v) => v.scope === "global" && v.kind !== "system"),
    // GENERIC_DEVICE_* types are created by CCW for configured devices, not by the user.
    dataTypes: c.db.dataTypes.filter((d) => d.user && !/^GENERIC_DEVICE/i.test(d.name)),
  };
}

function xmlEsc(s) { return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }

/** Builds CCW-native POU XML (same schema export-pou produces). */
function pouXml({ name, kind, language, variables = [], body, comment }) {
  const kw = { program: "PROGRAM", function_block: "FUNCTION_BLOCK", function: "FUNCTION" }[kind];
  const kindEl = { program: "<Program />", function_block: '<FunctionBlock IdentifierNb="0" Keyword="" InitInstance="false" SymbMonExtraBytes="128" />', function: "<Function />" }[kind];
  const varXml = variables.map((v) => {
    const dir = v.direction ?? "Var";
    const map = { Var: ["Var", "ReadWrite", "Local"], VarInput: ["VarInput", "Read", "Input"], VarOutput: ["VarOutput", "Write", "Output"] }[dir];
    if (!map) throw new Error(`variable ${v.name}: direction must be Var, VarInput or VarOutput`);
    return `    <Variable Name="${xmlEsc(v.name)}" Comment="${xmlEsc(v.comment)}" Address="" Alias="" StringSize="${v.stringSize ?? 0}" DataType="${xmlEsc(v.type)}" InitialValue="${xmlEsc(v.initialValue)}" Modifier="${v.retain ? "Retain" : "NonRetain"}" Kind="${map[0]}" AccessRights="${map[1]}" Direction="${map[2]}" CommentFields="" Attributes="0" />`;
  }).join("\n");
  let src = String(body).replace(/\r?\n/g, "\r\n");
  if (!new RegExp(`^\\s*${kw}\\b`).test(src)) src = `${kw} ${name}\r\n${src}\r\nEND_${kw}`;
  if (src.includes("]]>")) throw new Error("body may not contain ']]>'");
  return `<?xml version="1.0" encoding="utf-8"?>
<Pou FileVersion="200.00.006" Name="${xmlEsc(name)}" Comment="${xmlEsc(comment)}" SingleTextLine="" Language="${language}" Localization="Prj" GenDebugInfo="false" UseResPassword="true" GenerateSymbMon="true" Is1499="false" CustomFbd="0" GroupName="(User defined)">
  ${kindEl}
  <LocalVars>
${varXml}
  </LocalVars>
  <PouBody><![CDATA[${src}]]></PouBody>
</Pou>
`;
}

function scratchFile(name) {
  const d = path.join(DATA_DIR, "work");
  fs.mkdirSync(d, { recursive: true });
  return path.join(d, name);
}

// ---------- help ----------
const HELP = `ccw-mcp tools (all accept optional "solution"; default env CCW_SOLUTION)
PROJECT (offline, fast - reads files directly)
  ccw_solution_info      solution/projects, controller catalog+firmware, PLC connection path, HMI file
  ccw_list_pous          programs / function blocks with language
  ccw_read_pou           ladder rungs as neutral text (format=rungs|json|raw|compiled)
  ccw_list_variables     globals/locals/IO/FB instances (filter by scope, pou, kind, regex)
  ccw_get_variable       one variable + every place it is used
  ccw_cross_reference    where a variable/alias is read or written across all POUs
  ccw_io_map             physical I/O points (%IX/%QX/%IW/%QW) with aliases and comments
  ccw_export_io_checkout I/O checkout sheet (CSV/Markdown): terminal -> address -> PLC tag -> HMI object + test step + sign-off
  ccw_list_data_types    user arrays/structures (and optionally library types)
  ccw_block_info         signature of a library or user function block (e.g. TON, SCALER)
  ccw_logical_values     last-uploaded variable values (LogicalValues.csv)
  ccw_datalog_config     datalog sets (DlgCfg.xml)
PROJECT EDITS (via CCW Automation Interface bridge; ~1-2 s each once warm, first call after start up to ~45 s; auto-backup first; CCW must not have the solution open)
  ccw_get_config / ccw_set_config      controller settings (tcpip, serial, startup, memoryCard, ...)
  ccw_create_variable / ccw_delete_variable
  ccw_create_variables                 many variables in one call (bulk)
  ccw_create_data_type                 structure or array type
  ccw_create_define                    #define-style constant
  ccw_export_pou                       POU -> CCW native XML
  ccw_write_pou                        create/replace a POU from ST or LD source text
  ccw_import_pou                       import a native POU XML file
  ccw_delete_pou
  ccw_hmi_info                         PanelView 800 app: comms, HMI tags -> PLC addresses, screens + objects + tag bindings
  ccw_hmi_write {tags,screens,dryRun}  create HMI tags + screens with objects (buttons, displays, bar graphs, images ...) - backup first, Build in CCW after
  ccw_backup / ccw_list_backups
  (variable / data type / POU writes run the offline pre-flight linter first: errors stop the write; force=true overrides, preflight=false skips)
COMPILE & VERIFY
  ccw_lint {pou,includeHmi}            offline pre-flight: CCW's name rules, exact ST typing vs CCW's library signatures, init values, UDT use, PanelView layout/names/tags - every error at once, < 1 s
  ccw_build {attach,keepOpen}          compile with CCW's real compiler (drives CCW minimized on a throwaway copy, ~25 s) -> structured errors with source lines
CHANGE REVIEW (offline; sides = "current", "latest[~N]", a backup name/prefix, a date, or a path)
  ccw_diff {from,to,pou}               what changed between two project states: rungs before/after, ST lines, locals, tags, I/O, types, scan order, settings, HMI changed?
  ccw_change_report {from,to,reason}   Management of Change (MOC) draft: description, reason (+logbook), impact, risk flags, evidence (lint, sim scenarios, build), test steps, approvals to sign
DOCUMENTATION
  ccw_export_vault                     project -> Obsidian vault of linked Markdown (POUs, tags, I/O, data types, HMI); keeps your notes on regenerate
  ccw_list_summaries                   vault pages missing (or with stale) 1-2 sentence AI summaries, with context to write them
  ccw_set_summaries                    save summaries into the vault (kept on regenerate, editable in Obsidian)
  ccw_generate_documentation           vault -> static docs website (overview, summaries, full detail, search); local by default, deploy:true -> Railway behind Basic auth, returns URL + login
KNOWLEDGE BASE (in the vault)
  ccw_kb_ingest          add PDF manuals / specs / sign-off sheets / notes (PDF text per page, original kept)
  ccw_kb_search          BM25 search across sources, logbook and project pages; returns [[Page#Section]] citations
  ccw_kb_list            documents in the knowledge base
LOGBOOK (in the vault)
  ccw_log_add            record a diagnosis / change / commissioning / maintenance / incident / note, linked to tags & POUs
  ccw_log_list           entries, filter by related item, kind, status, date
  ccw_log_update         change status (open -> resolved) and append a follow-up
  (every project edit made through this server is logged automatically when the vault exists; pass log=false to skip)
CCW APP
  ccw_ccw_status / ccw_open_in_ccw     is CCW running / is the solution locked; launch CCW on the solution
LIVE CONTROLLER (EtherNet/IP CIP, global variables only)
  ccw_plc_discover       broadcast ListIdentity on all NICs
  ccw_plc_identity       vendor/product/firmware/serial of one controller
  ccw_plc_list_tags      global variables visible over CIP
  ccw_plc_read           read one or more tags (optionally sample repeatedly)
  ccw_plc_write          write a tag - this changes a running machine. ${PLC_WRITE.mode === "off" ? "NOT AVAILABLE: live writes are off. The user enables them in their MCP client's config (env CCW_PLC_WRITE=1 + CCW_PLC_WRITE_TAGS allowlist), never in .env" : `enabled: ${describePolicy(PLC_WRITE)}`}
                         every attempt (also refused ones) is logged to ${PLC_WRITE_LOG} and, when the vault exists, the logbook
NOT POSSIBLE HEADLESSLY: download/upload, go online, forcing, building the PanelView project. Do those in CCW (ccw_open_in_ccw). (ccw_build compiles the controller by driving the CCW GUI.)`;

tool("ccw_help", "List every ccw-mcp tool, what it does, and the limitations of this server.", {}, () => HELP);

// ---------- read-only project tools ----------
tool("ccw_solution_info", "Overview of a CCW solution: projects, controller catalog/firmware, POU count, PLC connection path and IP, HMI application file, build state.", solutionArg, (a) => {
  const c = ctx(a.solution);
  const dp = path.join(c.ctrl.camDir, "DevicePref.xml");
  return {
    solution: { name: c.sol.name, path: c.sol.path, ccwVersion: c.sol.ccwVersion },
    projects: c.sol.projects.map(({ name, kind, file, hmi, camProjectVersion }) => ({ name, kind, file, camProjectVersion, hmi })),
    controller: {
      project: c.db.project, configuration: c.db.configuration, resource: c.db.resource,
      connectionPath: fs.existsSync(dp) ? xmlTag(readText(dp), "Micro800ConnectionPath") : null,
      ip: defaultIp(c),
      pous: c.db.pous.length, variables: c.db.variables.length,
      sourceDir: c.resDir,
    },
  };
});

tool("ccw_list_pous", "List the controller's POUs (programs, function blocks, functions) with language and scan order.", solutionArg, (a) => ctx(a.solution).db.pous);

tool("ccw_read_pou", "Read a POU's logic. format: 'rungs' (numbered neutral-text rungs with comments, default), 'json' (parsed elements), 'raw' (.stf source), 'compiled' (ST generated by CCW's last build).", {
  ...solutionArg,
  pou: z.string().describe("POU name, e.g. Main"),
  format: z.enum(["rungs", "json", "raw", "compiled"]).optional(),
}, (a) => {
  const c = ctx(a.solution);
  const { meta, file, text } = readPou(c, a.pou);
  const fmt = a.format ?? "rungs";
  if (fmt === "raw") return text;
  if (fmt === "compiled") {
    const f = findPouFile(c.resDir, meta.name, ".txt");
    if (!f) throw new Error("No compiled output (build the project in CCW first)");
    return fs.readFileSync(f, "latin1");
  }
  const parsed = parseStf(text);
  // Program locals live in Symbols; FB/function parameters and locals live in the block-parameter table.
  const vars = meta.type === "program"
    ? c.db.variables.filter((v) => v.pou?.toLowerCase() === meta.name.toLowerCase())
    : (c.db.blockSignature(meta.name)?.params ?? []).map((p) => ({ ...p, direction: String(p.direction).toLowerCase() }));
  const locals = vars.map((v) => `${v.direction === "input" ? "IN " : v.direction === "output" ? "OUT" : "VAR"} ${v.name} : ${v.type}${v.initialValue ? ` := ${v.initialValue}` : ""}${v.comment ? `  // ${v.comment}` : ""}`);
  if (fmt === "json") return { ...meta, file, locals, ...parsed };
  if (parsed.format !== "LD") return `${meta.type} ${meta.name} (${meta.language})\n${locals.join("\n")}\n---\n${parsed.body}`;
  const lines = parsed.rungs.map((r) => `${r.comment ? `// ${r.comment.replace(/\r?\n/g, "\n// ")}\n` : ""}Rung ${r.number}: ${rungToText(r)}`);
  return `${meta.type} ${meta.name} (LD, ${parsed.rungs.length} rungs)\n${locals.length ? `Locals:\n  ${locals.join("\n  ")}\n` : ""}Legend: XIC/XIO contacts, OTE coil, OTL/OTU set/reset coil, BST/NXB/BND branch, [Block:Instance(pin:=in, pin=>out)], Name{Alias}\n\n${lines.join("\n\n")}`;
});

tool("ccw_list_variables", "List project variables. Filter by scope (global/local), pou, kind (variable, io, fb_instance), and a regex over name/alias/comment.", {
  ...solutionArg,
  scope: z.enum(["global", "local", "all"]).optional(),
  pou: z.string().optional().describe("Only locals of this POU"),
  kind: z.enum(["variable", "io", "fb_instance", "system"]).optional(),
  filter: z.string().optional().describe("Case-insensitive regex on name, alias or comment"),
  limit: z.number().int().optional(),
}, (a) => {
  const re = a.filter ? new RegExp(a.filter, "i") : null;
  let v = ctx(a.solution).db.variables;
  if (a.scope && a.scope !== "all") v = v.filter((x) => x.scope === a.scope);
  if (a.pou) v = v.filter((x) => x.pou?.toLowerCase() === a.pou.toLowerCase());
  if (a.kind) v = v.filter((x) => x.kind === a.kind);
  if (re) v = v.filter((x) => re.test(x.name) || re.test(x.alias ?? "") || re.test(x.comment ?? ""));
  return { count: v.length, variables: v.slice(0, a.limit ?? 500) };
});

function crossRef(c, name) {
  const needle = name.toLowerCase();
  const hits = [];
  for (const p of c.db.pous) {
    const f = findPouFile(c.resDir, p.name, ".stf");
    if (!f) continue;
    const parsed = parseStf(fs.readFileSync(f, "latin1"));
    if (parsed.format === "LD") {
      for (const r of references(parsed)) {
        const base = r.name.toLowerCase().split(/[.[]/)[0];
        if (base === needle || r.name.toLowerCase() === needle || r.alias?.toLowerCase() === needle) hits.push({ pou: p.name, rung: r.rung, usage: r.usage, operand: r.name });
      }
    } else {
      parsed.body.split(/\r?\n/).forEach((line, i) => {
        if (new RegExp(`\\b${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(line)) hits.push({ pou: p.name, line: i + 1, usage: /:=/.test(line.split(new RegExp(needle, "i"))[1] ?? "") ? "assignment?" : "reference", code: line.trim() });
      });
    }
  }
  return hits;
}

tool("ccw_get_variable", "Full definition of one variable (by name or I/O alias) plus every place it is used.", { ...solutionArg, name: z.string() }, (a) => {
  const c = ctx(a.solution);
  const n = a.name.toLowerCase();
  const defs = c.db.variables.filter((v) => v.name.toLowerCase() === n || v.alias?.toLowerCase() === n);
  if (!defs.length) throw new Error(`Variable not found: ${a.name}`);
  return { definitions: defs, usedIn: crossRef(c, defs[0].name).concat(defs[0].alias ? crossRef(c, defs[0].alias) : []) };
});

tool("ccw_cross_reference", "Find every rung/line in every POU that reads or writes a variable, alias, FB instance, or member (e.g. RTO_1).", { ...solutionArg, name: z.string() }, (a) => {
  const hits = crossRef(ctx(a.solution), a.name);
  return { name: a.name, count: hits.length, hits };
});

tool("ccw_io_map", "Physical I/O map: embedded, plug-in and expansion channels with IEC address (%IX0.0.0 ...), alias, comment.", { ...solutionArg, usedOnly: z.boolean().optional().describe("Only points that have an alias or comment") }, (a) => {
  let io = ctx(a.solution).db.variables.filter((v) => v.kind === "io");
  if (a.usedOnly) io = io.filter((v) => v.alias || v.comment);
  return io.map(({ name, alias, type, direction, wiring, ioDevice, ioSlot, comment }) => ({ name, alias, type, direction, address: wiring, device: ioDevice, slot: ioSlot, comment }));
});

tool("ccw_export_io_checkout", "Electrical I/O checkout sheet for commissioning: one row per physical I/O point with its terminal (embedded I-00/O-00, plug-in/expansion 'P2 CH0'/'X1 CH0' unless overridden from the wiring diagram), IEC address, the PLC tag it is mapped to (I/O alias, or the ST/LD copy line in the I/O mapping program), description, the PanelView objects that show/write that tag, a test action + expected result, and blank Result/Initials/Date columns. Writes CSV (opens in Excel) and/or printable Markdown. Offline except the HMI part (cached PanelView read through the bridge; skipped with a warning if unavailable). Does not modify the project.", {
  ...solutionArg,
  out: z.string().optional().describe("Output path without extension (or a folder). Default: <solution folder>/<SolutionName>_IO_Checkout"),
  format: z.enum(["csv", "md", "both"]).optional().describe("Default both"),
  includeHmi: z.boolean().optional().describe("Add HMI indicators (default true; uses the cached PanelView read)"),
  refreshHmi: z.boolean().optional().describe("Re-read the PanelView app instead of using the cache"),
  includeSpares: z.boolean().optional().describe("Also list unused/spare points (default false)"),
  terminals: z.record(z.string(), z.union([z.string(), z.object({ terminal: z.string().optional(), wire: z.string().optional(), device: z.string().optional() })])).optional()
    .describe("Terminal overrides keyed by I/O point, alias or address: {\"_IO_EM_DI_00\": \"X1:12\"} or {\"%IX0.1.0\": {terminal, wire, device}}"),
  terminalsFile: z.string().optional().describe("Wiring-list CSV with a header: point|address|name, terminal[, wire][, device] (merged under `terminals`)"),
}, async (a) => {
  const c = ctx(a.solution);
  const warnings = [];
  let hmi = null;
  if (a.includeHmi !== false && c.sol.projects.some((p) => p.kind === "hmi")) {
    try { hmi = summarizeHmi((await hmiDump(c.sol.path, { refresh: !!a.refreshHmi })).Data); }
    catch (e) { warnings.push(`HMI not included: ${e.message}`); }
  }
  const terminals = { ...(a.terminalsFile ? parseTerminalsCsv(fs.readFileSync(path.resolve(a.terminalsFile), "utf8")) : {}), ...(a.terminals ?? {}) };
  const pous = c.db.pous.map((p) => { const f = findPouFile(c.resDir, p.name, ".stf"); return { name: p.name, parsed: f ? parseStf(fs.readFileSync(f, "latin1")) : null }; });
  const sheet = buildCheckout({
    solution: { name: c.sol.name, path: c.sol.path }, controller: { catalog: c.db.configuration, ip: defaultIp(c) },
    ioPoints: c.db.variables.filter((v) => v.kind === "io"), globals: c.db.variables.filter((v) => v.scope === "global" && v.kind !== "io"),
    pous, hmi, terminals, includeSpares: !!a.includeSpares,
  });
  sheet.warnings.unshift(...warnings);
  let base = path.resolve(a.out ?? path.join(c.sol.dir, `${c.sol.name}_IO_Checkout`));
  if (fs.existsSync(base) && fs.statSync(base).isDirectory()) base = path.join(base, `${c.sol.name}_IO_Checkout`);
  base = base.replace(/\.(csv|md)$/i, "");
  fs.mkdirSync(path.dirname(base), { recursive: true });
  const files = [];
  const fmt = a.format ?? "both";
  if (fmt !== "md") { fs.writeFileSync(`${base}.csv`, toCsv(sheet)); files.push(`${base}.csv`); }
  if (fmt !== "csv") { fs.writeFileSync(`${base}.md`, toMarkdown(sheet)); files.push(`${base}.md`); }
  return {
    files, summary: sheet.summary, hmiIncluded: sheet.hmiIncluded, warnings: sheet.warnings,
    preview: sheet.rows.slice(0, 8).map((r) => ({ terminal: r.terminal, address: r.address, point: r.point, tag: r.tag, hmi: r.hmi.map((h) => `${h.screen}: ${h.object}`) })),
    note: "Contains the project's I/O map and tag names - keep it with the commissioning records; git ignores *_IO_Checkout.*",
  };
});

tool("ccw_list_data_types","User-defined (and optionally library) data types: arrays, structures, derived types.", { ...solutionArg, includeLibrary: z.boolean().optional() }, (a) => {
  const t = ctx(a.solution).db.dataTypes;
  return a.includeLibrary ? t : t.filter((x) => x.user);
});

tool("ccw_block_info", "Parameters of a function/function block (library like TON, RTO, SCALER, MSG_CIPSYMBOLIC, or user FBs). Omit name to list all library blocks.", { ...solutionArg, name: z.string().optional() }, (a) => {
  const c = ctx(a.solution);
  if (!a.name) return c.db.libraryBlocks();
  const sig = c.db.blockSignature(a.name);
  if (!sig) throw new Error(`Block not found: ${a.name}`);
  return sig;
});

tool("ccw_logical_values", "Variable values from LogicalValues.csv (the snapshot CCW saves on upload/online). Not live - use ccw_plc_read for live values.", { ...solutionArg, filter: z.string().optional() }, (a) => {
  const c = ctx(a.solution);
  const f = path.join(c.ctrl.camDir, "LogicalValues.csv");
  if (!fs.existsSync(f)) throw new Error("No LogicalValues.csv in project");
  const re = a.filter ? new RegExp(a.filter, "i") : null;
  const rows = readText(f).split(/\r?\n/).slice(2).filter(Boolean).map((l) => {
    const i = l.indexOf(",");
    return { name: l.slice(0, i).split(".").slice(3).join("."), value: l.slice(i + 1) };
  }).filter((r) => !re || re.test(r.name));
  return { file: f, modified: fs.statSync(f).mtime.toISOString(), count: rows.length, values: rows.slice(0, 1000) };
});

tool("ccw_datalog_config", "Datalog sets configured for the controller (DlgCfg.xml): variables, types, separator.", solutionArg, (a) => {
  const c = ctx(a.solution);
  const f = path.join(c.ctrl.camDir, "DlgCfg.xml");
  if (!fs.existsSync(f)) return [];
  const x = readText(f);
  // Items and their container are both <DLGRCP_VarVA>; only the container's close tag is followed by the set <Name>.
  return [...x.matchAll(/<ID>(\d+)<\/ID>\s*<DLGRCP_VarVA>([\s\S]*?)<\/DLGRCP_VarVA>\s*<Name>([^<]*)<\/Name>[\s\S]*?<Separator>([^<]*)<\/Separator>/g)].map((m) => ({
    id: Number(m[1]), name: m[3], separator: m[4],
    variables: [...m[2].matchAll(/<Name>([^<]*)<\/Name>[\s\S]*?<ISaDataType>([^<]*)<\/ISaDataType>/g)].map((v) => ({ name: v[1], type: v[2] })),
  }));
});

// ---------- bridge (Automation Interface) tools ----------
tool("ccw_get_config", "Read controller configuration through CCW's Automation Interface. Sections: general, tcpip, ethernet, startup, serial, usb, lcd, remoteLcd, memoryCard, memory, modbusTcpServer, downloadSourceCode, hardFault, allowRtcChangeInRun, firmwareRtc. ~1 s once the bridge is warm.", {
  ...solutionArg, section: z.string().optional().describe("Omit for all sections"),
}, async (a) => runBridge("get-config", resolveSolution(a.solution), { section: a.section }));

tool("ccw_set_config", "Change controller configuration in the project (not the live PLC), e.g. section=tcpip values={IpAddress:'192.168.1.10', EnableDHCP:false}. Backs up first. Download from CCW afterwards.", {
  ...solutionArg, section: z.string(), values: z.record(z.string(), z.any()), backup: z.boolean().optional(), log: z.boolean().optional().describe("Record this edit in the vault logbook (default true when the vault exists)"),
}, (a) => writeOp(a, `set-config-${a.section}`, () => runBridge("set-config", resolveSolution(a.solution), { section: a.section, values: a.values })));

tool("ccw_create_variable", "Create a global variable (omit pou) or a local variable of a POU. type = any IEC/CCW type or FB name (BOOL, INT, DINT, REAL, TIME, STRING, TON, ...).", {
  ...solutionArg,
  name: z.string(), type: z.string(), pou: z.string().optional(),
  direction: z.enum(["Var", "VarInput", "VarOutput"]).optional().describe("VarInput/VarOutput only for FB parameters"),
  access: z.enum(["Read", "Write", "ReadWrite"]).optional(),
  modifier: z.enum(["NonRetain", "Retain", "Constant"]).optional(),
  dimensions: z.array(z.tuple([z.number().int(), z.number().int()])).optional().describe("Array bounds, e.g. [[1,10]]"),
  stringSize: z.number().int().optional(),
  backup: z.boolean().optional(), log: z.boolean().optional().describe("Record this edit in the vault logbook (default true when the vault exists)"),
  ...preflightArgs,
}, async (a) => {
  const c = ctx(a.solution);
  const pre = preflight(a, () => lintCreateVariables(lintEnv(c), [a], a.pou));
  const { preflight: _p, force: _f, ...args } = a;
  return withPreflight(pre, await writeOp(a, `create-var-${a.name}`, () => runBridge("create-variable", resolveSolution(a.solution), args)));
});

tool("ccw_create_variables", "Create many global (omit pou) or POU-local variables in one bridge call (one open/save instead of one per variable). Items take the same fields as ccw_create_variable; per-item failures are reported, the rest are still created.", {
  ...solutionArg,
  pou: z.string().optional().describe("Default POU for items without their own pou"),
  variables: z.array(z.object({
    name: z.string(), type: z.string(), pou: z.string().optional(),
    direction: z.enum(["Var", "VarInput", "VarOutput"]).optional(),
    access: z.enum(["Read", "Write", "ReadWrite"]).optional(),
    modifier: z.enum(["NonRetain", "Retain", "Constant"]).optional(),
    dimensions: z.array(z.tuple([z.number().int(), z.number().int()])).optional(),
    stringSize: z.number().int().optional(),
  })).min(1),
  backup: z.boolean().optional(), log: z.boolean().optional().describe("Record this edit in the vault logbook (default true when the vault exists)"),
  ...preflightArgs,
}, async (a) => {
  const pre = preflight(a, () => lintCreateVariables(lintEnv(ctx(a.solution)), a.variables, a.pou));
  return withPreflight(pre, await writeOp(a, `create-vars-${a.variables.length}`, () => runBridge("create-variables", resolveSolution(a.solution), { pou: a.pou, variables: a.variables })));
});

tool("ccw_delete_variable","Delete a global variable (omit pou) or a POU's local variable. Does not edit logic that still references it.", {
  ...solutionArg, name: z.string(), pou: z.string().optional(), backup: z.boolean().optional(), log: z.boolean().optional().describe("Record this edit in the vault logbook (default true when the vault exists)"),
}, (a) => writeOp(a, `delete-var-${a.name}`, () => runBridge("delete-variable", resolveSolution(a.solution), a)));

tool("ccw_create_data_type", "Create a user data type: kind=struct with fields [{name,type}], or kind=array with type and dimensions [[lo,hi],...].", {
  ...solutionArg, kind: z.enum(["struct", "array"]), name: z.string(),
  fields: z.array(z.object({ name: z.string(), type: z.string() })).optional(),
  type: z.string().optional().describe("Element type for arrays"),
  dimensions: z.array(z.tuple([z.number().int(), z.number().int()])).optional(),
  backup: z.boolean().optional(), log: z.boolean().optional().describe("Record this edit in the vault logbook (default true when the vault exists)"),
  ...preflightArgs,
}, async (a) => {
  const pre = preflight(a, () => lintCreateDataType(lintEnv(ctx(a.solution)), a));
  const { preflight: _p, force: _f, ...args } = a;
  return withPreflight(pre, await writeOp(a, `create-type-${a.name}`, () => runBridge(a.kind === "struct" ? "create-struct" : "create-array", resolveSolution(a.solution), args)));
});

tool("ccw_create_define", "Create a define word (named constant substituted at compile time).", {
  ...solutionArg, name: z.string(), value: z.string(), backup: z.boolean().optional(), log: z.boolean().optional().describe("Record this edit in the vault logbook (default true when the vault exists)"),
}, (a) => writeOp(a, `create-define-${a.name}`, () => runBridge("create-define", resolveSolution(a.solution), a)));

tool("ccw_export_pou", "Export a POU to CCW's native XML (variables + body). Returns the XML; also saved to `file` if given.", {
  ...solutionArg, pou: z.string(), file: z.string().optional(),
}, async (a) => {
  const out = a.file ? path.resolve(a.file) : scratchFile(`${a.pou}.xml`);
  await runBridge("export-pou", resolveSolution(a.solution), { pou: a.pou, file: out });
  return { file: out, xml: readText(out) };
});

tool("ccw_write_pou", "Create (or replace) a POU from source text. language ST: body is IEC structured text. language LD: body is CCW .stf ladder text (SOR/XIC/OTE/FB.../EOR between BOF and EOF - see skill ccw-ladder-format). Variables are the POU's locals / FB parameters. Backs up first.", {
  ...solutionArg,
  name: z.string(),
  kind: z.enum(["program", "function_block", "function"]).optional(),
  language: z.enum(["ST", "LD"]).optional(),
  body: z.string().describe("ST statements, or LD .stf text"),
  variables: z.array(z.object({
    name: z.string(), type: z.string(),
    direction: z.enum(["Var", "VarInput", "VarOutput"]).optional(),
    initialValue: z.string().optional(), comment: z.string().optional(), retain: z.boolean().optional(), stringSize: z.number().int().optional(),
  })).optional(),
  comment: z.string().optional(),
  replace: z.boolean().optional().describe("Overwrite an existing POU with this name"),
  backup: z.boolean().optional(), log: z.boolean().optional().describe("Record this edit in the vault logbook (default true when the vault exists)"),
  ...preflightArgs,
}, async (a) => {
  const c = ctx(a.solution);
  const pre = preflight(a, () => { const env = lintEnv(c); return lintPouWrite(env.bundle, a, env); });
  return withPreflight(pre, await writeOp(a, `write-pou-${a.name}`, async () => {
    const kind = a.kind ?? "program", language = a.language ?? "ST";
    let body = a.body;
    if (language === "LD" && !/#info=\s*QLD/.test(body)) body = `#info= QLD\r\nBOF\r\n${body}\r\nEOF\r\n#end_info`;
    const file = scratchFile(`${a.name}.xml`);
    fs.writeFileSync(file, pouXml({ name: a.name, kind, language, variables: a.variables, body, comment: a.comment }), "utf8");
    return runBridge("import-pou", resolveSolution(a.solution), { file, replace: !!a.replace });
  }));
});

tool("ccw_import_pou", "Import a POU from a CCW native XML file (e.g. produced by ccw_export_pou, possibly edited). Backs up first.", {
  ...solutionArg, file: z.string(), name: z.string().optional().describe("Override POU name"), replace: z.boolean().optional(), backup: z.boolean().optional(), log: z.boolean().optional().describe("Record this edit in the vault logbook (default true when the vault exists)"),
}, (a) => writeOp(a, "import-pou", () => runBridge("import-pou", resolveSolution(a.solution), { file: path.resolve(a.file), pou: a.name, replace: !!a.replace })));

tool("ccw_delete_pou", "Delete a POU from the controller project. Backs up first.", {
  ...solutionArg, pou: z.string(), backup: z.boolean().optional(), log: z.boolean().optional().describe("Record this edit in the vault logbook (default true when the vault exists)"),
}, (a) => writeOp(a, `delete-pou-${a.pou}`, () => runBridge("delete-pou", resolveSolution(a.solution), { pou: a.pou })));

tool("ccw_hmi_info", "PanelView 800 application data via the Automation Interface: platform, controller comms, HMI tags with the PLC address each one points to, and screens (user screens + diagnostics/alarm banner) with their objects: inferred type, position/size, text, function key and tag bindings. raw=true returns the full property tree (large).", {
  ...solutionArg, raw: z.boolean().optional(), depth: z.number().int().optional(),
}, async (a) => {
  const res = await hmiDump(resolveSolution(a.solution), { depth: a.depth ?? (a.raw ? 6 : 12) });
  prewarmBridge(resolveSolution(a.solution), { controller: false, hmi: false, scratch: true }); // an HMI write (and its dry run) usually follows
  if (a.raw) return res;
  const s = summarizeHmi(res.Data);
  const c = ctx(a.solution);
  const names = new Set(c.db.variables.flatMap((v) => [v.name.toLowerCase(), v.alias?.toLowerCase()]).filter(Boolean));
  s.tags = s.tags.map((t) => ({ ...t, plcVariableExists: t.address ? names.has(t.address.toLowerCase().split(/[.[]/)[0]) : null }));
  const unknownTags = unknownScreenTags(s);
  return { chaFile: res.ChaFilePath, ...s, ...(unknownTags.length ? { screenTagsNotInHmi: unknownTags } : {}) };
});

const hmiObject = z.object({
  type: z.string().describe("CCW panel device type: MomentaryPushButton, MaintainedPushButton, MultistatePushButton, LatchedPushButton, GotoScreen, NumericDisplay, NumericEntry, StringDisplay, Text, Image, BarGraph, MultistateIndicator, AnalogGauge, Rectangle, Ellipse, Line, Trend, AlarmList, ... (see ccw_hmi_info types or bridge hmi-schema)"),
  name: z.string().optional(), left: z.number().int().optional(), top: z.number().int().optional(), width: z.number().int().optional(), height: z.number().int().optional(),
  props: z.record(z.string(), z.any()).optional().describe("Raw CCW properties by display name, e.g. {'Write Tag':'Tank_Start','Font Size':18,'Number of Decimal Places':1,'Image Name':'VesselLarge.bmp'}. Colors as '#RRGGBB'. Enums by name (e.g. 'Fill From Direction':'ORIENTATION_BOTTOM')"),
  states: z.array(z.record(z.string(), z.any())).optional().describe("Per-state properties in order (buttons, multistate indicators): [{Text:'START', Color:'#2E7D32'}, ...]. The last state is the error state"),
  stateCount: z.number().int().min(1).max(64).optional().describe("Number of states INCLUDING the trailing error state (multistate indicators/buttons; default 5 = 4 values + error)"),
});

tool("ccw_hmi_write", "Write PanelView 800 content: external tags (HMI tag -> PLC variable), memory tags and screens with objects (buttons, displays, bar graphs, images, text, shapes ...). Edits a throwaway copy of the HMI project via the Automation Interface, saves it, then copies the new .cha into the real project (Library.pvc untouched). Backs up first; solution must be closed in CCW. Only CCW's built-in images (systemImages in the result) - custom images cannot be imported headlessly. Build in CCW afterwards. A few seconds once the bridge is warm (first call after start ~30-45 s).", {
  ...solutionArg,
  tags: z.array(z.object({
    name: z.string(), address: z.string().describe("PLC global variable, e.g. AI_Tank_Level_Pct"), dataType: z.string().optional().describe("IEC type (BOOL, INT, DINT, REAL, STRING ...); default = the PLC variable's type"),
    controller: z.string().optional().describe("HMI controller name (default PLC-1)"), description: z.string().optional(), access: z.number().int().optional().describe("1 read, 2 write, 3 read/write (default 3)"), props: z.record(z.string(), z.any()).optional(),
  })).optional().describe("External tags to create"),
  memory: z.array(z.object({ name: z.string(), dataType: z.string().optional(), description: z.string().optional(), props: z.record(z.string(), z.any()).optional() })).optional().describe("Memory tags to create"),
  screens: z.array(z.object({
    name: z.string(), number: z.number().int().optional(), replace: z.boolean().optional().describe("Delete an existing screen with this name first"),
    props: z.record(z.string(), z.any()).optional().describe("Raw screen properties, e.g. {'Background Color':'#1E2A38'}"), objects: z.array(hmiObject).optional(),
  })).optional(),
  alarms: z.array(z.object({
    trigger: z.string().describe("HMI tag (BOOL) that raises the alarm while 1"), message: z.string(),
    kind: z.enum(["fault", "warning"]).optional().describe("fault = red, warning = amber (default fault)"),
    ack: z.boolean().optional().describe("Require acknowledgement on the PanelView (default false - use when the PLC already latches/acks)"),
    props: z.record(z.string(), z.any()).optional(),
  })).optional().describe("PanelView alarms (alarm banner, alarm list, history)"),
  replaceAlarms: z.boolean().optional().describe("Delete every existing PanelView alarm first"),
  deleteScreens: z.array(z.string()).optional().describe("User screens to delete by name"),
  deleteTags: z.array(z.string()).optional().describe("External/memory tags to delete by name"),
  dryRun: z.boolean().optional().describe("Apply in memory only and report errors; nothing is saved or copied"),
  backup: z.boolean().optional(), log: z.boolean().optional().describe("Record this edit in the vault logbook (default true when the vault exists)"),
}, (a) => {
  const sln = resolveSolution(a.solution);
  const c = ctx(a.solution);
  const types = new Map(c.db.variables.flatMap((v) => [[v.name.toLowerCase(), v.type], ...(v.alias ? [[v.alias.toLowerCase(), v.type]] : [])]));
  const spec = toApplySpec(a, { plcType: (addr) => (addr ? types.get(addr.toLowerCase().split(/[.[]/)[0]) : null) });
  const warnings = checkWriteSpec(spec);
  for (const t of spec.externalTags) if (t.props.Address && !types.has(t.props.Address.toLowerCase().split(/[.[]/)[0])) warnings.push(`tag ${t.props["Tag Name"]}: PLC variable '${t.props.Address}' not found`);
  const run = async () => ({ ...(await (a.dryRun ? runBridge("hmi-apply", sln, spec) : runHmiWrite("hmi-apply", sln, spec))), warnings });
  return a.dryRun ? run() : writeOp(a, `hmi-write-${(a.screens ?? []).map((s) => s.name).join("-") || (a.alarms?.length ? "alarms" : "tags")}`, run);
});

async function exportVault(c, dir, includeHmi) {
  const hmiCache = path.join(dir, ".ccw-mcp", "hmi-tags.json");
  let hmiTags;
  if (includeHmi) {
    const res = await hmiDump(c.sol.path);
    hmiTags = summarizeHmi(res.Data).tags;
    fs.mkdirSync(path.dirname(hmiCache), { recursive: true });
    fs.writeFileSync(hmiCache, JSON.stringify(hmiTags));
  } else if (fs.existsSync(hmiCache)) {
    hmiTags = JSON.parse(fs.readFileSync(hmiCache, "utf8")); // reuse the last HMI read so HMI pages don't go stale
  }
  const pages = buildVault({ ...projectModel(c), hmiTags, logEntries: listEntries(dir), sources: listSources(dir) });
  const stats = writeVault(dir, pages);
  if (fs.existsSync(path.join(dir, "Log"))) refreshIndex(dir);
  return { vault: dir, pages: pages.size, hmiTags: hmiTags ? `${hmiTags.length}${includeHmi ? "" : " (cached from last includeHmi run)"}` : "not included", ...stats };
}

tool("ccw_export_vault", "Write the controller project as an Obsidian vault of linked Markdown: one page per POU (rungs with [[links]] to every tag), global variable, I/O point, POU-local variable, user data type and (optionally) HMI tag, plus Index/Programs/Tags/IO Map pages and findings (unused tags, multiple writers, broken HMI bindings). Re-running updates generated sections and keeps the user's notes on each page. Does not modify the CCW project.", {
  ...solutionArg,
  dir: z.string().optional().describe("Vault folder. Default: <solution folder>/<SolutionName>_Vault"),
  includeHmi: z.boolean().optional().describe("Also add PanelView tags (uses the bridge; cached until the HMI files change)"),
}, async (a) => {
  const c = ctx(a.solution);
  return { ...(await exportVault(c, vaultDirOf(c, a.dir), a.includeHmi)), open: "In Obsidian: Open folder as vault -> select this folder, then open Index.md (Graph view shows the links)." };
});

// ---------- documentation website ----------
tool("ccw_list_summaries", "Vault pages that need a short AI summary (for the documentation site): missing ones, and 'stale' ones whose logic/usage changed since the summary was written. Each item has compact page context to summarise from. Write 1-2 plain-language sentences per item (what it is / does on the machine, for a semi-technical reader) and save them with ccw_set_summaries. The project overview ('Index', listed last, gets the POU summaries as context) can be a short paragraph.", {
  ...solutionArg,
  status: z.enum(["todo", "missing", "stale", "ok", "all"]).optional().describe("Default todo = missing + stale"),
  kinds: z.array(z.enum(["project", "pou", "io", "tag", "data_type", "hmi", "local"])).optional().describe("Default: everything except locals"),
  limit: z.number().int().optional().describe("Items per call (default 40)"),
  maxChars: z.number().int().optional().describe("Context characters per item (default 1200)"),
  dir: z.string().optional().describe("Vault folder (default <solution folder>/<SolutionName>_Vault)"),
}, (a) => {
  const dir = vaultDirOf(ctx(a.solution), a.dir);
  if (!fs.existsSync(path.join(dir, "Index.md"))) throw new Error(`No vault at ${dir} - run ccw_export_vault (or ccw_generate_documentation) first.`);
  return listSummaries(dir, a);
});

tool("ccw_set_summaries", "Save AI summaries into vault pages (stored in each page's notes area, so they survive regeneration and can be edited in Obsidian). page = 'POUs/Main', 'IO/_IO_EM_DI_00', 'Index' (project overview) or a unique note name.", {
  ...solutionArg,
  summaries: z.array(z.object({ page: z.string(), summary: z.string() })).min(1),
  dir: z.string().optional(),
}, (a) => {
  const res = setSummaries(vaultDirOf(ctx(a.solution), a.dir), a.summaries);
  return { saved: res.filter((r) => !r.error).length, errors: res.filter((r) => r.error), results: res };
});

tool("ccw_generate_documentation", "Generate the project's documentation website: refreshes the vault (offline, fast), builds a static NestJS-style site from it (overview with project summary + findings, a page per program, FB, tag, I/O point, data type and HMI tag with its AI summary on top and full detail below, sidebar, search). Builds locally only by default. With deploy:true (only when the user explicitly asked to publish) it deploys to Railway (Railway CLI, logged in) behind HTTP Basic auth and returns the URL + login - the site exposes the project's logic, I/O map, tag names and controller IP, so share the login only with people who may see it. Write summaries first with ccw_list_summaries / ccw_set_summaries; the result reports how many are missing or stale.", {
  ...solutionArg,
  dir: z.string().optional().describe("Vault folder (default <solution folder>/<SolutionName>_Vault)"),
  out: z.string().optional().describe("Site folder (default <solution folder>/<SolutionName>_Docs)"),
  refreshVault: z.boolean().optional().describe("Re-export the vault first (default true; HMI tags from the last includeHmi run)"),
  deploy: z.boolean().optional().describe("Publish to Railway behind Basic auth (default false = build locally only). Only set true when the user explicitly asked to publish"),
  authUser: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional().describe("Login user for the deployed site (default 'ccw'; remembered)"),
  rotatePassword: z.boolean().optional().describe("Generate a new site password on this deploy (old one stops working)"),
  railwayProject: z.string().optional().describe("Railway project ID to deploy to (remembered). Default: the one created on the first deploy"),
  railwayService: z.string().optional().describe("Railway service name/ID (remembered)"),
  railwayEnvironment: z.string().optional().describe("Railway environment (remembered)"),
}, async (a) => {
  const c = ctx(a.solution);
  const dir = vaultDirOf(c, a.dir);
  const t0 = Date.now();
  const vault = a.refreshVault === false ? null : await exportVault(c, dir, false);
  const cfg = loadDocsConfig(dir);
  const out = vaultDirOf(c, a.out ?? cfg.out ?? path.join(c.sol.dir, `${c.sol.name}_Docs`));
  const site = buildSite(dir, out, { name: c.sol.name });
  const result = { site: out, buildMs: Date.now() - t0, pages: site.pages, summaries: site.summaries, vault: vault && { created: vault.created, updated: vault.updated, stale: vault.stale.length } };
  if (site.summaries.missing || site.summaries.stale) result.todo = `${site.summaries.missing} items have no summary and ${site.summaries.stale} are stale - run ccw_list_summaries, write them with ccw_set_summaries, then generate again.`;
  if (a.deploy !== true) return { ...result, preview: `Open ${path.join(out, "index.html")} in a browser, or run \`node server.js\` in that folder (listens on 127.0.0.1 only). Not published: deploy:true publishes to Railway behind a login.` };
  const target = { project: a.railwayProject ?? cfg.project, service: a.railwayService ?? cfg.service, environment: a.railwayEnvironment ?? cfg.environment, name: `${c.sol.name}-docs` };
  const auth = { user: a.authUser ?? cfg.authUser ?? "ccw", password: (!a.rotatePassword && cfg.authPassword) || newDocsPassword() };
  // Save the login before deploying, so a deploy that fails halfway still has its password on record.
  saveDocsConfig(dir, { ...cfg, out, authUser: auth.user, authPassword: auth.password });
  const dep = await deployRailway(out, target, auth);
  saveDocsConfig(dir, { ...cfg, out, authUser: auth.user, authPassword: auth.password, ...Object.fromEntries(Object.entries(dep.target).filter(([k, v]) => v && k !== "name")), url: dep.url ?? cfg.url, lastDeploy: new Date().toISOString() });
  return { ...result, url: dep.url ?? cfg.url ?? null, login: { user: auth.user, password: auth.password, storedIn: path.join(dir, ".ccw-mcp", "docs.json") }, deploy: dep, note: "Railway builds in the background (~1 min) - the URL shows the new version once the build finishes. The site asks for the login above (HTTP Basic auth); it shows the project's logic, I/O map and controller IP, so share it only with people who may see that. rotatePassword:true issues a new password." };
});

// ---------- knowledge base ----------
tool("ccw_kb_ingest", "Add documents to the vault's knowledge base: PDF manuals (text extracted per page), Markdown, text, CSV, HTML - a file or a whole folder. Keeps an untouched copy, writes Sources/<title>.md with one section per PDF page (so answers can cite [[Title#Page 12]]) and links any project tags/POUs the document mentions. Re-ingesting updates the page and keeps notes.", {
  ...solutionArg,
  path: z.string().describe("File or folder to ingest"),
  title: z.string().optional().describe("Page title (single file only). Default: file name"),
  kind: z.enum(["manual", "spec", "procedure", "signoff", "drawing", "notes", "document"]).optional(),
  dir: z.string().optional().describe("Vault folder (default <solution folder>/<SolutionName>_Vault)"),
}, async (a) => {
  const c = ctx(a.solution);
  const dir = vaultDirOf(c, a.dir);
  const src = path.resolve(a.path);
  if (!fs.existsSync(src)) throw new Error(`Not found: ${src}`);
  const files = fs.statSync(src).isDirectory()
    ? fs.readdirSync(src).map((f) => path.join(src, f)).filter((f) => fs.statSync(f).isFile() && KB_EXTENSIONS.includes(path.extname(f).toLowerCase()))
    : [src];
  if (!files.length) throw new Error(`No supported files (${KB_EXTENSIONS.join(", ")}) in ${src}`);
  const known = linkIndex(buildVault(projectModel(c)));
  const results = [];
  for (const f of files) {
    try { results.push({ file: path.basename(f), ...(await ingestFile(dir, f, { title: files.length === 1 ? a.title : undefined, kind: a.kind ?? "document", known })) }); }
    catch (e) { results.push({ file: path.basename(f), error: e.message }); }
  }
  return { vault: dir, results, tip: "Run ccw_export_vault to list new sources on Index.md; ask questions with ccw_kb_search." };
});

tool("ccw_kb_search", "Search the vault (knowledge-base sources, logbook and generated project pages) with BM25 keyword ranking. Returns ranked sections with a ready citation like [[Micro800 manual#Page 212]] - answer from these snippets and cite them; say so when nothing relevant is found.", {
  ...solutionArg,
  query: z.string(),
  scope: z.enum(["all", "sources", "log", "project"]).optional(),
  limit: z.number().int().optional(),
  dir: z.string().optional(),
}, (a) => {
  const dir = vaultDirOf(ctx(a.solution), a.dir);
  const hits = search(dir, a.query, { scope: a.scope ?? "all", limit: a.limit ?? 8 });
  return { query: a.query, count: hits.length, hits };
});

tool("ccw_kb_list", "List the documents in the vault's knowledge base.", { ...solutionArg, dir: z.string().optional() }, (a) => listSources(vaultDirOf(ctx(a.solution), a.dir)));

// ---------- logbook ----------
tool("ccw_log_add", "Record a logbook entry in the vault (Log/): a diagnosis, change, commissioning step, maintenance job, incident or note, linked to the tags/POUs/I/O involved. Entries are permanent records (never regenerated). Diagnoses and incidents start as status=open. Ask the user before logging on their behalf.", {
  ...solutionArg,
  title: z.string(),
  kind: z.enum(["diagnosis", "change", "commissioning", "maintenance", "incident", "note"]),
  summary: z.string().describe("What happened / what was found - 1-3 sentences"),
  details: z.string().optional().describe("Markdown: evidence, rung references, values read, steps taken"),
  related: z.array(z.string()).optional().describe("Tag, alias, POU, 'Pou.local' or HMI tag names - become links"),
  author: z.string().optional(),
  status: z.enum(["open", "resolved", "monitoring", "wontfix"]).optional(),
  date: z.string().optional().describe("ISO date/time; default now"),
  dir: z.string().optional(),
}, (a) => {
  const c = ctx(a.solution);
  const dir = vaultDirOf(c, a.dir);
  const res = addEntry(dir, { ...a, recordedBy: "claude via ccw-mcp" }, linkIndex(buildVault(projectModel(c))));
  return { ...res, tip: "Run ccw_export_vault to add this entry to the related pages' Logbook sections." };
});

tool("ccw_log_list", "List logbook entries, newest first; filter by related item (tag/POU/alias), kind, status or since (ISO date).", {
  ...solutionArg,
  related: z.string().optional(), kind: z.string().optional(), status: z.string().optional(), since: z.string().optional(), limit: z.number().int().optional(),
  dir: z.string().optional(),
}, (a) => listEntries(vaultDirOf(ctx(a.solution), a.dir), a));

tool("ccw_log_update", "Update a logbook entry: change its status (e.g. open -> resolved) and/or append a dated follow-up.", {
  ...solutionArg,
  page: z.string().describe("Entry page as returned by ccw_log_list, e.g. 'Log/2026-11-01 1405 Bay 3 jog dead'"),
  status: z.enum(["open", "resolved", "monitoring", "wontfix"]).optional(),
  followUp: z.string().optional(),
  author: z.string().optional(),
  dir: z.string().optional(),
}, (a) => updateEntry(vaultDirOf(ctx(a.solution), a.dir), a.page, a));

tool("ccw_backup", "Snapshot the whole solution folder (minus caches) to the ccw-mcp backup store.", { ...solutionArg, reason: z.string().optional() }, (a) => {
  const sol = parseSolution(resolveSolution(a.solution));
  return { backup: backupSolution(sol, a.reason ?? "manual") };
});

tool("ccw_list_backups", "List ccw-mcp backups of a solution (newest first). Restore = copy a backup folder back over the solution while CCW is closed.", solutionArg, (a) => listBackups(parseSolution(resolveSolution(a.solution)).name));

// ---------- change review (src/diff.mjs, src/changereport.mjs) ----------
const sideArg = (def) => z.string().optional().describe(`Project state: "current", "latest" (newest backup), "latest~N" (N backups further back), a backup name or unique prefix (ccw_list_backups), an ISO date/time (the first backup taken at or after it = the project as it was before the first change since then), or a path to a solution/folder. Default ${def}`);

/** Both sides of a comparison, loaded as snapshots. */
function diffSides(a) {
  const current = resolveSolution(a.solution);
  const backups = listBackups(parseSolution(current).name);
  const from = resolveSide(a.from ?? "latest", { current, backups });
  const to = resolveSide(a.to ?? "current", { current, backups });
  if (path.resolve(from.path).toLowerCase() === path.resolve(to.path).toLowerCase()) throw new Error(`from and to are the same project state (${from.label})`);
  const toSnap = loadSnapshot(to.path, to);
  return { current, from, to, diff: diffSnapshots(loadSnapshot(from.path, from), toSnap), toSnap };
}

/** Only one POU's part of a diff. */
function onlyPou(diff, pou) {
  const want = pou.toLowerCase();
  const pous = diff.pous.filter((p) => p.name.toLowerCase() === want);
  const empty = { added: [], removed: [], changed: [] };
  return { ...diff, pous, globals: empty, io: empty, dataTypes: empty, defines: empty, scanOrder: null, config: [], hmi: null, identical: !pous.length };
}

tool("ccw_diff", "Compare two states of the project - a ccw-mcp backup, the current project or any copy - as a PLC engineer reads it: POUs added/removed/changed with LD rungs before/after (aligned rung by rung, with the contacts/coils/blocks that were removed and added) and ST line hunks, POU locals, global variables (type, initial value, retain, alias, comment), I/O point aliases/comments, user data types, defines, program scan order, controller settings files (comms, datalog, recipes) and whether the PanelView application changed (its screens are encrypted in the .cha, so only that it changed). Offline and read-only (< 1 s); CCW may stay open. Default: the newest backup (taken before the last ccw-mcp edit) against the current project.", {
  ...solutionArg,
  from: sideArg('"latest"'),
  to: sideArg('"current"'),
  pou: z.string().optional().describe("Only this POU"),
  format: z.enum(["markdown", "json", "summary"]).optional().describe("markdown (default): summary + readable diff; json: full structured diff; summary: counts only"),
}, (a) => {
  let { diff } = diffSides(a);
  if (a.pou) diff = onlyPou(diff, a.pou);
  if (a.format === "json") return diff;
  const head = { from: diff.from, to: diff.to, identical: diff.identical, summary: diff.summary };
  return a.format === "summary" ? head : { ...head, markdown: diffToMarkdown(diff) };
});

/** Runs the commissioning scenarios (common + plant model) headlessly on a solution; one evidence row each. */
async function scenarioEvidence(slnPath) {
  const bundle = loadBundle(slnPath);
  const plant = pickPlant(bundle);
  const rows = [];
  for (const sc of scenariosFor(plant)) {
    const ses = createSession(bundle, plant);
    let res;
    try { res = await sc.run(ses); } catch (e) { res = { checks: [{ ok: false, text: `crashed: ${e.message}` }] }; }
    const failed = res.checks.filter((c) => !c.ok && !c.finding), findings = res.checks.filter((c) => !c.ok && c.finding);
    rows.push({ check: `Simulator scenario ${sc.id} (${plant.meta.title})`, status: failed.length ? "fail" : findings.length ? "warn" : "pass", detail: [...failed, ...findings].map((c) => c.text).join("; ") || sc.title });
  }
  return rows;
}

tool("ccw_change_report", "Draft a Management of Change (MOC) record for a project change: compares two project states (ccw_diff), then writes a printable Markdown record with 1 description (what changed, from the diff), 2 reason (your text + related logbook diagnoses/incidents), 3 scope and impact (every tag in the changed logic and where else it is read/written, PanelView objects showing it), 4 risk review (automatic flags for the reviewer - outputs written, safety/interlock names, I/O, setpoints/timers, retain, types, removed items, scan order, HMI, controller settings - plus blank review questions and hazard table), 5 implementation (rollback backup, logbook edits, build/download checklist), 6 verification (checks ccw-mcp actually ran on the changed project: offline lint, simulator scenarios, optionally CCW's real build; plus witnessed field-test steps to fill in), 7 documents to update, 8 approvals and 9 close-out (blank, for people to sign), Appendix A the full diff. Risk assessment and approval stay human: the record is marked DRAFT. Does not modify the project. Default: newest backup -> current project.", {
  ...solutionArg,
  from: sideArg('"latest"'),
  to: sideArg('"current"'),
  title: z.string().optional().describe("Short change title"),
  reason: z.string().optional().describe("Why the change is needed (fault, incident, improvement, request) - goes into section 2"),
  id: z.string().optional().describe("Plant MOC number, if one was issued"),
  requestedBy: z.string().optional(), preparedBy: z.string().optional(),
  changeType: z.enum(["permanent", "temporary"]).optional().describe("Default permanent"),
  revertBy: z.string().optional().describe("Temporary change: date it must be reverted"),
  lint: z.boolean().optional().describe("Run the offline linter on the changed project as evidence (default true)"),
  scenarios: z.boolean().optional().describe("Run the simulator's commissioning scenarios on the changed project as evidence (default true)"),
  build: z.boolean().optional().describe("Also compile with CCW's real compiler (ccw_build on a copy, ~25 s, Windows + CCW; default false)"),
  includeHmi: z.boolean().optional().describe("List the PanelView objects that show the affected tags (cached PanelView read via the bridge; default false)"),
  out: z.string().optional().describe("Output .md path or folder. Default: <solution folder>/<SolutionName>_MOC_<date>[_<id>].md"),
}, async (a) => {
  const c = ctx(a.solution);
  const { from, to, diff, toSnap } = diffSides(a);
  const warnings = [];
  const evidence = [];
  if (diff.identical) warnings.push("the two project states are identical - nothing to report");
  if (a.lint !== false) {
    try {
      const r = lintProject(lintEnv(ctx(to.path)));
      // compare with the state before the change: which errors did this change introduce?
      let before = null;
      try { before = lintProject(lintEnv(ctx(from.path))); } catch { /* old state unreadable: report absolute numbers only */ }
      const key = (i) => `${String(i.pou ?? "").toLowerCase()}|${i.rule}|${i.msg}`;
      const old = new Set((before?.issues ?? []).filter((i) => i.level === "error").map(key));
      const errs = r.issues.filter((i) => i.level === "error");
      const added = before ? errs.filter((i) => !old.has(key(i))) : errs;
      const fixed = before ? before.errors - (errs.length - added.length) : 0;
      const show = (list) => list.slice(0, 3).map((i) => `${i.pou ?? ""}${i.line ? `:${i.line}` : ""} ${i.msg}`).join("; ");
      const detail = before
        ? `${r.errors} error(s), ${r.warnings} warning(s) - ${added.length} new with this change${fixed > 0 ? `, ${fixed} fixed` : ""}, ${errs.length - added.length} already there before${added.length ? `. New: ${show(added)}` : errs.length ? `. Existing: ${show(errs)}` : ""}`
        : `${r.errors} error(s), ${r.warnings} warning(s)${errs.length ? `: ${show(errs)}` : ""}`;
      evidence.push({ check: "Offline lint (CCW build rules, exact ST typing)", status: r.errors ? "fail" : r.warnings ? "warn" : "pass", detail });
      if (before && !added.length && errs.length) warnings.push(`the project has ${errs.length} lint error(s) that predate this change (CCW's build would fail) - ccw_lint lists them`);
    } catch (e) { evidence.push({ check: "Offline lint", status: "not run", detail: e.message }); }
  }
  if (a.scenarios !== false) {
    try { evidence.push(...(await scenarioEvidence(to.path))); } catch (e) { evidence.push({ check: "Simulator scenarios", status: "not run", detail: e.message }); }
  }
  if (a.build) {
    try {
      const res = await ccwBuild(to.path, { attach: to.backup ? "never" : "auto" });
      const p = parseBuildOutput(res.output);
      const okBuild = p.succeeded ?? res.failedProjects === 0;
      evidence.push({ check: "CCW build (real compiler)", status: okBuild ? (p.warnings ? "warn" : "pass") : "fail", detail: `${p.errors ?? 0} error(s), ${p.warnings ?? 0} warning(s)${okBuild ? "" : `: ${p.messages.slice(0, 3).map((m) => `${m.pou ?? ""}(${m.line ?? ""}) ${m.msg}`).join("; ")}`}` });
    } catch (e) { evidence.push({ check: "CCW build", status: "not run", detail: e.message }); }
  } else evidence.push({ check: "CCW build (real compiler)", status: "not run", detail: "Build in CCW before download (or rerun with build:true)" });

  let hmiUsage = [];
  if (a.includeHmi && c.sol.projects.some((p) => p.kind === "hmi")) {
    try {
      const hmi = summarizeHmi((await hmiDump(c.sol.path)).Data);
      for (const t of hmi.tags.filter((x) => x.address)) {
        for (const o of hmiIndicators(hmi, [t.address.split(/[.[]/)[0]])) if (!hmiUsage.some((h) => h.plcTag === t.address && h.object === o.object)) hmiUsage.push({ plcTag: t.address.split(/[.[]/)[0], screen: o.screen, object: o.object });
      }
      if (to.backup) warnings.push("PanelView objects are from the current HMI project, not from the backup on the 'to' side");
    } catch (e) { warnings.push(`PanelView not included: ${e.message}`); }
  }

  // logbook: entries made between the two states, plus diagnoses/incidents about the changed tags
  let logEntries = [];
  const vault = path.join(c.sol.dir, `${c.sol.name}_Vault`);
  if (fs.existsSync(vault)) {
    const t0 = from.takenAt ? new Date(from.takenAt).getTime() - 60_000 : -Infinity;
    const t1 = to.takenAt ? new Date(to.takenAt).getTime() + 60_000 : Infinity;
    const { read, written } = namesInChanges(diff);
    const touched = new Set([...read, ...written, ...diff.pous.map((p) => p.name), ...diff.globals.changed.map((g) => g.name), ...diff.io.changed.map((g) => g.name)].map((n) => n.toLowerCase()));
    logEntries = listEntries(vault).filter((e) => {
      const t = new Date(e.date).getTime(); // log dates are local time
      if (t >= t0 && t <= t1) return true;
      return ["diagnosis", "incident"].includes(e.kind) && e.related.some((r) => touched.has(String(r).toLowerCase())) && (e.status === "open" || t >= t0);
    }).reverse();
  } else warnings.push("no vault/logbook - section 2 has only the reason you gave (ccw_export_vault creates one; edits are logged from then on)");

  // live writes to this project's controller in the change window (write log, independent of the vault)
  let liveWrites = [];
  try {
    const projIp = defaultIp(c);
    liveWrites = summarizeWrites(readWriteLog(PLC_WRITE_LOG, {
      since: from.takenAt ? new Date(from.takenAt).getTime() - 60_000 : undefined,
      until: to.takenAt ? new Date(to.takenAt).getTime() + 60_000 : undefined,
    })).filter((w) => (projIp && w.ip === projIp) || (w.solution && path.resolve(w.solution).toLowerCase() === path.resolve(c.sol.path).toLowerCase()));
  } catch (e) { warnings.push(`live write log not read: ${e.message}`); }

  const report = buildChangeReport({
    diff, toSnap, logEntries, evidence, liveWrites,
    meta: { id: a.id, title: a.title, reason: a.reason, requestedBy: a.requestedBy, preparedBy: a.preparedBy, changeType: a.changeType ?? "permanent", revertBy: a.revertBy, solution: { name: c.sol.name, path: c.sol.path }, controller: { catalog: c.db.configuration, ip: defaultIp(c) }, hmiUsage },
  });
  const stamp = new Date().toISOString().slice(0, 10);
  let file = path.resolve(a.out ?? c.sol.dir);
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, `${c.sol.name}_MOC_${stamp}${a.id ? `_${String(a.id).replace(/[^\w-]+/g, "_")}` : ""}.md`);
  else if (!/\.md$/i.test(file)) file += ".md";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, changeReportToMarkdown(report), "utf8");
  return {
    file, from: from.label, to: to.label, identical: diff.identical, summary: diff.summary,
    whatChanged: report.what, flags: report.flags.map((f) => `${f.area}: ${f.text}${f.items.length ? ` (${f.items.slice(0, 6).join(", ")}${f.items.length > 6 ? " ..." : ""})` : ""}`),
    evidence: report.evidence, logEntries: logEntries.map((e) => e.page), liveWrites: liveWrites.map((w) => `${w.time} ${w.tag} = ${JSON.stringify(w.value)}: ${w.outcome}`), warnings,
    note: "DRAFT: fill in sections 2 (if empty), 4 (review questions, hazards), the field tests and approvals, then sign. Contains logic and tag names - git ignores *_MOC_*.md.",
  };
});

// ---------- CCW application ----------
tool("ccw_ccw_status", "Is CCW (or the Micro800 simulator) running, and is this solution currently locked by CCW?", solutionArg, (a) => {
  const sln = resolveSolution(a.solution);
  const lock = path.join(path.dirname(sln), "UserAccess.CCW.tmp");
  let locked = false;
  if (fs.existsSync(lock)) { try { fs.closeSync(fs.openSync(lock, "r+")); } catch { locked = true; } }
  return { ccwProcesses: ccwProcesses(), lockFile: fs.existsSync(lock) ? lock : null, solutionLockedByCcw: locked, ccwInstall: CCW_DIR, ccwInstalled: fs.existsSync(path.join(CCW_DIR, "CCW.Shell.exe")), bridge: bridgeStatus() };
});

// ---------- compile & verify ----------
tool("ccw_lint", "Offline pre-flight check of the whole project (< 1 s, CCW may stay open): what CCW's build would reject - identifier rules (128-char limit, reserved words incl. library block names like BLINK), duplicate/unknown names and types, initial values out of range, CCW's exact ST typing (INT vs DINT vs REAL, integer literals in REAL math, library calls checked against CCW's own signatures: LIMIT/MIN/MAX are DINT-only, ABS/TRUNC REAL-only), structure members read but never written, and with includeHmi the PanelView (objects off-screen for the terminal, duplicate object names 4002, duplicate state values 4053, unknown tags, HMI tags pointing at missing PLC variables). Unlike a build it reports every error, not just the first per POU. line = CCW's line number (stfLine = line in the .stf file).", {
  ...solutionArg,
  pou: z.string().optional().describe("Only report issues of this POU"),
  includeHmi: z.boolean().optional().describe("Also check the PanelView app (reads the HMI via the bridge; cached, so usually fast)"),
  refreshHmi: z.boolean().optional().describe("Re-read the PanelView app instead of using the cache"),
}, async (a) => {
  const c = ctx(a.solution);
  const env = lintEnv(c);
  let hmi = null;
  if (a.includeHmi) {
    const res = await hmiDump(c.sol.path, { refresh: !!a.refreshHmi });
    const plcNames = new Set(c.db.variables.flatMap((v) => [v.name.toLowerCase(), v.alias?.toLowerCase()]).filter(Boolean));
    hmi = { summary: summarizeHmi(res.Data), plcNames };
  }
  const r = lintProject({ ...env, hmi });
  if (!a.pou) return r;
  const issues = r.issues.filter((i) => i.pou?.toLowerCase() === a.pou.toLowerCase());
  const errors = issues.filter((i) => i.level === "error").length;
  return { ok: errors === 0, errors, warnings: issues.length - errors, issues };
});

tool("ccw_build", "Compile the Micro800 controller project with CCW's REAL compiler and return its errors as data - no human needs to press Build. Drives the CCW GUI (CCW.Shell's Visual Studio automation object + UI Automation to read the Output window): starts CCW minimized on a throwaway controller-only COPY of the solution, builds, reads the messages and quits without saving (~25 s, more on a cold start; Windows + CCW only). If the solution is already open in CCW it builds in that window instead (attach). Messages: pou, line (CCW's), stfLine, code, msg, source line. CCW stops at the first error in each POU - run ccw_lint for the rest (included when the build fails). The PanelView project is not built (CCW only builds it from its device view); use ccw_lint includeHmi. Download/online still need CCW (ccw_open_in_ccw).", {
  ...solutionArg,
  attach: z.enum(["auto", "always", "never"]).optional().describe("auto (default): build in the user's CCW window if it has the solution open, else on a copy; always: only attach; never: refuse when open"),
  keepOpen: z.boolean().optional().describe("Leave the CCW window (on the copy) open afterwards to look at it"),
  visible: z.boolean().optional().describe("Start CCW in a normal window instead of minimized"),
  lint: z.boolean().optional().describe("When the build fails, also include the offline linter's findings (default true)"),
}, async (a) => {
  const c = ctx(a.solution);
  const t0 = Date.now();
  const res = await ccwBuild(c.sol.path, { attach: a.attach ?? "auto", keepOpen: !!a.keepOpen, visible: !!a.visible });
  const parsed = parseBuildOutput(res.output);
  const lines = new Map();
  const srcOf = (pou) => {
    const meta = c.db.pous.find((p) => p.name.toUpperCase() === String(pou).toUpperCase());
    if (!meta) return null;
    if (!lines.has(meta.name)) {
      const f = findPouFile(c.resDir, meta.name, ".stf");
      lines.set(meta.name, f ? { meta, text: fs.readFileSync(f, "latin1").split(/\r?\n/) } : null);
    }
    return lines.get(meta.name);
  };
  const messages = parsed.messages.map((m) => {
    const s = m.pou ? srcOf(m.pou) : null;
    if (!s) return m;
    const st = s.meta.language !== "LD";
    return { ...m, pou: s.meta.name, ...(st && m.line ? { stfLine: m.line + 1, source: s.text[m.line]?.trim() } : {}) };
  });
  const fromStage = (x) => (res.stageDir ? String(x).split(res.stageDir).join(res.realDir) : String(x));
  const succeeded = parsed.succeeded ?? res.failedProjects === 0;
  const out = {
    succeeded, mode: res.mode, errors: parsed.errors, warnings: parsed.warnings, messages,
    buildSummary: parsed.summary, configuration: res.configuration,
    timings: { totalMs: Date.now() - t0, openCcwMs: res.openMs, compileMs: res.buildMs },
    errorList: (res.errorList ?? []).map((r) => fromStage(r.name)),
    output: fromStage(res.output).slice(-20000),
    note: res.mode === "copy"
      ? "Built a throwaway copy of the files on disk; the real project was not opened or changed. Build in CCW again before Download (CCW needs its own build state)."
      : "Built in your open CCW window (its in-memory state, including unsaved edits).",
  };
  if (!succeeded && a.lint !== false) {
    const r = lintProject(lintEnv(c));
    out.lint = { errors: r.errors, warnings: r.warnings, issues: r.issues, note: "Offline linter (all errors, not just the first per POU)." };
  }
  return out;
});

tool("ccw_open_in_ccw", "Launch the CCW GUI on the solution (for download, online monitoring - things the API cannot do; ccw_build compiles without it).", solutionArg, (a) => {
  const sln = resolveSolution(a.solution);
  const exe = path.join(CCW_DIR, "CCW.Shell.exe");
  if (!fs.existsSync(exe)) throw new Error(`CCW not found at ${exe}`);
  spawn(exe, [sln], { detached: true, stdio: "ignore" }).unref();
  return `Launched CCW on ${sln}`;
});

// ---------- live controller ----------
tool("ccw_plc_discover", "Find EtherNet/IP devices (Micro800, PanelView, drives) by broadcasting ListIdentity on every network adapter.", {
  timeoutMs: z.number().int().optional(), hosts: z.array(z.string()).optional().describe("Extra unicast IPs to probe"),
}, (a) => discover(a));

tool("ccw_plc_identity", "Identity of a controller: vendor, product name/code, firmware revision, serial, status.", plcArg, (a) => withSession(plcIp(a), (s) => s.identity()));

tool("ccw_plc_list_tags", "List global variables the controller exposes over CIP (local POU variables are not accessible on Micro800).", { ...plcArg, includeSystem: z.boolean().optional() }, async (a) => {
  const tags = await withSession(plcIp(a), (s) => s.listTags());
  return a.includeSystem ? tags : tags.filter((t) => !t.system);
});

tool("ccw_plc_read", "Read live values of global variables (e.g. ['VAR_HMI_Mode_Auto','SYSTEM_STATE','Arr[2]']). samples>1 polls every intervalMs.", {
  ...plcArg, tags: z.array(z.string()).min(1), samples: z.number().int().optional(), intervalMs: z.number().int().optional(),
}, (a) => withSession(plcIp(a), async (s) => {
  const rounds = [];
  for (let k = 0; k < (a.samples ?? 1); k++) {
    if (k) await new Promise((r) => setTimeout(r, a.intervalMs ?? 500));
    const row = { t: new Date().toISOString(), values: {} };
    for (const tag of a.tags) {
      try { const r = await s.readTag(tag); row.values[tag] = { value: r.value, type: r.type }; } catch (e) { row.values[tag] = { error: e.message }; }
    }
    rounds.push(row);
  }
  return rounds.length === 1 ? rounds[0] : rounds;
}));

// ---------- live write: only registered when the user enabled it in the MCP client's config (src/config.mjs) ----------

/** Asks the user directly through MCP elicitation (the client shows a dialog the model cannot answer). */
async function askUserToApprove(message) {
  try {
    const r = await server.server.elicitInput({
      message,
      requestedSchema: { type: "object", properties: { approve: { type: "boolean", title: "Write this value to the controller now", default: false } }, required: ["approve"] },
    }, { timeout: 10 * 60_000 });
    return r.action === "accept" && r.content?.approve === true ? { status: "approved" } : { status: "declined", detail: r.action };
  } catch (e) {
    if (/does not support/i.test(e.message)) return { status: "unsupported" };
    return { status: "declined", detail: `no answer (${e.message})` }; // timeouts and errors never count as approval
  }
}

/** Logbook entry for a write attempt when the vault exists; never fails the call. */
function logWriteToVault(c, rec) {
  if (!c) return null;
  const vault = path.join(c.sol.dir, `${c.sol.name}_Vault`);
  if (!fs.existsSync(vault)) return null;
  try {
    const val = JSON.stringify(rec.value);
    const title = rec.outcome === "written" ? `Live write ${rec.tag} = ${val}` : `Live write ${rec.outcome} ${rec.tag} = ${val}`;
    const summary = {
      written: `${rec.tag} changed from ${JSON.stringify(rec.before)} to ${JSON.stringify(rec.after)} on ${rec.ip}${rec.holds === false ? " - the value did NOT hold (the program probably overwrote it)" : ""}.`,
      failed: `Write of ${val} to ${rec.tag} on ${rec.ip} failed: ${rec.error}.`,
      refused: `ccw-mcp refused a write of ${val} to ${rec.tag}: ${rec.why}. Nothing was written.`,
      declined: `The user did not approve a write of ${val} to ${rec.tag} (${rec.why}). Nothing was written.`,
    }[rec.outcome] ?? rec.outcome;
    const { id, tag, ...rest } = rec;
    const details = [`Reason given: ${rec.reason || "_(none)_"}`, "", "```json", JSON.stringify({ id, tag, ...rest }, null, 2), "```", "", `Full record: \`${PLC_WRITE_LOG}\` (id ${id}).`].join("\n");
    return addEntry(vault, { title, kind: "plc-write", summary, details, related: [rec.tag], status: null, recordedBy: "ccw-mcp (automatic)" }, linkIndex(buildVault(projectModel(c)))).page;
  } catch (e) { return `not logged: ${e.message}`; }
}

if (PLC_WRITE.mode !== "off") tool("ccw_plc_write", `WRITE a live value to a global variable on the running controller. This can move real equipment. ${PLC_WRITE.mode === "unrestricted"
  ? "The user runs this server in UNRESTRICTED mode (any tag/value/controller) - still only write what the user asked for in chat."
  : `Gated by the user's policy: ${PLC_WRITE.rules.length ? `allowed ${PLC_WRITE.rules.map(ruleText).join(", ")}` : "no tags allowed yet"}; other tags, values out of range and other controllers are refused. Where the client supports it, the user is asked to approve each write in a dialog.`} Only call after the user asked for this exact tag and value. Every attempt, refused ones included, is logged.`, {
  ...plcArg, tag: z.string(), value: z.union([z.string(), z.number(), z.boolean()]),
  type: z.string().optional().describe("CIP type (BOOL, INT, DINT, REAL, TIME, STRING...). Read first if omitted."),
  reason: z.string().min(3).describe("Why this write is being made (goes into the write log and the logbook)"),
}, async (a) => {
  const id = newWriteId();
  let c = null, projectIp = null;
  try { c = ctx(a.solution); projectIp = defaultIp(c); } catch { /* no solution: only a pinned or explicit IP can be used */ }
  const base = { id, mode: PLC_WRITE.mode, tag: a.tag, value: a.value, type: a.type ?? null, reason: a.reason, solution: c?.sol.path ?? null, client: server.server.getClientVersion()?.name ?? null };
  const record = (rec) => {
    const full = { ...base, ...rec };
    appendWriteLog(PLC_WRITE_LOG, full);
    return full;
  };
  const stop = (outcome, why, extra = {}) => {
    let rec = { ...base, ...extra, phase: outcome, outcome, why };
    try { rec = record(rec); } catch (e) { why += ` (and the write log could not be written: ${e.message})`; }
    const logged = logWriteToVault(c, rec);
    throw new Error(`${outcome === "declined" ? "Not approved" : "Refused"} - nothing was written: ${why}.${logged ? ` Logged: ${logged}.` : ""}${outcome === "refused" && PLC_WRITE.mode === "gated" ? " Only the user can change what may be written (CCW_PLC_WRITE_TAGS / CCW_PLC_WRITE_POLICY in their MCP client's config, then restart the server) - do not try other tags or values to get around this." : ""}`);
  };

  const check = checkWrite(PLC_WRITE, { tag: a.tag, value: a.value, ip: a.ip, projectIp });
  const ip = check.target ?? a.ip ?? projectIp;
  base.ip = ip ?? null;
  if (!check.allowed) stop("refused", check.reason);
  if (!ip) stop("refused", "no controller IP: pass ip or open a solution whose DevicePref.xml has one");

  let approval = { status: "not asked (unrestricted mode)" };
  if (PLC_WRITE.mode === "gated") {
    approval = await askUserToApprove(`ccw-mcp wants to WRITE to the running controller ${ip}:\n\n  ${a.tag} := ${JSON.stringify(a.value)}${a.type ? ` (${a.type})` : ""}\n\nReason given by the AI: ${a.reason}\n\nThis can move real equipment. Approve only if you asked for exactly this.`);
    if (approval.status === "declined") stop("declined", `user approval dialog: ${approval.detail}`);
  }
  base.approval = approval.status === "unsupported" ? "client has no approval dialog (gate + client permission only)" : approval.status;

  let attempted = false;
  try {
    return await withSession(ip, async (s) => {
      const identity = await s.identity().catch(() => null);
      base.controller = identity ? { productName: identity.productName, serial: identity.serial, revision: identity.revision } : null;
      if (PLC_WRITE.mode === "gated" && PLC_WRITE.serial) {
        if (!identity) stop("refused", "could not read the controller identity to check the pinned serial");
        if (normSerial(identity.serial) !== PLC_WRITE.serial) stop("refused", `controller serial ${identity.serial} at ${ip} is not the pinned ${PLC_WRITE.serial}`);
      }
      const before = await s.readTag(a.tag).catch(() => null);
      // Written BEFORE the write: if this fails, nothing is sent to the controller.
      try { record({ phase: "attempt", before: before?.value ?? null }); } catch (e) { throw new Error(`Refused - nothing was written: the write log ${PLC_WRITE_LOG} could not be written (${e.message}); live writes are only made with a record.`); }
      attempted = true;
      let res;
      try { res = await s.writeTag(a.tag, a.value, a.type); } catch (e) {
        const rec = { ...base, phase: "result", outcome: "failed", before: before?.value ?? null, error: e.message };
        try { record(rec); } catch { /* attempt line already there */ }
        const logged = logWriteToVault(c, rec);
        throw new Error(`${e.message}${logged ? ` (logged: ${logged})` : ""}`);
      }
      const after = await s.readTag(a.tag).catch(() => null);
      const holds = valueHolds(res.written, after?.value);
      const rec = { ...base, phase: "result", outcome: "written", type: res.type, written: res.written, before: before?.value ?? null, after: after?.value ?? null, holds };
      try { record(rec); } catch { /* attempt line already there */ }
      const logged = logWriteToVault(c, rec);
      return {
        ...res, before: rec.before, after: rec.after, holds, mode: PLC_WRITE.mode, approval: base.approval, id, log: PLC_WRITE_LOG, logbook: logged,
        ...(holds === false ? { warning: "The value read back differs from the value written: the program probably overwrites this tag every scan. Check the logic before writing again." } : {}),
      };
    });
  } catch (e) {
    if (!attempted && !/^(Refused|Not approved)/.test(e.message)) {
      // never reached the write (connection, identity): record that nothing was written
      const rec = { ...base, phase: "result", outcome: "failed", error: e.message, wrote: false };
      try { record(rec); } catch { /* ignore */ }
    }
    throw e;
  }
});

await server.connect(new StdioServerTransport());
// Boot CCW in the background so the first bridge call does not pay the ~30 s start (CCW_BRIDGE_PREWARM=0 to skip).
try { prewarmBridge(resolveSolution()); } catch { /* no default solution */ }
