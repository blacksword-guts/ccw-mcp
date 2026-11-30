// IEC 61131-3 Structured Text front end for the virtual staging simulator.
// tokenize -> parse (AST) -> compile (JS closures). Isomorphic: runs in Node and in the browser.
//
// Values: BOOL = JS boolean, integers/REAL = number, TIME = number of milliseconds.
// Names are case-insensitive: every identifier is upper-cased at compile time.

export const INT_TYPES = new Set(["SINT", "INT", "DINT", "LINT", "USINT", "UINT", "UDINT", "ULINT", "BYTE", "WORD", "DWORD", "LWORD"]);
export const REAL_TYPES = new Set(["REAL", "LREAL"]);
const KEYWORDS = new Set(["IF", "THEN", "ELSIF", "ELSE", "END_IF", "CASE", "OF", "END_CASE", "FOR", "TO", "BY", "DO", "END_FOR",
  "WHILE", "END_WHILE", "REPEAT", "UNTIL", "END_REPEAT", "EXIT", "RETURN", "AND", "OR", "XOR", "NOT", "MOD", "TRUE", "FALSE"]);

export class StError extends Error {
  constructor(msg, line) { super(line ? `line ${line}: ${msg}` : msg); this.line = line; }
}

// ---------------------------------------------------------------- tokenizer
export function tokenize(src) {
  const toks = [];
  let i = 0, line = 1;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === "\n") { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === "(" && src[i + 1] === "*") {
      const j = src.indexOf("*)", i + 2);
      const end = j < 0 ? n : j + 2;
      for (let k = i; k < end; k++) if (src[k] === "\n") line++;
      i = end; continue;
    }
    if (c === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") i++; continue; }
    // TIME literal: T#1h2m3s4ms, TIME#500ms
    const tm = /^(?:T|TIME)#(-?[0-9a-z_.]+)/i.exec(src.slice(i, i + 64));
    if (tm) { toks.push({ k: "time", v: parseTime(tm[1], line), line }); i += tm[0].length; continue; }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
      const word = src.slice(i, j);
      // typed literal INT#5, REAL#1.5, BOOL#1
      if (src[j] === "#" && !/^(T|TIME)$/i.test(word)) {
        const m = /^#(-?[0-9a-fA-F_.eE+]+)/.exec(src.slice(j, j + 40));
        if (m) { toks.push({ k: "num", v: Number(m[1].replace(/_/g, "")), real: m[1].includes("."), line, typed: word.toUpperCase() }); i = j + m[0].length; continue; }
      }
      const up = word.toUpperCase();
      toks.push(KEYWORDS.has(up) ? { k: "kw", v: up, line } : { k: "id", v: word, line });
      i = j; continue;
    }
    if (/[0-9]/.test(c)) {
      const based = /^(2|8|16)#([0-9a-fA-F_]+)/.exec(src.slice(i, i + 80));
      if (based) { toks.push({ k: "num", v: parseInt(based[2].replace(/_/g, ""), Number(based[1])), real: false, line }); i += based[0].length; continue; }
      const m = /^[0-9][0-9_]*(\.[0-9_]+)?([eE][+-]?[0-9]+)?/.exec(src.slice(i, i + 80));
      // "1..5" range: don't eat the first dot
      let txt = m[0];
      if (txt.includes(".") && src[i + txt.indexOf(".") + 1] === ".") txt = txt.slice(0, txt.indexOf("."));
      toks.push({ k: "num", v: Number(txt.replace(/_/g, "")), real: /[.eE]/.test(txt), line });
      i += txt.length; continue;
    }
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      toks.push({ k: "str", v: src.slice(i + 1, j < 0 ? n : j), line });
      i = j < 0 ? n : j + 1; continue;
    }
    const two = src.slice(i, i + 2);
    if ([":=", "=>", "<=", ">=", "<>", "**", ".."].includes(two)) { toks.push({ k: "op", v: two, line }); i += 2; continue; }
    if ("(),;:+-*/=<>.[]&".includes(c)) { toks.push({ k: "op", v: c, line }); i++; continue; }
    throw new StError(`unexpected character '${c}'`, line);
  }
  toks.push({ k: "eof", v: null, line });
  return toks;
}

export function parseTime(s, line) {
  const neg = s.startsWith("-");
  const body = s.replace(/^-/, "").replace(/_/g, "").toLowerCase();
  const re = /(\d+(?:\.\d+)?)(ms|us|ns|d|h|m|s)/g;
  let ms = 0, m, used = 0;
  while ((m = re.exec(body))) {
    const v = Number(m[1]);
    ms += { d: 86400000, h: 3600000, m: 60000, s: 1000, ms: 1, us: 0.001, ns: 0.000001 }[m[2]] * v;
    used += m[0].length;
  }
  if (used !== body.length) throw new StError(`bad TIME literal T#${s}`, line);
  return Math.round(neg ? -ms : ms);
}

