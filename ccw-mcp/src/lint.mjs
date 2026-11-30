// Pre-flight linter: catches what CCW's build would reject BEFORE a slow bridge write or a GUI build.
// Pure (no fs): callers pass the project bundle (sim/project.mjs loadBundle), CCW's library signatures
// (libraryFromDb) and optionally the HMI summary (hmi.mjs summarizeHmi). Also parses CCW build output
// (ccw_build) into structured messages.
//
// Rules were calibrated against real CCW 22 builds (2026-11-30, Micro850 fw 22):
//  - identifiers: letter/underscore start, [A-Za-z0-9_], at most 128 chars (a 129+ char variable is DROPPED by
//    the import without an error; the compiler then reports "undeclared identifier"); double underscores are fine
//  - library block names are reserved: a local BOOL named Blink fails the build with
//    "the (Blink) name corresponds to a reserved word" (BLINK is a library FB)
//  - ST types must match exactly (see strictMismatch in sim/st.mjs): INT := DINT, DINT := INT * 2, REAL := 1,
//    LIMIT(0.0, x, 100.0) (LIMIT/MIN/MAX/SEL are DINT-only), ABS(INT) (REAL-only) are all errors
import { createPlc } from "../sim/runtime.mjs";
import { tokenize, parseExpr, typeClass, INT_TYPES, REAL_TYPES } from "../sim/st.mjs";
import { screenSize } from "../hmi-editor/model.mjs";

export const MAX_NAME_LENGTH = 128;
export const MAX_COMMENT_LENGTH = 250; // Rockwell Micro800 variable help
export const MAX_ALIAS_LENGTH = 128; // Rockwell Micro800 variable help
export const STRING_SIZE = [1, 252]; // Rockwell Micro800 variable help

export const IEC_KEYWORDS = new Set(`PROGRAM END_PROGRAM FUNCTION END_FUNCTION FUNCTION_BLOCK END_FUNCTION_BLOCK VAR VAR_INPUT
  VAR_OUTPUT VAR_IN_OUT VAR_GLOBAL VAR_EXTERNAL VAR_TEMP END_VAR CONSTANT RETAIN NON_RETAIN AT TYPE END_TYPE STRUCT END_STRUCT
  ARRAY OF IF THEN ELSIF ELSE END_IF CASE END_CASE FOR TO BY DO END_FOR WHILE END_WHILE REPEAT UNTIL END_REPEAT EXIT RETURN
  AND OR XOR NOT MOD TRUE FALSE R_EDGE F_EDGE`.split(/\s+/));
export const TYPE_NAMES = new Set(`BOOL SINT INT DINT LINT USINT UINT UDINT ULINT BYTE WORD DWORD LWORD REAL LREAL TIME DATE
  TIME_OF_DAY TOD DATE_AND_TIME DT STRING WSTRING ANY ANY_NUM ANY_INT ANY_REAL ANY_BIT ANY_ELEMENTARY`.split(/\s+/));
const ELEMENTARY = new Set([...INT_TYPES, ...REAL_TYPES, "BOOL", "TIME", "DATE", "STRING"]);

const issue = (level, rule, msg, where = {}) => ({ level, rule, msg, ...where });

// ---------------------------------------------------------------- library (from PrjLibrary.accdb)
/**
 * CCW's library from the project database: block names (reserved words) and signatures, shaped for the
 * strict ST checker. db = projectdb.mjs openDb(). Also covers the project's user functions / FBs.
 */
