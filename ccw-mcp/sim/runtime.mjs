// Virtual Micro800: runs a CCW project's POUs (ST + LD) scan by scan. Isomorphic (Node + browser).
//
//   const plc = createPlc(bundle, { scanMs: 10 });   // bundle from sim/project.mjs (loadBundle)
//   plc.scan();  plc.get("VAR_Sys_OK");  plc.set("_IO_EM_DI_00", true);  plc.diagnostics
//
// Programs run in CCW program order every scan. Physical I/O variables (_IO_...) are plain globals:
// a plant model writes inputs before the scan and reads outputs after it.

import { parse, parseExpr, compileBody, compileExpr, coerce, defaultValue, parseInitial, typeClass, FUNCTIONS, StError } from "./st.mjs";
import { parseStf } from "../src/ladder.mjs";

// ---------------------------------------------------------------- library function blocks
const P = (dir, type) => ({ dir, type });
export const LIBRARY = {
  TON: {
    params: { IN: P("in", "BOOL"), PT: P("in", "TIME"), Q: P("out", "BOOL"), ET: P("out", "TIME") },
    run(i, plc) {
      if (!i.IN) { i.Q = false; i.ET = 0; i._t0 = null; return; }
      if (i._t0 == null) i._t0 = plc.now;
      const el = plc.now - i._t0;
      i.Q = el >= i.PT; i.ET = Math.min(el, Math.max(0, i.PT));
    },
  },
  TOF: {
    params: { IN: P("in", "BOOL"), PT: P("in", "TIME"), Q: P("out", "BOOL"), ET: P("out", "TIME") },
    run(i, plc) {
      if (i.IN) { i.Q = true; i.ET = 0; i._t0 = null; return; }
      if (!i.Q) { i.ET = 0; return; }
      if (i._t0 == null) i._t0 = plc.now;
      const el = plc.now - i._t0;
      i.ET = Math.min(el, i.PT); if (el >= i.PT) i.Q = false;
    },
  },
  TP: {
    params: { IN: P("in", "BOOL"), PT: P("in", "TIME"), Q: P("out", "BOOL"), ET: P("out", "TIME") },
    run(i, plc) {
      if (i._t0 == null && i.IN && !i._m) i._t0 = plc.now;
      i._m = i.IN;
      if (i._t0 != null) {
        const el = plc.now - i._t0;
        if (el >= i.PT) { i.Q = false; i.ET = i.PT; if (!i.IN) { i._t0 = null; i.ET = 0; } } else { i.Q = true; i.ET = el; }
      } else { i.Q = false; i.ET = 0; }
    },
  },
  RTO: { // retentive on-delay (Micro800 RTO: IN, PT, RESET -> Q, ET)
    params: { IN: P("in", "BOOL"), PT: P("in", "TIME"), RESET: P("in", "BOOL"), Q: P("out", "BOOL"), ET: P("out", "TIME") },
    run(i, plc) {
      if (i.RESET) { i._acc = 0; i.Q = false; i.ET = 0; i._last = null; return; }
      if (i.IN) { if (i._last != null) i._acc = (i._acc || 0) + (plc.now - i._last); i._last = plc.now; } else i._last = null;
      i.ET = Math.min(i._acc || 0, i.PT); i.Q = (i._acc || 0) >= i.PT;
    },
  },
  R_TRIG: { params: { CLK: P("in", "BOOL"), Q: P("out", "BOOL") }, run(i) { i.Q = i.CLK && !i._m; i._m = i.CLK; } },
  F_TRIG: { params: { CLK: P("in", "BOOL"), Q: P("out", "BOOL") }, run(i) { i.Q = !i.CLK && !!i._m; i._m = i.CLK; } },
  SR: { params: { SET1: P("in", "BOOL"), RESET: P("in", "BOOL"), Q1: P("out", "BOOL") }, run(i) { i.Q1 = i.SET1 || (i.Q1 && !i.RESET); } },
  RS: { params: { SET: P("in", "BOOL"), RESET1: P("in", "BOOL"), Q1: P("out", "BOOL") }, run(i) { i.Q1 = !i.RESET1 && (i.SET || i.Q1); } },
  CTU: {
    params: { CU: P("in", "BOOL"), RESET: P("in", "BOOL"), PV: P("in", "DINT"), Q: P("out", "BOOL"), CV: P("out", "DINT") },
    run(i) { if (i.RESET) i.CV = 0; else if (i.CU && !i._m) i.CV++; i._m = i.CU; i.Q = i.CV >= i.PV; },
  },
  CTD: {
    params: { CD: P("in", "BOOL"), LOAD: P("in", "BOOL"), PV: P("in", "DINT"), Q: P("out", "BOOL"), CV: P("out", "DINT") },
    run(i) { if (i.LOAD) i.CV = i.PV; else if (i.CD && !i._m) i.CV--; i._m = i.CD; i.Q = i.CV <= 0; },
  },
};
for (const [k, v] of Object.entries(LIBRARY)) v.map = new Map(Object.entries(v.params).map(([n, p]) => [n, p])), v.name = k;