// ---------------------------------------------------------------- parser
export function parse(src) {
  const toks = tokenize(src);
  let p = 0;
  const peek = (o = 0) => toks[p + o];
  const next = () => toks[p++];
  const isKw = (v) => peek().k === "kw" && peek().v === v;
  const isOp = (v) => peek().k === "op" && peek().v === v;
  const expectKw = (v) => { if (!isKw(v)) throw new StError(`expected ${v}, found ${desc(peek())}`, peek().line); return next(); };
  const expectOp = (v) => { if (!isOp(v)) throw new StError(`expected '${v}', found ${desc(peek())}`, peek().line); return next(); };
  const desc = (t) => t.k === "eof" ? "end of file" : `'${t.v}'`;

  function statements(...enders) {
    const out = [];
    while (peek().k !== "eof" && !(peek().k === "kw" && enders.includes(peek().v))) {
      if (isOp(";")) { next(); continue; }
      out.push(statement());
    }
    return out;
  }

  function statement() {
    const t = peek();
    if (t.k === "kw") {
      switch (t.v) {
        case "IF": return ifStmt();
        case "CASE": return caseStmt();
        case "FOR": return forStmt();
        case "WHILE": { next(); const cond = expr(); expectKw("DO"); const body = statements("END_WHILE"); expectKw("END_WHILE"); semi(); return { t: "while", cond, body, line: t.line }; }
        case "REPEAT": { next(); const body = statements("UNTIL"); expectKw("UNTIL"); const cond = expr(); expectKw("END_REPEAT"); semi(); return { t: "repeat", cond, body, line: t.line }; }
        case "EXIT": next(); semi(); return { t: "exit", line: t.line };
        case "RETURN": next(); semi(); return { t: "return", line: t.line };
        default: throw new StError(`unexpected ${t.v}`, t.line);
      }
    }
    if (t.k !== "id") throw new StError(`unexpected ${desc(t)}`, t.line);
    if (peek(1).k === "op" && peek(1).v === "(") {
      const name = next().v;
      const args = callArgs();
      semi();
      return { t: "call", name, args, line: t.line };
    }
    const target = postfix({ t: "var", name: next().v, line: t.line });
    expectOp(":=");
    const value = expr();
    semi();
    return { t: "assign", target, value, line: t.line };
  }

  function semi() { expectOp(";"); }

  function ifStmt() {
    const line = next().line;
    const branches = [];
    let cond = expr(); expectKw("THEN");
    branches.push({ cond, body: statements("ELSIF", "ELSE", "END_IF") });
    while (isKw("ELSIF")) { next(); cond = expr(); expectKw("THEN"); branches.push({ cond, body: statements("ELSIF", "ELSE", "END_IF") }); }
    let elseBody = null;
    if (isKw("ELSE")) { next(); elseBody = statements("END_IF"); }
    expectKw("END_IF"); semi();
    return { t: "if", branches, elseBody, line };
  }

  function caseStmt() {
    const line = next().line;
    const sel = expr(); expectKw("OF");
    const cases = [];
    let elseBody = null;
    const atLabel = () => {
      // a label list is: const [.. const] {, ...} ':'  (scan ahead for ':' before ';' or ':=')
      let q = p;
      while (toks[q].k !== "eof") {
        const tk = toks[q];
        if (tk.k === "op" && tk.v === ":") return true;
        if ((tk.k === "op" && (tk.v === ";" || tk.v === ":=")) || tk.k === "kw" && tk.v !== "NOT") return false;
        q++;
      }
      return false;
    };
    while (!isKw("END_CASE") && !isKw("ELSE") && peek().k !== "eof") {
      if (!atLabel()) throw new StError(`expected a CASE label, found ${desc(peek())}`, peek().line);
      const labels = [];
      do {
        if (isOp(",")) next();
        const lo = expr();
        if (isOp("..")) { next(); labels.push({ lo, hi: expr() }); } else labels.push({ lo, hi: null });
      } while (isOp(","));
      expectOp(":");
      // body runs until the next label / ELSE / END_CASE
      const body = [];
      while (!isKw("END_CASE") && !isKw("ELSE") && peek().k !== "eof" && !atLabel()) {
        if (isOp(";")) { next(); continue; }
        body.push(statement());
      }
      cases.push({ labels, body });
    }
    if (isKw("ELSE")) { next(); elseBody = statements("END_CASE"); }
    expectKw("END_CASE"); semi();
    return { t: "case", sel, cases, elseBody, line };
  }

  function forStmt() {
    const line = next().line;
    const v = next();
    if (v.k !== "id") throw new StError("FOR needs a loop variable", line);
    expectOp(":=");
    const from = expr(); expectKw("TO"); const to = expr();
    let by = null;
    if (isKw("BY")) { next(); by = expr(); }
    expectKw("DO");
    const body = statements("END_FOR"); expectKw("END_FOR"); semi();
    return { t: "for", var: { t: "var", name: v.v, line }, from, to, by, body, line };
  }

  function callArgs() {
    expectOp("(");
    const args = [];
    while (!isOp(")")) {
      if (peek().k === "id" && peek(1).k === "op" && (peek(1).v === ":=" || peek(1).v === "=>")) {
        const name = next().v; const out = next().v === "=>";
        if (out) args.push({ name, out: true, value: postfix({ t: "var", name: next().v, line: peek().line }) });
        else args.push({ name, out: false, value: expr() });
      } else args.push({ name: null, out: false, value: expr() });
      if (isOp(",")) next(); else break;
    }
    expectOp(")");
    return args;
  }

  // precedence: OR < XOR < AND,& < = <> < < > <= >= < + - < * / MOD < ** < unary
  function expr() { return orE(); }
  function orE() { let a = xorE(); while (isKw("OR")) { const line = next().line; a = { t: "bin", op: "OR", a, b: xorE(), line }; } return a; }
  function xorE() { let a = andE(); while (isKw("XOR")) { const line = next().line; a = { t: "bin", op: "XOR", a, b: andE(), line }; } return a; }
  function andE() { let a = eqE(); while (isKw("AND") || isOp("&")) { const line = next().line; a = { t: "bin", op: "AND", a, b: eqE(), line }; } return a; }
  function eqE() { let a = relE(); while (isOp("=") || isOp("<>")) { const t = next(); a = { t: "bin", op: t.v, a, b: relE(), line: t.line }; } return a; }
  function relE() { let a = addE(); while (isOp("<") || isOp(">") || isOp("<=") || isOp(">=")) { const t = next(); a = { t: "bin", op: t.v, a, b: addE(), line: t.line }; } return a; }
  function addE() { let a = mulE(); while (isOp("+") || isOp("-")) { const t = next(); a = { t: "bin", op: t.v, a, b: mulE(), line: t.line }; } return a; }
  function mulE() { let a = powE(); while (isOp("*") || isOp("/") || isKw("MOD")) { const t = next(); a = { t: "bin", op: t.v, a, b: powE(), line: t.line }; } return a; }
  function powE() { let a = unE(); while (isOp("**")) { const t = next(); a = { t: "bin", op: "**", a, b: unE(), line: t.line }; } return a; }
  function unE() {
    if (isKw("NOT")) { const t = next(); return { t: "un", op: "NOT", a: unE(), line: t.line }; }
    if (isOp("-")) { const t = next(); return { t: "un", op: "-", a: unE(), line: t.line }; }
    if (isOp("+")) { next(); return unE(); }
    return primary();
  }
  function primary() {
    const t = next();
    if (t.k === "num") return { t: "lit", v: t.v, ty: t.typed || (t.real ? "REAL" : "ANY_INT"), line: t.line };
    if (t.k === "time") return { t: "lit", v: t.v, ty: "TIME", line: t.line };
    if (t.k === "str") return { t: "lit", v: t.v, ty: "STRING", line: t.line };
    if (t.k === "kw" && (t.v === "TRUE" || t.v === "FALSE")) return { t: "lit", v: t.v === "TRUE", ty: "BOOL", line: t.line };
    if (t.k === "op" && t.v === "(") { const e = expr(); expectOp(")"); return e; }
    if (t.k === "id") {
      if (isOp("(")) return { t: "fcall", name: t.v, args: callArgs(), line: t.line };
      return postfix({ t: "var", name: t.v, line: t.line });
    }
    throw new StError(`unexpected ${desc(t)} in expression`, t.line);
  }
  function postfix(node) {
    for (;;) {
      if (isOp(".")) { next(); const f = next(); if (f.k !== "id" && f.k !== "num") throw new StError("expected a member name after '.'", f.line); node = { t: "member", obj: node, field: String(f.v), line: f.line }; continue; }
      if (isOp("[")) { next(); const idx = [expr()]; while (isOp(",")) { next(); idx.push(expr()); } expectOp("]"); node = { t: "index", obj: node, idx, line: node.line }; continue; }
      return node;
    }
  }

  const body = statements();
  if (peek().k !== "eof") throw new StError(`unexpected ${desc(peek())}`, peek().line);
  return body;
}