export function libraryFromDb(db) {
  const blocks = db.libraryBlocks();
  const kindOf = new Map(blocks.map((b) => [b.name.toUpperCase(), /function block/i.test(b.kind) ? "fb" : "function"]));
  for (const p of db.pous) if (p.type === "function" || p.type === "function_block") kindOf.set(p.name.toUpperCase(), p.type === "function" ? "function" : "fb");
  const cache = new Map();
  const signature = (U) => {
    if (cache.has(U)) return cache.get(U);
    let s = null;
    const k = kindOf.get(U);
    const raw = k ? db.blockSignature(U) : null;
    if (raw) {
      const dir = (d) => String(d).toLowerCase();
      const inputs = raw.params.filter((p) => dir(p.direction) === "input");
      const outputs = raw.params.filter((p) => dir(p.direction) === "output");
      s = { name: raw.name, kind: k, user: raw.user, params: raw.params,
        inputs: inputs.map((p) => ({ name: p.name, type: p.type })),
        ret: (outputs.find((p) => p.name.toUpperCase() === U) ?? outputs[0])?.type ?? null };
    }
    cache.set(U, s);
    return s;
  };
  return {
    names: [...kindOf.keys()].filter((n) => !db.pous.some((p) => p.name.toUpperCase() === n)),
    // strict ST: library/user FUNCTION signature
    libSig: (U) => { const s = signature(U); return s && s.kind === "function" ? { kind: "function", params: s.inputs, ret: s.ret ?? "?" } : null; },
    // strict ST: LIBRARY function block interface (user FBs come from the bundle)
    libFb: (U) => {
      const s = signature(U);
      if (!s || s.kind !== "fb" || s.user) return null;
      const map = new Map();
      for (const p of s.params) {
        const d = String(p.direction).toLowerCase();
        if (d === "local") continue; // Pdate/Redge ... are internal
        map.set(p.name.toUpperCase(), { dir: d === "input" ? "in" : d === "output" ? "out" : "inout", type: p.type, name: p.name });
      }
      return { params: map };
    },
  };
}

// ---------------------------------------------------------------- names
/** Problems with one identifier. ctx = { reserved: Set(UPPER), what: "variable" | "POU" | ... } */
export function checkName(name, { reserved = new Set(), what = "name" } = {}) {
  const out = [];
  if (!name) return [issue("error", "name/empty", `${what} has no name`)];
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) out.push(issue("error", "name/syntax", `${what} '${name}': only letters, digits and _ are allowed, and it must start with a letter or _`));
  if (name.length > MAX_NAME_LENGTH) out.push(issue("error", "name/length", `${what} '${name.slice(0, 40)}...' is ${name.length} characters; CCW keeps at most ${MAX_NAME_LENGTH} (longer variables are silently dropped on import, then 'undeclared identifier')`));
  const U = name.toUpperCase();
  if (IEC_KEYWORDS.has(U) || TYPE_NAMES.has(U)) out.push(issue("error", "name/reserved", `${what} '${name}' is an IEC 61131-3 keyword / type name`));
  else if (U.startsWith("ANY_TO_")) out.push(issue("error", "name/reserved", `${what} '${name}' is a conversion function name`));
  else if (reserved.has(U)) out.push(issue("error", "name/reserved", `${what} '${name}' is the name of a CCW library block - CCW: "the (${name}) name corresponds to a reserved word"`));
  if (U.startsWith("__SYSVA")) out.push(issue("error", "name/system", `${what} '${name}' uses the __SYSVA system prefix`));
  return out;
}

// ---------------------------------------------------------------- variables / initial values
/** Problems with an initial value written as in CCW's variable grid (TRUE, 5, 1.5, T#2s). */
export function checkInitialValue(type, text, { dimensions } = {}) {
  if (text == null || text === "") return null;
  const T = String(type || "").toUpperCase();
  const s = String(text).trim();
  if (dimensions?.length || !ELEMENTARY.has(T)) return null; // arrays / structs / FBs: not checked
  if (T === "STRING") return null;
  let e;
  try { e = parseExpr(s); } catch { return `'${s}' is not a valid ${T} literal`; }
  const lit = e.t === "lit" ? e : e.t === "un" && e.op === "-" && e.a.t === "lit" ? { ...e.a, v: -e.a.v } : null;
  if (!lit) return `'${s}' is not a ${T} literal`;
  const c = typeClass(T);
  if (c === "BOOL") return lit.ty === "BOOL" || (lit.ty === "ANY_INT" && (lit.v === 0 || lit.v === 1)) ? null : `'${s}' is not a BOOL (TRUE/FALSE)`;
  if (c === "TIME") return lit.ty === "TIME" ? null : `'${s}' is not a TIME literal (e.g. T#2s)`;
  if (c === "REAL") return lit.ty === "REAL" || lit.ty === "ANY_INT" ? null : `'${s}' is not a number`;
  if (c === "INT") {
    if (lit.ty !== "ANY_INT" && !INT_TYPES.has(lit.ty)) return `'${s}' is not an integer`;
    const R = { SINT: [-128, 127], INT: [-32768, 32767], DINT: [-2147483648, 2147483647], USINT: [0, 255], UINT: [0, 65535], UDINT: [0, 4294967295], BYTE: [0, 255], WORD: [0, 65535], DWORD: [0, 4294967295] }[T];
    if (R && (lit.v < R[0] || lit.v > R[1])) return `${lit.v} does not fit in ${T} (${R[0]}..${R[1]})`;
  }
  return null;
}