const SYSTEM_VARS = { __SYSVA_FIRST_SCAN: "BOOL", __SYSVA_SCAN_COUNTER: "UDINT", __SYSVA_TCYCYCTIME: "TIME", __SYSVA_TCYCURRENT: "TIME" };

// ---------------------------------------------------------------- PLC
export function createPlc(bundle, opts = {}) {
  const scanMs = opts.scanMs ?? 10;
  const diagnostics = [];
  const diagSeen = new Set();
  let where = "";
  const diag = (level, msg, line) => {
    const key = `${where}|${line}|${msg}`;
    if (diagSeen.has(key)) return;
    diagSeen.add(key);
    diagnostics.push({ level, pou: where || null, line: line ?? null, msg });
  };

  // --- declarations
  const G = {};
  const gdecl = new Map();
  for (const v of bundle.globals) {
    if (v.kind === "system") continue;
    const K = v.name.toUpperCase();
    gdecl.set(K, { name: v.name, type: v.type, kind: v.kind, retain: !!v.retain, initialValue: v.initialValue, dimensions: v.dimensions, comment: v.comment, constant: v.access === "Read" && v.kind === "variable" && /CONST/i.test(v.attribute || "") });
  }
  for (const [n, t] of Object.entries(SYSTEM_VARS)) if (!gdecl.has(n)) gdecl.set(n, { name: n, type: t, kind: "system", retain: false });

  // user FB / function interfaces
  const userFbs = new Map();
  for (const p of bundle.pous) {
    if (p.type !== "function_block") continue;
    const params = new Map();
    for (const v of p.vars) params.set(v.name.toUpperCase(), { dir: v.dir, type: v.type, name: v.name, initialValue: v.initialValue, dimensions: v.dimensions });
    userFbs.set(p.name.toUpperCase(), { pou: p, params, run: null, compiling: false });
  }
  // opts.libFb(T) -> { params: Map } from CCW's library tables (lint): wins over our simulated LIBRARY.
  const fbInterface = (T) => {
    if (!T) return null;
    T = T.toUpperCase();
    const lib = opts.libFb?.(T);
    if (lib) return lib;
    if (LIBRARY[T]) return { params: LIBRARY[T].map };
    const u = userFbs.get(T);
    return u ? { params: u.params } : null;
  };
  const isFbType = (t) => !!fbInterface(String(t || "").toUpperCase());

  const plc = {
    now: 0, scanCount: 0, scanMs, G, diagnostics, fault: null,
    name: bundle.name, bundle,
  };

  function newInstance(T) {
    T = T.toUpperCase();
    const inst = { __type: T };
    if (LIBRARY[T]) { for (const [n, p] of LIBRARY[T].map) inst[n] = defaultValue(p.type); return inst; }
    const u = userFbs.get(T);
    if (!u) return inst;
    for (const [n, p] of u.params) inst[n] = initOf(p.type, p.initialValue, p.dimensions);
    return inst;
  }
  function initOf(type, initialValue, dimensions) {
    if (isFbType(type)) return newInstance(type);
    if (dimensions && dimensions.length) {
      const n = dimensions.reduce((a, [lo, hi]) => a * (hi - lo + 1), 1);
      return Array.from({ length: n }, () => parseInitial(type, initialValue));
    }
    return parseInitial(type, initialValue);
  }

  function callFb(T) {
    T = T.toUpperCase();
    if (LIBRARY[T]) { const run = LIBRARY[T].run; return (inst) => run(inst, plc); }
    const u = userFbs.get(T);
    if (!u) return () => {};
    return (inst) => {
      if (!u.run) compileUserFb(u);
      u.run(inst);
    };
  }

  const arrayInfoFor = (declOf) => (K) => {
    const d = declOf(K);
    return d && d.dimensions && d.dimensions.length ? { dims: d.dimensions, elemType: d.type } : null;
  };

  function makeCtx(localDecl) {
    const lookup = (K) => {
      const l = localDecl.get(K);
      if (l) return { kind: "local", type: l.type, fbType: isFbType(l.type) ? l.type : null, constant: false };
      const g = gdecl.get(K);
      if (g) return { kind: "global", type: g.type, fbType: isFbType(g.type) ? g.type : null, constant: !!g.constant };
      return null;
    };
    return {
      lookup, fbInterface, callFb, G, diag,
      arrayInfo: arrayInfoFor((K) => localDecl.get(K) || gdecl.get(K)),
      strict: !!opts.strict, libSig: opts.libSig, // CCW-exact type checks (src/lint.mjs)
      structFields: opts.structFields, // (TYPE) -> Map(MEMBER -> type) for user structures (lint)
    };
  }

  function compileUserFb(u) {
    if (u.compiling) { u.run = () => {}; return; }
    u.compiling = true;
    const saved = where;
    where = u.pou.name;
    const local = new Map([...u.params].map(([k, p]) => [k, { type: p.type, dimensions: p.dimensions }]));
    u.run = compileSource(u.pou, makeCtx(local)) || (() => {});
    where = saved;
    u.compiling = false;
  }

  function compileSource(pou, ctx) {
    let parsed;
    try { parsed = parseStf(pou.source); } catch (e) { diag("error", `cannot read source: ${e.message}`); return null; }
    if (parsed.format === "LD") return compileLadder(parsed.rungs, ctx);
    try {
      const stmts = parse(parsed.body);
      const body = compileBody(stmts, ctx);
      return (s) => { body(s); };
    } catch (e) {
      diag("error", e instanceof StError ? e.message : `compile: ${e.message}`, e.line);
      return null;
    }
  }

  // --- ladder
  const LD_OPS = {
    "=": (v) => v.every((x, k) => k === 0 || x === v[k - 1]),
    "<>": (v) => v[0] !== v[1],
    "<": (v) => v.every((x, k) => k === 0 || v[k - 1] < x),
    ">": (v) => v.every((x, k) => k === 0 || v[k - 1] > x),
    "<=": (v) => v.every((x, k) => k === 0 || v[k - 1] <= x),
    ">=": (v) => v.every((x, k) => k === 0 || v[k - 1] >= x),
    "+": (v) => v.reduce((a, b) => a + b, 0),
    "-": (v) => v[0] - v[1],
    "*": (v) => v.reduce((a, b) => a * b, 1),
    "/": (v) => (v[1] === 0 ? 0 : v[0] / v[1]),
    "1 GAIN": (v) => v[0], MOVE: (v) => v[0], MOV: (v) => v[0],
    AND: (v) => v.every(Boolean), OR: (v) => v.some(Boolean), XOR: (v) => !!v[0] !== !!v[1], NOT: (v) => !v[0],
  };
  for (const [k, f] of Object.entries(FUNCTIONS)) if (!LD_OPS[k]) LD_OPS[k] = (v) => f.f(...v);

  function compileLadder(rungs, ctx) {
    const operand = (txt, rung) => {
      try { return compileExpr(parseExpr(txt), ctx); } catch (e) { diag("error", `rung ${rung}: bad operand '${txt}': ${e.message}`); return { type: "?", f: () => 0 }; }
    };
    const lvalue = (txt, rung) => {
      const c = operand(txt, rung);
      try {
        const node = parseExpr(txt);
        if (node.t === "var") {
          const K = node.name.toUpperCase(), d = ctx.lookup(K);
          if (d?.kind === "global") return (s, v) => { G[K] = coerce(d.type, v); };
          if (d) return (s, v) => { s[K] = coerce(d.type, v); };
        }
        if (node.t === "member") {
          const obj = compileExpr(node.obj, ctx); const F = node.field.toUpperCase();
          return (s, v) => { obj.f(s)[F] = v; };
        }
      } catch { /* reported above */ }
      void c;
      return () => {};
    };
    const compiled = rungs.map((r) => {
      const ops = [];
      for (const el of r.elements) {
        switch (el.op) {
          case "BST": ops.push({ k: "bst" }); break;
          case "NXB": ops.push({ k: "nxb" }); break;
          case "BND": ops.push({ k: "bnd" }); break;
          case "XIC": case "XIO": {
            const c = operand(el.operand, r.number);
            if (typeClass(c.type) !== "BOOL" && c.type !== "?") diag("error", `rung ${r.number}: contact ${el.operand} is ${c.type}, not BOOL`);
            const f = c.f, inv = el.op === "XIO";
            ops.push({ k: "fn", f: (s, pw) => pw && (inv ? !f(s) : !!f(s)) });
            break;
          }
          case "OTE": case "OTS": case "OTR": case "OTN": {
            const set = lvalue(el.operand, r.number), op = el.op;
            ops.push({ k: "fn", f: (s, pw) => { if (op === "OTE") set(s, pw); else if (op === "OTN") set(s, !pw); else if (pw) set(s, op === "OTS"); return pw; } });
            break;
          }
          case "FB": ops.push({ k: "fn", f: compileLdBlock(el, r.number, ctx, operand, lvalue) }); break;
          default: diag("warning", `rung ${r.number}: element ${el.op} not simulated (treated as a closed wire)`);
        }
      }
      return ops;
    });
    return (s) => {
      for (const ops of compiled) {
        let pw = true;
        const stack = [];
        for (const o of ops) {
          if (o.k === "fn") pw = o.f(s, pw);
          else if (o.k === "bst") { stack.push({ entry: pw, acc: false }); }
          else if (o.k === "nxb") { const fr = stack[stack.length - 1]; if (fr) { fr.acc = fr.acc || pw; pw = fr.entry; } }
          else { const fr = stack.pop(); if (fr) pw = fr.acc || pw; }
        }
      }
    };
  }

  function compileLdBlock(el, rung, ctx, operand, lvalue) {
    const B = String(el.block || "").toUpperCase();
    const ins = el.inputs.map((p) => ({ pin: p.pin.toUpperCase(), f: p.operand ? operand(p.operand, rung).f : null }));
    const outs = el.outputs.map((p) => ({ pin: p.pin.toUpperCase(), set: p.operand ? lvalue(p.operand, rung) : null }));
    const hasEn = ins.some((p) => p.pin === "EN");
    const itf = fbInterface(B);
    if (itf && el.instance && !/^\d+$/.test(el.instance)) {
      const d = ctx.lookup(el.instance.toUpperCase());
      if (!d) diag("error", `rung ${rung}: unknown instance ${el.instance}`);
      const K = el.instance.toUpperCase();
      const getInst = d?.kind === "global" ? () => G[K] : (s) => s[K];
      const run = callFb(B);
      return (s, pw) => {
        if (hasEn && !pw) return false;
        const inst = getInst(s);
        if (!inst) return false;
        for (const p of ins) if (p.pin !== "EN") inst[p.pin] = p.f ? p.f(s) : pw;
        run(inst);
        let out = hasEn ? true : pw;
        let first = true;
        for (const o of outs) {
          if (o.pin === "ENO") { out = true; continue; }
          if (o.set) o.set(s, inst[o.pin]);
          else if (first) { out = !!inst[o.pin]; first = false; }
        }
        return out;
      };
    }
    const op = LD_OPS[B];
    if (!op) { diag("error", `rung ${rung}: block ${el.block} is not simulated`); return (s, pw) => pw; }
    return (s, pw) => {
      if (hasEn && !pw) return false;
      const vals = [];
      let powerIn = false;
      for (const p of ins) { if (p.pin === "EN") continue; if (p.f) vals.push(p.f(s)); else { vals.push(pw); powerIn = true; } }
      const r = op(vals);
      let out = hasEn || powerIn ? !!pw : pw;
      let used = false;
      for (const o of outs) {
        if (o.pin === "ENO") continue;
        if (o.set) o.set(s, r);
        else if (!used) { out = hasEn ? !!r || (typeof r !== "boolean" && pw) : powerIn ? !!r : pw && !!r; used = true; }
      }
      return out;
    };
  }

  // --- programs
  const programs = [];
  for (const p of [...bundle.pous].filter((x) => x.type === "program").sort((a, b) => a.order - b.order)) {
    where = p.name;
    const local = new Map(p.vars.map((v) => [v.name.toUpperCase(), { type: v.type, dimensions: v.dimensions, initialValue: v.initialValue, name: v.name }]));
    const run = compileSource(p, makeCtx(local));
    programs.push({ name: p.name, language: p.language, local, run, store: {}, enabled: true, ms: 0 });
  }
  // make sure every user FB is compiled (for diagnostics) even if never called
  for (const u of userFbs.values()) if (!u.run) compileUserFb(u);
  where = "";
  // unknown types
  for (const [K, d] of gdecl) {
    const c = typeClass(d.type);
    if (!["BOOL", "INT", "REAL", "TIME", "STRING"].includes(c) && !isFbType(d.type)) diag("warning", `global ${d.name}: type ${d.type} not simulated`);
    void K;
  }

  function initialize(keepRetain) {
    for (const [K, d] of gdecl) {
      if (keepRetain && d.retain && K in G) continue;
      G[K] = initOf(d.type, d.initialValue, d.dimensions);
    }
    for (const pr of programs) {
      const st = {};
      for (const [K, v] of pr.local) st[K] = initOf(v.type, v.initialValue, v.dimensions);
      pr.store = st;
    }
    plc.now = 0; plc.scanCount = 0; plc.fault = null;
  }
  initialize(false);

  plc.programs = programs;
  plc.reset = (mode = "cold") => initialize(mode === "power");
  plc.scan = () => {
    if (plc.fault) return false;
    plc.now += scanMs;
    G.__SYSVA_FIRST_SCAN = plc.scanCount === 0;
    G.__SYSVA_SCAN_COUNTER = plc.scanCount;
    G.__SYSVA_TCYCYCTIME = scanMs;
    for (const pr of programs) {
      if (!pr.run || !pr.enabled) continue;
      try { pr.run(pr.store); } catch (e) {
        plc.fault = { pou: pr.name, msg: e.message, at: plc.now };
        return false;
      }
    }
    plc.scanCount++;
    return true;
  };
  const declOf = (name) => gdecl.get(String(name).toUpperCase());
  plc.has = (name) => gdecl.has(String(name).toUpperCase());
  plc.get = (name) => {
    const s = String(name);
    const dot = s.indexOf(".");
    if (dot > 0) {
      const [a, ...rest] = s.split(".");
      // Program.local or instance.member
      const pr = programs.find((p) => p.name.toUpperCase() === a.toUpperCase());
      let o = pr ? pr.store : G[a.toUpperCase()];
      for (const f of rest) o = o?.[f.toUpperCase()];
      return o;
    }
    return G[s.toUpperCase()];
  };
  plc.set = (name, v) => {
    const d = declOf(name);
    if (!d) throw new Error(`unknown global ${name}`);
    G[String(name).toUpperCase()] = coerce(d.type, v);
  };
  plc.typeOf = (name) => declOf(name)?.type ?? null;
  plc.globals = () => [...gdecl.values()].filter((d) => d.kind !== "system").map((d) => ({ name: d.name, type: d.type, kind: d.kind, retain: d.retain, comment: d.comment ?? null }));
  plc.locals = (pou) => {
    const pr = programs.find((p) => p.name.toUpperCase() === String(pou).toUpperCase());
    return pr ? [...pr.local.values()].map((v) => ({ name: v.name, type: v.type })) : [];
  };
  return plc;
}