/** Parses a single expression (used for LD operands such as `T#10s`, `VAR_A`, `5`). */
export function parseExpr(src) {
  const stmts = parse(`__X := ${src};`);
  return stmts[0].value;
}

// ---------------------------------------------------------------- types
export function typeClass(ty) {
  if (!ty) return "?";
  ty = ty.toUpperCase();
  if (ty === "BOOL") return "BOOL";
  if (INT_TYPES.has(ty) || ty === "ANY_INT") return "INT";
  if (REAL_TYPES.has(ty)) return "REAL";
  if (ty === "TIME") return "TIME";
  if (ty === "STRING") return "STRING";
  return ty; // FB / struct / unknown
}

const INT_RANGE = {
  SINT: [-128, 127], INT: [-32768, 32767], DINT: [-2147483648, 2147483647], LINT: [-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  USINT: [0, 255], UINT: [0, 65535], UDINT: [0, 4294967295], ULINT: [0, Number.MAX_SAFE_INTEGER],
  BYTE: [0, 255], WORD: [0, 65535], DWORD: [0, 4294967295], LWORD: [0, Number.MAX_SAFE_INTEGER],
};

/** Converts a JS value to what a variable of `ty` can hold (wrap-around like the PLC). */
export function coerce(ty, v) {
  const T = (ty || "").toUpperCase();
  if (T === "BOOL") return typeof v === "number" ? v !== 0 : !!v;
  if (INT_RANGE[T]) {
    let x = typeof v === "boolean" ? (v ? 1 : 0) : Math.trunc(Number(v) || 0);
    const [lo, hi] = INT_RANGE[T];
    if (x < lo || x > hi) { const span = hi - lo + 1; x = ((((x - lo) % span) + span) % span) + lo; }
    return x;
  }
  if (REAL_TYPES.has(T)) return T === "REAL" ? Math.fround(Number(v) || 0) : Number(v) || 0;
  if (T === "TIME") return Math.round(Number(v) || 0);
  if (T === "STRING") return String(v ?? "");
  return v;
}

export function defaultValue(ty) {
  const c = typeClass(ty);
  if (c === "BOOL") return false;
  if (c === "INT" || c === "REAL" || c === "TIME") return 0;
  if (c === "STRING") return "";
  return undefined;
}

/** Parses an initial value as written in CCW's variable grid (TRUE, 5, 1.5, T#2s). */
export function parseInitial(ty, text) {
  if (text == null || text === "") return defaultValue(ty);
  try {
    const e = parseExpr(String(text));
    const v = e.t === "lit" ? e.v : e.t === "un" && e.a.t === "lit" ? -e.a.v : defaultValue(ty);
    return coerce(ty, v);
  } catch { return defaultValue(ty); }
}

// ---------------------------------------------------------------- built-in functions
const num = (x) => (typeof x === "boolean" ? (x ? 1 : 0) : Number(x));
export const FUNCTIONS = {
  ABS: { ret: "arg", f: (a) => Math.abs(a) },
  SQRT: { ret: "REAL", f: (a) => Math.sqrt(a) },
  LN: { ret: "REAL", f: Math.log }, LOG: { ret: "REAL", f: Math.log10 }, EXP: { ret: "REAL", f: Math.exp },
  SIN: { ret: "REAL", f: Math.sin }, COS: { ret: "REAL", f: Math.cos }, TAN: { ret: "REAL", f: Math.tan },
  ASIN: { ret: "REAL", f: Math.asin }, ACOS: { ret: "REAL", f: Math.acos }, ATAN: { ret: "REAL", f: Math.atan },
  EXPT: { ret: "REAL", f: (a, b) => a ** b },
  TRUNC: { ret: "DINT", f: (a) => Math.trunc(a) },
  MIN: { ret: "arg", f: (...a) => Math.min(...a.map(num)) },
  MAX: { ret: "arg", f: (...a) => Math.max(...a.map(num)) },
  LIMIT: { ret: "arg1", f: (mn, x, mx) => Math.min(Math.max(num(x), num(mn)), num(mx)) },
  SEL: { ret: "arg1", f: (g, a, b) => (g ? b : a) },
  MUX: { ret: "arg1", f: (k, ...a) => a[Math.max(0, Math.min(a.length - 1, num(k)))] },
  MOD: { ret: "arg", f: (a, b) => (b === 0 ? 0 : a % b) },
};
// ANY_TO_xxx conversions (Micro800); REAL -> integer rounds like CCW's ANY_TO_INT? CCW truncates.
for (const t of ["BOOL", "SINT", "INT", "DINT", "LINT", "USINT", "UINT", "UDINT", "ULINT", "BYTE", "WORD", "DWORD", "LWORD", "REAL", "LREAL", "TIME"]) {
  FUNCTIONS[`ANY_TO_${t}`] = { ret: t, f: (a) => coerce(t, num(a)) };
}

// ---------------------------------------------------------------- compiler
//
// ctx = {
//   lookup(UPPERNAME) -> { kind: "local"|"global", type, fbType? } | null
//   fbInterface(FBTYPE) -> { params: Map(UPPER -> {type, dir}) } | null
//   callFb(fbTypeUpper) -> (instanceObject) => void   (resolved lazily)
//   G: globals store
//   diag(level, msg, line)
// }
// Compiled closures take (s) = the current scope store (program locals or FB instance).

export function compileBody(stmts, ctx) {
  const fns = stmts.map((s) => compileStmt(s, ctx));
  return (s) => { for (let i = 0; i < fns.length; i++) { const r = fns[i](s); if (r) return r; } return 0; };
}
// statement closures return 0 (continue), 1 (EXIT), 2 (RETURN)

function compileStmt(st, ctx) {
  switch (st.t) {
    case "assign": {
      const tgt = compileLvalue(st.target, ctx);
      const val = compileExpr(st.value, ctx);
      checkAssign(tgt.type, val.type, ctx, st.line, nameOf(st.target), st.value);
      const set = tgt.set, ty = tgt.type, get = val.f;
      return (s) => { set(s, coerce(ty, get(s))); return 0; };
    }
    case "call": return compileCall(st, ctx);
    case "if": {
      const br = st.branches.map((b) => ({ c: compileCond(b.cond, ctx), b: compileBody(b.body, ctx) }));
      const el = st.elseBody ? compileBody(st.elseBody, ctx) : null;
      return (s) => { for (const x of br) if (x.c(s)) return x.b(s); return el ? el(s) : 0; };
    }
    case "case": {
      const sel = compileExpr(st.sel, ctx).f;
      const cases = st.cases.map((c) => ({
        labels: c.labels.map((l) => ({ lo: constValue(l.lo, ctx), hi: l.hi ? constValue(l.hi, ctx) : null })),
        body: compileBody(c.body, ctx),
      }));
      const el = st.elseBody ? compileBody(st.elseBody, ctx) : null;
      return (s) => {
        const v = num(sel(s));
        for (const c of cases) for (const l of c.labels) if (l.hi === null ? v === l.lo : v >= l.lo && v <= l.hi) return c.body(s);
        return el ? el(s) : 0;
      };
    }
    case "for": {
      const v = compileLvalue(st.var, ctx);
      const from = compileExpr(st.from, ctx).f, to = compileExpr(st.to, ctx).f, by = st.by ? compileExpr(st.by, ctx).f : () => 1;
      const body = compileBody(st.body, ctx);
      return (s) => {
        const step = num(by(s)) || 1, end = num(to(s));
        let guard = 0;
        for (v.set(s, coerce(v.type, from(s))); step > 0 ? v.get(s) <= end : v.get(s) >= end; v.set(s, coerce(v.type, v.get(s) + step))) {
          const r = body(s); if (r === 1) break; if (r === 2) return 2;
          if (++guard > 100000) throw new StError("FOR loop exceeded 100000 iterations (watchdog)", st.line);
        }
        return 0;
      };
    }
    case "while": case "repeat": {
      const c = compileCond(st.cond, ctx), body = compileBody(st.body, ctx), rep = st.t === "repeat";
      return (s) => {
        let guard = 0;
        for (;;) {
          if (!rep && !c(s)) break;
          const r = body(s); if (r === 1) break; if (r === 2) return 2;
          if (rep && c(s)) break;
          if (++guard > 100000) throw new StError(`${st.t.toUpperCase()} loop exceeded 100000 iterations (watchdog)`, st.line);
        }
        return 0;
      };
    }
    case "exit": return () => 1;
    case "return": return () => 2;
  }
  throw new StError(`unsupported statement ${st.t}`, st.line);
}

const nameOf = (n) => (n.t === "var" ? n.name : n.t === "member" ? `${nameOf(n.obj)}.${n.field}` : n.t === "index" ? `${nameOf(n.obj)}[]` : "?");

// ---------------------------------------------------------------- strict typing (ctx.strict, used by src/lint.mjs)
// CCW's ST compiler wants EXACT types (calibrated against CCW 22 builds, 2026-11-30): INT := DINT, DINT := INT,
// INT + DINT, INT > DINT, REAL := INT, REAL := 1, REAL * 2, REAL > 1 and a library call with an INT where the
// signature says DINT are all build errors. Untyped integer literals adapt to any integer type they fit.
// The simulator itself stays lenient (ctx.strict unset) so imperfect programs still run.

/** Numeric value of a literal node (or -literal), else undefined. */
function litValue(node) {
  if (!node) return undefined;
  if (node.t === "lit" && typeof node.v === "number") return node.v;
  if (node.t === "un" && node.op === "-" && node.a.t === "lit" && typeof node.a.v === "number") return -node.a.v;
  return undefined;
}

/** Why `src` (expression `node`) can't go where CCW expects `dst`, or null when it can. */
export function strictMismatch(dst, src, node) {
  if (!dst || !src || dst === "?" || src === "?") return null;
  const D = dst.toUpperCase(), S = src.toUpperCase();
  if (D === S) return null;
  if (S === "ANY_INT") {
    if (typeClass(D) === "INT") {
      const v = litValue(node);
      const r = INT_RANGE[D];
      if (r && v !== undefined && (v < r[0] || v > r[1])) return `literal ${v} does not fit in ${D} (${r[0]}..${r[1]})`;
      return null;
    }
    if (typeClass(D) === "REAL") return `integer literal where ${D} is needed (write it as a REAL literal, e.g. ${litValue(node) ?? 1}.0)`;
  }
  if (D === "ANY_INT" && typeClass(S) === "INT") return null;
  if (typeClass(D) === "REAL" && typeClass(S) === "INT") return `${S} value where ${D} is needed (use ANY_TO_${D})`;
  if (typeClass(D) === "INT" && typeClass(S) === "REAL") return `${S} value where ${D} is needed (use ANY_TO_${D})`;
  if (typeClass(D) === "INT" && typeClass(S) === "INT") return `${S} value where ${D} is needed - CCW does not convert integer types implicitly (use ANY_TO_${D})`;
  return `${S} value where ${D} is needed`;
}

function checkAssign(dst, src, ctx, line, what, node) {
  if (ctx.strict) {
    const why = strictMismatch(dst, src, node);
    if (why) ctx.diag("error", `${what}: ${why}`, line);
    return;
  }
  const d = typeClass(dst), s = typeClass(src);
  if (d === "?" || s === "?" || d === s) return;
  if (d === "REAL" && s === "INT") { ctx.diag("warning", `${what}: integer value assigned to ${dst} (CCW may want a REAL literal like 1.0 or ANY_TO_REAL)`, line); return; }
  if (d === "INT" && s === "INT") return;
  ctx.diag("error", `${what}: type mismatch, ${src} assigned to ${dst}`, line);
}

function compileCond(e, ctx) {
  const c = compileExpr(e, ctx);
  const tc = typeClass(c.type);
  if (tc !== "BOOL" && tc !== "?") ctx.diag("error", `condition must be BOOL, found ${c.type}`, e.line);
  const f = c.f;
  return (s) => !!f(s);
}

function constValue(e, ctx) {
  if (e.t === "lit") return num(e.v);
  if (e.t === "un" && e.op === "-" && e.a.t === "lit") return -num(e.a.v);
  const c = compileExpr(e, ctx);
  ctx.diag("warning", "CASE label is not a literal; evaluated once at load", e.line);
  return num(c.f({}));
}

function resolveVar(node, ctx) {
  const K = node.name.toUpperCase();
  const d = ctx.lookup(K);
  if (!d) { ctx.diag("error", `unknown variable ${node.name}`, node.line); return null; }
  return { K, ...d };
}

function compileLvalue(node, ctx) {
  if (node.t === "var") {
    const d = resolveVar(node, ctx);
    if (!d) { const junk = {}; return { type: "?", get: () => junk.v, set: (s, v) => { junk.v = v; } }; }
    if (d.constant) ctx.diag("error", `${node.name} is a constant`, node.line);
    const K = d.K;
    if (d.kind === "global") { const G = ctx.G; return { type: d.type, get: () => G[K], set: (s, v) => { G[K] = v; } }; }
    return { type: d.type, get: (s) => s[K], set: (s, v) => { s[K] = v; } };
  }
  if (node.t === "member") {
    const obj = compileObj(node.obj, ctx);
    const F = node.field.toUpperCase();
    // bit access on an integer: Mask.0 (BOOL). CCW accepts it in ST and as LD contact/coil operands.
    if (typeClass(obj.type) === "INT" && /^\d+$/.test(F)) {
      const bit = Number(F), base = compileLvalue(node.obj, ctx);
      return {
        type: "BOOL",
        get: (s) => ((Number(base.get(s)) >>> bit) & 1) === 1,
        set: (s, v) => { const x = Number(base.get(s)) || 0; base.set(s, coerce(base.type, v ? x | (1 << bit) : x & ~(1 << bit))); },
      };
    }
    const ft = fieldType(obj.type, F, ctx, node);
    const og = obj.get;
    return { type: ft, get: (s) => og(s)[F], set: (s, v) => { og(s)[F] = v; } };
  }
  if (node.t === "index") {
    const arr = compileObj(node.obj, ctx);
    const idx = node.idx.map((x) => compileExpr(x, ctx).f);
    const info = ctx.arrayInfo?.(nameOf(node.obj).toUpperCase());
    const at = (s) => flatIndex(info, idx.map((f) => num(f(s))));
    const og = arr.get;
    return { type: info?.elemType ?? "?", get: (s) => og(s)[at(s)], set: (s, v) => { og(s)[at(s)] = v; } };
  }
  ctx.diag("error", "cannot assign to this expression", node.line);
  return { type: "?", get: () => 0, set: () => {} };
}

function flatIndex(info, ix) {
  if (!info) return ix[0];
  let k = 0;
  for (let d = 0; d < info.dims.length; d++) {
    const [lo, hi] = info.dims[d];
    const i = Math.min(Math.max(ix[d] ?? lo, lo), hi);
    k = k * (hi - lo + 1) + (i - lo);
  }
  return k;
}

function compileObj(node, ctx) {
  if (node.t === "var") {
    const d = resolveVar(node, ctx);
    if (!d) return { type: "?", get: () => ({}) };
    const K = d.K;
    if (d.kind === "global") { const G = ctx.G; return { type: d.fbType || d.type, get: () => G[K] }; }
    return { type: d.fbType || d.type, get: (s) => s[K] };
  }
  const lv = compileLvalue(node, ctx);
  return { type: lv.type, get: lv.get };
}

function fieldType(objType, F, ctx, node) {
  // user structures (ctx.structFields from CCW's data types; the linter passes them)
  const sf = ctx.structFields?.(String(objType).toUpperCase());
  if (sf) {
    const t = sf.get(F);
    if (!t) ctx.diag("error", `${objType} has no member ${node.field}`, node.line);
    return t ?? "?";
  }
  const itf = ctx.fbInterface(String(objType).toUpperCase());
  if (!itf) { ctx.diag("error", `${nameOf(node.obj)} is not a function block instance`, node.line); return "?"; }
  const p = itf.params.get(F);
  if (!p) { ctx.diag("error", `${objType} has no member ${node.field}`, node.line); return "?"; }
  return p.type;
}

export function compileExpr(e, ctx) {
  switch (e.t) {
    case "lit": { const v = e.v; return { type: e.ty, f: () => v }; }
    case "var": {
      const d = resolveVar(e, ctx);
      if (!d) return { type: "?", f: () => 0 };
      const K = d.K;
      if (d.kind === "global") { const G = ctx.G; return { type: d.type, f: () => G[K] }; }
      return { type: d.type, f: (s) => s[K] };
    }
    case "member": case "index": { const lv = compileLvalue(e, ctx); return { type: lv.type, f: lv.get }; }
    case "un": {
      const a = compileExpr(e.a, ctx); const f = a.f;
      if (e.op === "NOT") {
        if (typeClass(a.type) === "INT") return { type: a.type, f: (s) => ~f(s) };
        return { type: "BOOL", f: (s) => !f(s) };
      }
      return { type: a.type, f: (s) => -f(s) };
    }
    case "bin": return compileBin(e, ctx);
    case "fcall": return compileFcall(e, ctx);
  }
  throw new StError(`unsupported expression ${e.t}`, e.line);
}

function compileBin(e, ctx) {
  const A = compileExpr(e.a, ctx), B = compileExpr(e.b, ctx);
  const a = A.f, b = B.f;
  const ca = typeClass(A.type), cb = typeClass(B.type);
  const both = (c) => ca === c && cb === c;
  if (ctx.strict) strictOperands(A, B, e, ctx);
  switch (e.op) {
    case "AND": return both("INT") ? { type: A.type, f: (s) => a(s) & b(s) } : (boolCheck(ca, cb, e, ctx), { type: "BOOL", f: (s) => !!a(s) && !!b(s) });
    case "OR": return both("INT") ? { type: A.type, f: (s) => a(s) | b(s) } : (boolCheck(ca, cb, e, ctx), { type: "BOOL", f: (s) => !!a(s) || !!b(s) });
    case "XOR": return both("INT") ? { type: A.type, f: (s) => a(s) ^ b(s) } : (boolCheck(ca, cb, e, ctx), { type: "BOOL", f: (s) => !!a(s) !== !!b(s) });
    case "=": cmpCheck(ca, cb, e, ctx); return { type: "BOOL", f: (s) => num(a(s)) === num(b(s)) };
    case "<>": cmpCheck(ca, cb, e, ctx); return { type: "BOOL", f: (s) => num(a(s)) !== num(b(s)) };
    case "<": cmpCheck(ca, cb, e, ctx); return { type: "BOOL", f: (s) => a(s) < b(s) };
    case ">": cmpCheck(ca, cb, e, ctx); return { type: "BOOL", f: (s) => a(s) > b(s) };
    case "<=": cmpCheck(ca, cb, e, ctx); return { type: "BOOL", f: (s) => a(s) <= b(s) };
    case ">=": cmpCheck(ca, cb, e, ctx); return { type: "BOOL", f: (s) => a(s) >= b(s) };
  }
  // arithmetic
  let type = ca === "REAL" || cb === "REAL" ? (ca === "REAL" ? A.type : B.type)
    : ca === "TIME" || cb === "TIME" ? "TIME"
    : ca === "INT" && A.type !== "ANY_INT" ? A.type : B.type;
  if (!ctx.strict && ((ca === "REAL" && cb === "INT") || (ca === "INT" && cb === "REAL"))) {
    const lit = (e.a.t === "lit" && ca === "INT") || (e.b.t === "lit" && cb === "INT");
    ctx.diag(lit ? "warning" : "error", `mixing REAL and integer in '${e.op}' (use a REAL literal or ANY_TO_REAL)`, e.line);
  }
  if (!ctx.strict && (ca === "BOOL" || cb === "BOOL")) ctx.diag("error", `arithmetic '${e.op}' on BOOL`, e.line);
  const intDiv = typeClass(type) === "INT" || (typeClass(type) === "TIME" && ca !== "REAL" && cb !== "REAL");
  switch (e.op) {
    case "+": return { type, f: (s) => a(s) + b(s) };
    case "-": return { type, f: (s) => a(s) - b(s) };
    case "*": return { type, f: (s) => a(s) * b(s) };
    case "/": return intDiv ? { type, f: (s) => { const d = b(s); return d === 0 ? 0 : Math.trunc(a(s) / d); } } : { type, f: (s) => { const d = b(s); return d === 0 ? 0 : a(s) / d; } };
    case "MOD": return { type, f: (s) => { const d = b(s); return d === 0 ? 0 : a(s) % d; } };
    case "**": return { type: "REAL", f: (s) => a(s) ** b(s) };
  }
  throw new StError(`unsupported operator ${e.op}`, e.line);
}

/** ctx.strict: both operands of a binary operator must have the same type (literals adapt to integers). */
function strictOperands(A, B, e, ctx) {
  const ta = A.type, tb = B.type;
  if (!ta || !tb || ta === "?" || tb === "?") return;
  const ca = typeClass(ta), cb = typeClass(tb);
  const logic = ["AND", "OR", "XOR"].includes(e.op), cmp = ["=", "<>", "<", ">", "<=", ">="].includes(e.op);
  if (logic) {
    if (ca === "BOOL" && cb === "BOOL") return;
    if (ca !== "INT" || cb !== "INT") { ctx.diag("error", `'${e.op}' needs two BOOL (or two same-type integer) operands, found ${ta} and ${tb}`, e.line); return; }
  } else if (!cmp && (ca === "BOOL" || cb === "BOOL")) {
    ctx.diag("error", `arithmetic '${e.op}' on BOOL`, e.line); return;
  }
  // TIME scaled by an integer literal (T#1s * 2) is accepted
  if (!cmp && !logic && ["*", "/"].includes(e.op) && ((ca === "TIME" && tb === "ANY_INT") || (cb === "TIME" && ta === "ANY_INT"))) return;
  // the literal side adapts to the typed side; check it against that type
  const why = ta === "ANY_INT" ? strictMismatch(tb, ta, e.a) : strictMismatch(ta, tb, e.b);
  if (why) ctx.diag("error", `'${e.op}': ${ta} and ${tb} operands - ${why}`, e.line);
}

function boolCheck(ca, cb, e, ctx) {
  if (ctx.strict) return;
  if ((ca !== "BOOL" && ca !== "?") || (cb !== "BOOL" && cb !== "?")) ctx.diag("error", `'${e.op}' needs BOOL operands (found ${ca}, ${cb})`, e.line);
}
function cmpCheck(ca, cb, e, ctx) {
  if (ctx.strict) return;
  if (ca === "?" || cb === "?" || ca === cb) return;
  if ((ca === "REAL" && cb === "INT") || (ca === "INT" && cb === "REAL")) {
    const lit = e.a.t === "lit" || e.b.t === "lit";
    ctx.diag(lit ? "warning" : "error", `comparing REAL with integer in '${e.op}'`, e.line);
    return;
  }
  ctx.diag("error", `comparing ${ca} with ${cb} in '${e.op}'`, e.line);
}

function compileFcall(e, ctx) {
  const U = e.name.toUpperCase();
  const fn = FUNCTIONS[U];
  // ctx.strict + ctx.libSig: type-check against CCW's own library signature (PrjLibrary.accdb), not our guesses.
  if (ctx.strict && ctx.libSig && !U.startsWith("ANY_TO_")) {
    const sig = ctx.libSig(U);
    if (sig && sig.kind === "function") return strictFcall(e, sig, fn, ctx);
    if (!sig && !ctx.fbInterface(U)) {
      ctx.diag("error", `${e.name} is not a function in CCW's library${fn ? " (the simulator knows it, CCW does not)" : ""}`, e.line);
      e.args.forEach((a) => compileExpr(a.value, ctx));
      return { type: "?", f: () => 0 };
    }
  }
  if (!fn) {
    if (ctx.fbInterface(U)) ctx.diag("error", `${e.name} is a function block: declare an instance and call the instance`, e.line);
    else ctx.diag("error", `unknown function ${e.name}`, e.line);
    return { type: "?", f: () => 0 };
  }
  if (e.args.some((a) => a.name)) ctx.diag("warning", `${e.name}: named arguments ignored for functions; using order`, e.line);
  const args = e.args.map((a) => compileExpr(a.value, ctx));
  const fs = args.map((a) => a.f);
  const type = fn.ret === "arg" ? (args.find((a) => a.type !== "ANY_INT")?.type ?? args[0]?.type ?? "?")
    : fn.ret === "arg1" ? (args.slice(1).find((a) => a.type !== "ANY_INT")?.type ?? args[1]?.type ?? "?") : fn.ret;
  if (U === "LIMIT" && fs.length !== 3) ctx.diag("error", "LIMIT takes 3 arguments (MN, IN, MX)", e.line);
  const f = fn.f;
  if (fs.length === 1) { const a0 = fs[0]; return { type, f: (s) => f(a0(s)) }; }
  if (fs.length === 2) { const a0 = fs[0], a1 = fs[1]; return { type, f: (s) => f(a0(s), a1(s)) }; }
  if (fs.length === 3) { const a0 = fs[0], a1 = fs[1], a2 = fs[2]; return { type, f: (s) => f(a0(s), a1(s), a2(s)) }; }
  return { type, f: (s) => f(...fs.map((g) => g(s))) };
}

/** sig = { kind: "function", params: [{name, type}] (inputs, in order), ret } */
function strictFcall(e, sig, fn, ctx) {
  const args = e.args.map((a) => ({ a, c: compileExpr(a.value, ctx) }));
  const byName = new Map(sig.params.map((p, i) => [p.name.toUpperCase(), i]));
  if (args.length !== sig.params.length && !sig.variadic) {
    ctx.diag("error", `${e.name} takes ${sig.params.length} argument${sig.params.length === 1 ? "" : "s"} (${sig.params.map((p) => `${p.name}: ${p.type}`).join(", ")}), got ${args.length}`, e.line);
  }
  const bad = [];
  args.forEach(({ a, c }, i) => {
    const k = a.name ? byName.get(a.name.toUpperCase()) : i;
    const p = sig.params[k ?? -1] ?? (sig.variadic ? sig.params[sig.params.length - 1] : null);
    if (!p) { if (a.name) ctx.diag("error", `${e.name} has no parameter ${a.name}`, e.line); return; }
    const why = strictMismatch(p.type, c.type, a.value);
    if (why) bad.push(`${p.name} ${why}`);
  });
  if (bad.length) {
    const want = sig.params.map((p) => `${p.name}: ${p.type}`).join(", ");
    ctx.diag("error", `${e.name}(${want}) -> ${sig.ret}: ${bad.join("; ")} (CCW: "invalid parameter of function")`, e.line);
  }
  const fs = args.map(({ c }) => c.f);
  const f = fn?.f;
  return { type: sig.ret ?? "?", f: f ? (s) => f(...fs.map((g) => g(s))) : () => 0 };
}

function compileCall(st, ctx) {
  const K = st.name.toUpperCase();
  if (FUNCTIONS[K]) { const c = compileFcall({ t: "fcall", name: st.name, args: st.args, line: st.line }, ctx); const f = c.f; return (s) => { f(s); return 0; }; }
  const d = ctx.lookup(K);
  if (!d) { ctx.diag("error", `unknown function block instance ${st.name}`, st.line); return () => 0; }
  const fbType = (d.fbType || d.type).toUpperCase();
  const itf = ctx.fbInterface(fbType);
  if (!itf) { ctx.diag("error", `${st.name} (${d.type}) is not a function block instance`, st.line); return () => 0; }
  const getInst = d.kind === "global" ? (() => { const G = ctx.G; return () => G[K]; })() : (s) => s[K];
  const ins = [], outs = [];
  let posIdx = 0;
  const inputParams = [...itf.params.entries()].filter(([, p]) => p.dir === "in");
  for (const a of st.args) {
    let pname = a.name ? a.name.toUpperCase() : inputParams[posIdx++]?.[0];
    const p = itf.params.get(pname);
    if (!p) { ctx.diag("error", `${fbType} has no parameter ${a.name ?? "#" + posIdx}`, st.line); continue; }
    if (a.out) {
      if (p.dir !== "out") ctx.diag("error", `${fbType}.${a.name} is not an output`, st.line);
      const lv = compileLvalue(a.value, ctx);
      outs.push({ P: pname, set: lv.set, ty: lv.type });
    } else {
      if (p.dir !== "in") ctx.diag("error", `${fbType}.${a.name} is not an input`, st.line);
      const c = compileExpr(a.value, ctx);
      checkAssign(p.type, c.type, ctx, st.line, `${st.name}.${pname}`, a.value);
      ins.push({ P: pname, f: c.f, ty: p.type });
    }
  }
  const run = ctx.callFb(fbType);
  return (s) => {
    const inst = getInst(s);
    for (let i = 0; i < ins.length; i++) { const x = ins[i]; inst[x.P] = coerce(x.ty, x.f(s)); }
    run(inst);
    for (let i = 0; i < outs.length; i++) { const x = outs[i]; x.set(s, coerce(x.ty, inst[x.P])); }
    return 0;
  };
}