/** Known type names: elementary + user data types + FB types. */
function typeKnown(type, { dataTypes = [], fbTypes = new Set() }) {
  const U = String(type || "").toUpperCase();
  return ELEMENTARY.has(U) || INT_TYPES.has(U) || REAL_TYPES.has(U) || fbTypes.has(U) || dataTypes.some((d) => d.name.toUpperCase() === U);
}

/**
 * Variables about to be created (ccw_create_variable(s)) or declared in a POU (ccw_write_pou).
 * vars = [{name, type, initialValue, comment, alias, stringSize, dimensions}], pou = POU name or null (global).
 */
export function lintVariables(vars, { pou = null, globals = [], locals = [], pouNames = [], reserved = new Set(), dataTypes = [], fbTypes = new Set(), replace = false } = {}) {
  const out = [];
  const where = (v) => ({ pou: pou ?? null, variable: v.name });
  const seen = new Map();
  const existing = new Map((pou ? (replace ? [] : locals) : globals).map((v) => [v.name.toUpperCase(), v]));
  const globalNames = new Map(globals.map((v) => [v.name.toUpperCase(), v]));
  for (const v of vars) {
    for (const i of checkName(v.name, { reserved, what: pou ? `local variable of ${pou}` : "global variable" })) out.push({ ...i, ...where(v) });
    const U = String(v.name).toUpperCase();
    if (seen.has(U)) out.push(issue("error", "name/duplicate", `'${v.name}' is declared twice`, where(v)));
    else if (existing.has(U)) out.push(issue("error", "name/duplicate", `'${v.name}' already exists${pou ? ` in ${pou}` : " as a global"}`, where(v)));
    seen.set(U, v);
    if (pou && globalNames.has(U)) out.push(issue("warning", "name/shadows-global", `local '${v.name}' hides the global of the same name inside ${pou}`, where(v)));
    if (pouNames.some((p) => p.toUpperCase() === U)) out.push(issue("error", "name/pou-clash", `'${v.name}' is also the name of a POU`, where(v)));
    if (!pou && U.startsWith("_IO_")) out.push(issue("warning", "name/io-prefix", `'${v.name}': the _IO_ prefix is used by CCW's I/O variables`, where(v)));
    if (v.type && !typeKnown(v.type, { dataTypes, fbTypes })) out.push(issue("error", "type/unknown", `'${v.name}': unknown type ${v.type}`, where(v)));
    const bad = checkInitialValue(v.type, v.initialValue, v);
    if (bad) out.push(issue("error", "init/value", `'${v.name}' initial value: ${bad}`, where(v)));
    if (v.comment && String(v.comment).length > MAX_COMMENT_LENGTH) out.push(issue("warning", "text/comment-length", `'${v.name}': comment is ${String(v.comment).length} characters (CCW allows ${MAX_COMMENT_LENGTH})`, where(v)));
    if (v.alias && String(v.alias).length > MAX_ALIAS_LENGTH) out.push(issue("warning", "text/alias-length", `'${v.name}': alias is longer than ${MAX_ALIAS_LENGTH} characters`, where(v)));
    if (String(v.type).toUpperCase() === "STRING" && v.stringSize != null && (v.stringSize < STRING_SIZE[0] || v.stringSize > STRING_SIZE[1])) {
      out.push(issue("error", "type/string-size", `'${v.name}': string size ${v.stringSize} is outside ${STRING_SIZE[0]}..${STRING_SIZE[1]}`, where(v)));
    }
  }
  return out;
}

// ---------------------------------------------------------------- data types
export function lintDataTypes(dataTypes, { reserved = new Set(), fbTypes = new Set() } = {}) {
  const out = [];
  const user = dataTypes.filter((d) => d.user !== false && !/^GENERIC_DEVICE/i.test(d.name));
  const known = { dataTypes, fbTypes };
  const seen = new Set();
  for (const d of user) {
    const where = { dataType: d.name };
    for (const i of checkName(d.name, { reserved, what: "data type" })) out.push({ ...i, ...where });
    if (seen.has(d.name.toUpperCase())) out.push(issue("error", "type/duplicate", `data type '${d.name}' is defined twice`, where));
    seen.add(d.name.toUpperCase());
    if (d.class === "structure" || d.fields) {
      if (!d.fields?.length) out.push(issue("error", "type/empty-struct", `structure '${d.name}' has no members`, where));
      const f = new Set();
      for (const m of d.fields ?? []) {
        for (const i of checkName(m.name, { reserved, what: `member of ${d.name}` })) out.push({ ...i, ...where });
        if (f.has(m.name.toUpperCase())) out.push(issue("error", "name/duplicate", `${d.name}.${m.name} is declared twice`, where));
        f.add(m.name.toUpperCase());
        if (m.type && !typeKnown(m.type, known)) out.push(issue("error", "type/unknown", `${d.name}.${m.name}: unknown type ${m.type}`, where));
        if (m.type && m.type.toUpperCase() === d.name.toUpperCase()) out.push(issue("error", "type/recursive", `${d.name}.${m.name} contains its own type`, where));
      }
    }
    if (d.class === "array" || d.dimensions) {
      if (d.elementType && !typeKnown(d.elementType, known)) out.push(issue("error", "type/unknown", `array '${d.name}': unknown element type ${d.elementType}`, where));
      for (const [lo, hi] of d.dimensions ?? []) if (!(Number(lo) <= Number(hi))) out.push(issue("error", "type/array-bounds", `array '${d.name}': bounds [${lo}..${hi}] are reversed`, where));
    }
  }
  return out;
}

/**
 * "Uninitialized" structure members: CCW has no initial values for structure members (and the grid cannot set
 * them for structure variables), so a member that the logic reads but never writes always holds 0/FALSE.
 */
export function lintStructUse(bundle, dataTypes) {
  const out = [];
  const structs = new Map(dataTypes.filter((d) => d.fields?.length).map((d) => [d.name.toUpperCase(), d]));
  if (!structs.size) return out;
  const vars = [
    ...bundle.globals.filter((g) => structs.has(String(g.type).toUpperCase())).map((g) => ({ name: g.name, type: g.type, pou: null })),
    ...bundle.pous.flatMap((p) => p.vars.filter((v) => structs.has(String(v.type).toUpperCase())).map((v) => ({ name: v.name, type: v.type, pou: p.name }))),
  ];
  const text = bundle.pous.map((p) => ({ pou: p.name, src: p.source.replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\/\/[^\n]*/g, " ") }));
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const v of vars) {
    const scope = text.filter((t) => !v.pou || t.pou === v.pou);
    const whole = new RegExp(`\\b${esc(v.name)}\\s*(\\[[^\\]]*\\])?\\s*:=`, "i");
    if (scope.some((t) => whole.test(t.src))) continue; // assigned as a whole (e.g. from another struct)
    for (const m of structs.get(String(v.type).toUpperCase()).fields) {
      const ref = new RegExp(`\\b${esc(v.name)}\\s*(\\[[^\\]]*\\])?\\s*\\.\\s*${esc(m.name)}\\b(\\s*:=)?`, "gi");
      let read = false, written = false;
      for (const t of scope) for (const x of t.src.matchAll(ref)) { if (x[2]) written = true; else read = true; }
      // LD coils (OTE/OTL/OTU ... "Var.Member")
      if (!written) written = scope.some((t) => new RegExp(`\\b(OTE|OTL|OTU|OTS|OTR|OTN|OTP)\\b[^\\n]*\\b${esc(v.name)}\\.${esc(m.name)}\\b`, "i").test(t.src));
      if (read && !written) out.push(issue("warning", "init/struct-member", `${v.name}.${m.name} is read but never written - CCW has no structure member initial values, so it is always 0/FALSE (set it on the first scan)`, { pou: v.pou, variable: v.name }));
    }
  }
  return out;
}

// ---------------------------------------------------------------- logic
const SIM_ONLY = /not simulated|named arguments ignored/i;

/** Compiles every POU with CCW-exact typing. Returns issues with CCW's line numbering (body line; .stf line = line + 1). */
export function lintLogic(bundle, library, dataTypes = []) {
  const structs = new Map(dataTypes.filter((d) => d.fields?.length).map((d) => [d.name.toUpperCase(), new Map(d.fields.map((f) => [f.name.toUpperCase(), f.type]))]));
  const plc = createPlc(bundle, { strict: true, libSig: library?.libSig, libFb: library?.libFb, structFields: (T) => structs.get(T) ?? null });
  const lang = new Map(bundle.pous.map((p) => [p.name, p]));
  return plc.diagnostics
    .filter((d) => !SIM_ONLY.test(d.msg) && d.pou)
    .map((d) => {
      const p = lang.get(d.pou);
      const st = p && !/#info=\s*QLD/.test(p.source);
      const at = st && d.line != null ? { line: d.line, stfLine: d.line + 1 } : {};
      const srcLine = st && d.line != null ? p.source.split(/\r?\n/)[d.line]?.trim() : undefined;
      return issue(d.level, d.level === "error" ? "logic/type" : "logic/warning", d.msg.replace(/^line \d+: /, ""), { pou: d.pou, ...at, ...(srcLine ? { source: srcLine } : {}) });
    });
}

// ---------------------------------------------------------------- HMI
/** PanelView checks on an hmi.mjs summarizeHmi() result. plcNames = Set of PLC variable names (lower case). */
export function lintHmi(summary, { plcNames } = {}) {
  const out = [];
  const { width, height } = screenSize(summary.platform?.type ?? "");
  const names = new Map();
  const numbers = new Map();
  const known = new Set(summary.tags.map((t) => t.name.toLowerCase()));
  for (const s of summary.screens) {
    if (s.kind === "screen" && s.number != null) {
      if (numbers.has(s.number)) out.push(issue("error", "hmi/screen-number", `screens '${numbers.get(s.number)}' and '${s.name}' both use number ${s.number}`, { screen: s.name }));
      numbers.set(s.number, s.name);
    }
    for (const o of s.objects ?? []) {
      const where = { screen: s.name, object: o.name };
      if (s.kind === "screen" && [o.left, o.top, o.width, o.height].every((n) => typeof n === "number")) {
        if (o.left < 0 || o.top < 0 || o.left + o.width > width || o.top + o.height > height) {
          out.push(issue("error", "hmi/off-screen", `${s.name}/${o.name}: ${o.left},${o.top} ${o.width}x${o.height} is outside the ${width}x${height} screen of ${summary.platform?.type ?? "this terminal"}`, where));
        }
      }
      if (o.name) {
        const k = o.name.toLowerCase();
        if (names.has(k) && names.get(k) !== s.name) out.push(issue("error", "hmi/duplicate-name", `object name '${o.name}' is used on screens '${names.get(k)}' and '${s.name}' - CCW validation 4002`, where));
        else if (names.has(k)) out.push(issue("error", "hmi/duplicate-name", `object name '${o.name}' is used twice on screen '${s.name}' - CCW validation 4002`, where));
        else names.set(k, s.name);
      }
      const vals = (o.states ?? []).map((x) => x.value).filter((v) => v !== undefined && v !== null && v !== "").map(String);
      const dup = vals.find((v, i) => vals.indexOf(v) !== i);
      if (dup !== undefined) out.push(issue("error", "hmi/state-values", `${s.name}/${o.name}: state value ${dup} is used twice - CCW validation 4053`, where));
      for (const [prop, tag] of Object.entries(o.tags ?? {})) {
        if (String(tag).startsWith("$")) continue;
        if (!known.has(String(tag).toLowerCase())) out.push(issue("error", "hmi/unknown-tag", `${s.name}/${o.name}: ${prop} '${tag}' is not an HMI tag`, where));
      }
    }
  }
  if (plcNames) {
    for (const t of summary.tags) {
      if (!t.address || t.controller == null) continue;
      const base = t.address.toLowerCase().split(/[.[]/)[0];
      if (!plcNames.has(base)) out.push(issue("error", "hmi/plc-address", `HMI tag '${t.name}' points at '${t.address}', which is not a PLC variable`, { tag: t.name }));
    }
  }
  return out;
}

// ---------------------------------------------------------------- whole project / one POU write
function context(bundle, library, dataTypes) {
  const fbTypes = new Set([...(library?.names ?? []), ...bundle.pous.filter((p) => p.type === "function_block").map((p) => p.name.toUpperCase())]);
  const reserved = new Set(library?.names ?? []);
  return { fbTypes, reserved, dataTypes };
}

/** Everything: names, variables, data types, struct use, ST/LD typing, and HMI when given. */
export function lintProject({ bundle, library, dataTypes = [], hmi = null }) {
  const cx = context(bundle, library, dataTypes);
  const pouNames = bundle.pous.map((p) => p.name);
  const out = [];
  const globals = bundle.globals.filter((g) => g.kind !== "system" && g.kind !== "io");
  out.push(...lintVariables(globals, { ...cx, pouNames: [] }).filter((i) => i.rule !== "name/duplicate"));
  for (const p of bundle.pous) {
    for (const i of checkName(p.name, { reserved: cx.reserved, what: "POU" })) out.push({ ...i, pou: p.name });
    out.push(...lintVariables(p.vars, { ...cx, pou: p.name, globals: bundle.globals, pouNames: pouNames.filter((n) => n !== p.name) }));
  }
  out.push(...lintDataTypes(dataTypes, cx));
  out.push(...lintStructUse(bundle, dataTypes));
  out.push(...lintLogic(bundle, library, dataTypes));
  if (hmi) out.push(...lintHmi(hmi.summary, { plcNames: hmi.plcNames }));
  return report(out);
}

/**
 * Pre-flight for ccw_write_pou: the project as it would be after the write (the POU added or replaced),
 * reporting only issues in that POU (plus name clashes it causes).
 * pou = { name, kind, language, body, variables: [{name, type, direction, initialValue, ...}], replace }
 */
export function lintPouWrite(bundle, pou, { library, dataTypes = [] } = {}) {
  const cx = context(bundle, library, dataTypes);
  const kind = pou.kind ?? "program", language = pou.language ?? "ST";
  const KW = { program: "PROGRAM", function_block: "FUNCTION_BLOCK", function: "FUNCTION" }[kind];
  const out = [];
  const exists = bundle.pous.find((p) => p.name.toUpperCase() === String(pou.name).toUpperCase());
  for (const i of checkName(pou.name, { reserved: cx.reserved, what: "POU" })) out.push({ ...i, pou: pou.name });
  if (exists && !pou.replace) out.push(issue("error", "name/duplicate", `POU '${pou.name}' already exists (pass replace:true to overwrite it)`, { pou: pou.name }));
  if (bundle.globals.some((g) => g.name.toUpperCase() === String(pou.name).toUpperCase())) out.push(issue("error", "name/pou-clash", `POU '${pou.name}' has the name of a global variable`, { pou: pou.name }));
  const vars = pou.variables ?? [];
  out.push(...lintVariables(vars, { ...cx, pou: pou.name, globals: bundle.globals, replace: true, pouNames: bundle.pous.map((p) => p.name).filter((n) => n.toUpperCase() !== String(pou.name).toUpperCase()) }));
  let source = String(pou.body);
  if (language === "LD") { if (!/#info=\s*QLD/.test(source)) source = `#info= QLD\r\nBOF\r\n${source}\r\nEOF\r\n#end_info`; }
  else if (!new RegExp(`^\\s*${KW}\\b`).test(source)) source = `${KW} ${pou.name}\r\n${source}\r\nEND_${KW}`;
  const DIR = { VarInput: "in", VarOutput: "out", Var: "local" };
  const next = { ...bundle, pous: [...bundle.pous.filter((p) => p !== exists), {
    name: pou.name, type: kind, language, order: exists?.order ?? 1e9, source,
    vars: vars.map((v) => ({ name: v.name, type: v.type, dir: DIR[v.direction ?? "Var"] ?? "local", initialValue: v.initialValue, dimensions: v.dimensions })),
  }] };
  out.push(...lintLogic(next, library, dataTypes).filter((i) => i.pou === pou.name));
  return report(out);
}

/** Pre-flight for ccw_create_variable(s): vars = [{name, type, pou?, initialValue?, stringSize?, dimensions?}] */
export function lintCreateVariables({ bundle, library, dataTypes = [] }, vars, defaultPou = null) {
  const cx = context(bundle, library, dataTypes);
  const out = [];
  const groups = new Map();
  for (const v of vars) { const p = v.pou ?? defaultPou ?? null; if (!groups.has(p)) groups.set(p, []); groups.get(p).push(v); }
  for (const [pou, list] of groups) {
    const target = pou ? bundle.pous.find((p) => p.name.toUpperCase() === pou.toUpperCase()) : null;
    if (pou && !target) { out.push(issue("error", "pou/unknown", `POU '${pou}' does not exist`, { pou })); continue; }
    out.push(...lintVariables(list, { ...cx, pou: target?.name ?? null, globals: bundle.globals, locals: target?.vars ?? [], pouNames: bundle.pous.map((p) => p.name) }));
  }
  return report(out);
}

/** Pre-flight for ccw_create_data_type: def = {kind: "struct"|"array", name, fields, type, dimensions} */
export function lintCreateDataType({ bundle, library, dataTypes = [] }, def) {
  const cx = context(bundle, library, dataTypes);
  const t = def.kind === "struct"
    ? { name: def.name, class: "structure", user: true, fields: def.fields ?? [] }
    : { name: def.name, class: "array", user: true, elementType: def.type, dimensions: def.dimensions ?? [] };
  const out = [];
  if (dataTypes.some((d) => d.name.toUpperCase() === String(def.name).toUpperCase())) out.push(issue("error", "name/duplicate", `data type '${def.name}' already exists`, { dataType: def.name }));
  if (def.kind === "array" && !def.dimensions?.length) out.push(issue("error", "type/array-bounds", `array '${def.name}' needs dimensions, e.g. [[1,10]]`, { dataType: def.name }));
  out.push(...lintDataTypes([...dataTypes, t], cx).filter((i) => i.dataType === def.name && i.rule !== "type/duplicate"));
  return report(out);
}

/** One issue as a readable line (for error messages). */
export function formatIssue(i) {
  const where = [i.pou && `${i.pou}${i.line != null ? ` line ${i.line} (.stf ${i.stfLine})` : ""}`, i.screen && `screen ${i.screen}`, i.dataType && `type ${i.dataType}`, i.tag && `tag ${i.tag}`].filter(Boolean).join(", ");
  return `${i.level} [${i.rule}]${where ? ` ${where}` : ""}: ${i.msg}${i.source ? `\n    > ${i.source}` : ""}`;
}

function report(issues) {
  const errors = issues.filter((i) => i.level === "error").length;
  return { ok: errors === 0, errors, warnings: issues.length - errors, issues };
}

// ---------------------------------------------------------------- CCW build output (ccw_build)
/**
 * Parses the text of CCW's Output window after a Micro800 build:
 *   "INPUTS(75,0): Error 0073-0000: LIMIT:invalid parameter of function or function block"
 *   "In the 1:Micro850 resource, the (Blink) name corresponds to a reserved word."
 *   "Controller(0,0): Error : Error(s) found during Build. See Output window for details."
 *   "========== Build: 0 succeeded, 1 failed, 0 up-to-date, 0 skipped =========="
 * Line numbers are CCW's: the POU body line (the .stf file line minus the PROGRAM header line).
 */
export function parseBuildOutput(text) {
  const messages = [];
  let summary = null;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    let m;
    if ((m = line.match(/^([A-Za-z_][\w]*)\((\d+),(\d+)\):\s*(Error|Warning)\s*([\d-]*)\s*:\s*(.*)$/i))) {
      const generic = /Error\(s\) found during Build/i.test(m[6]);
      messages.push({ level: m[4].toLowerCase(), pou: m[1], line: Number(m[2]), column: Number(m[3]), code: m[5] || null, msg: m[6].trim(), ...(generic ? { summary: true } : {}) });
    } else if ((m = line.match(/the \((.+?)\) name corresponds to a reserved word/i))) {
      messages.push({ level: "error", pou: null, name: m[1], code: null, msg: line, rule: "name/reserved" });
    } else if ((m = line.match(/^=+ Build: (\d+) succeeded(?: or up-to-date)?, (\d+) failed(?:, (\d+) up-to-date)?, (\d+) skipped/i))) {
      summary = { succeeded: Number(m[1]), failed: Number(m[2]), upToDate: Number(m[3] ?? 0), skipped: Number(m[4]) };
    } else if (/^(In the |.*: (error|warning)\b)/i.test(line) && !/^\w+:\s+\d+ error\(s\)/i.test(line)) {
      messages.push({ level: /warning/i.test(line) ? "warning" : "error", pou: null, code: null, msg: line });
    }
  }
  const real = messages.filter((x) => !x.summary);
  return {
    succeeded: summary ? summary.failed === 0 && summary.succeeded > 0 : null,
    summary,
    errors: real.filter((x) => x.level === "error").length,
    warnings: real.filter((x) => x.level === "warning").length,
    messages: real,
  };
}
