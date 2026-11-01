// Parser for CCW POU source files (.stf). LD POUs use the "QLD" text format:
//
//   (*rung comment*)
//   SOR  [0,1] (**) (**)  XIC  [1,0] (*Var*) (*Alias*)  FB  [2,0] (*TON*) (*Inst*) ( (*IN:IN*)(**) (**) , (*PT:PT*)(*T#10s*) (**) ; (*Q:Q*)(**) (**) )
//    BST  XIC ...  NXB  XIC ...  BND
//   EOR [5,0]
//
// ST POUs are plain IEC text wrapped in PROGRAM/FUNCTION_BLOCK ... END_*.

export function parseStf(text) {
  const header = (text.match(/^\s*(PROGRAM|FUNCTION_BLOCK|FUNCTION)\s+(\w+)/) || []);
  const info = (text.match(/#info=\s*(\w+)/) || [])[1] || null;
  const out = { kind: header[1] || null, name: header[2] || null, format: info === "QLD" ? "LD" : "ST" };
  if (out.format !== "LD") {
    out.body = text
      .replace(/^\s*(PROGRAM|FUNCTION_BLOCK|FUNCTION)\s+\w+[^\n]*\n/, "")
      .replace(/\n?\s*END_(PROGRAM|FUNCTION_BLOCK|FUNCTION)\s*$/, "");
    return out;
  }
  const bof = text.indexOf("\nBOF");
  const eof = text.lastIndexOf("\nEOF");
  const body = text.slice(bof >= 0 ? bof + 4 : 0, eof >= 0 ? eof : text.length);
  out.rungs = parseRungs(tokenize(body));
  return out;
}

function tokenize(s) {
  const toks = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "(" && s[i + 1] === "*") {
      const j = s.indexOf("*)", i + 2);
      const end = j < 0 ? s.length : j;
      toks.push({ t: "c", v: s.slice(i + 2, end) });
      i = end + 2;
      continue;
    }
    if (c === "[") {
      const j = s.indexOf("]", i);
      toks.push({ t: "pos", v: s.slice(i + 1, j).split(",").map(Number) });
      i = j + 1;
      continue;
    }
    if ("(),;".includes(c)) { toks.push({ t: c }); i++; continue; }
    let j = i;
    while (j < s.length && !/[\s()\[\],;]/.test(s[j])) j++;
    toks.push({ t: "w", v: s.slice(i, j) });
    i = j;
  }
  return toks;
}

function parseRungs(toks) {
  const rungs = [];
  let pendingComment = null;
  let rung = null;
  let i = 0;
  const peek = () => toks[i];
  const comments = () => { const r = []; while (peek() && peek().t === "c") r.push(toks[i++].v); return r; };
  while (i < toks.length) {
    const tk = toks[i++];
    if (!rung) {
      if (tk.t === "c") pendingComment = tk.v;
      else if (tk.t === "w" && tk.v === "SOR") {
        const pos = peek()?.t === "pos" ? toks[i++].v : null;
        const [label] = comments();
        rung = { number: rungs.length + 1, comment: pendingComment || null, label: label || null, row: pos?.[1] ?? null, elements: [] };
        pendingComment = null;
      }
      continue;
    }
    if (tk.t !== "w") continue;
    const op = tk.v;
    if (op === "EOR") {
      if (peek()?.t === "pos") i++;
      rungs.push(rung);
      rung = null;
      continue;
    }
    if (op === "BST" || op === "NXB" || op === "BND") { rung.elements.push({ op }); continue; }
    const pos = peek()?.t === "pos" ? toks[i++].v : null;
    if (op === "FB") {
      const [block, instance] = comments();
      const el = { op: "FB", block, instance: instance || null, pos, inputs: [], outputs: [] };
      if (peek()?.t === "(") {
        i++;
        let side = el.inputs;
        while (i < toks.length && peek().t !== ")") {
          const t2 = toks[i];
          if (t2.t === ";") { side = el.outputs; i++; continue; }
          if (t2.t === ",") { i++; continue; }
          if (t2.t === "c") {
            const [pin, operand, alias] = comments();
            side.push({ pin: (pin || "").split(":")[0], operand: operand || null, alias: alias || null });
            continue;
          }
          i++;
        }
        i++; // ")"
      }
      rung.elements.push(el);
      continue;
    }
    const [operand, alias] = comments();
    rung.elements.push({ op, operand: operand || null, alias: alias || null, pos });
  }
  return rungs;
}

const OP_TEXT = { XIC: "XIC", XIO: "XIO", OTE: "OTE", OTS: "OTL", OTR: "OTU" };

/** Renders one rung as RSLogix-style neutral text, e.g. `XIC(A) BST XIC(B) NXB XIO(C) BND OTE(D)`. */
export function rungToText(rung) {
  const name = (operand, alias) => (alias ? `${operand}{${alias}}` : operand);
  return rung.elements.map((e) => {
    if (["BST", "NXB", "BND"].includes(e.op)) return e.op;
    if (e.op === "FB") {
      const ins = e.inputs.filter((p) => p.operand).map((p) => `${p.pin}:=${name(p.operand, p.alias)}`);
      const outs = e.outputs.filter((p) => p.operand).map((p) => `${p.pin}=>${name(p.operand, p.alias)}`);
      const label = e.instance && !/^\d+$/.test(e.instance) ? `${e.block}:${e.instance}` : e.block;
      return `[${label}(${[...ins, ...outs].join(", ")})]`;
    }
    return `${OP_TEXT[e.op] ?? e.op}(${name(e.operand ?? "", e.alias)})`;
  }).join(" ");
}

/** Every operand reference inside a parsed POU, for cross-referencing. */
export function* references(parsed) {
  if (parsed.format !== "LD") return;
  for (const r of parsed.rungs) {
    for (const e of r.elements) {
      if (e.op === "FB") {
        if (e.instance && !/^\d+$/.test(e.instance)) yield { rung: r.number, usage: `FB instance (${e.block})`, name: e.instance };
        for (const p of e.inputs) if (p.operand) yield { rung: r.number, usage: `${e.block}.${p.pin} input`, name: p.operand, alias: p.alias };
        for (const p of e.outputs) if (p.operand) yield { rung: r.number, usage: `${e.block}.${p.pin} output (write)`, name: p.operand, alias: p.alias };
      } else if (e.operand) {
        const write = ["OTE", "OTS", "OTR", "OTN", "OTP"].includes(e.op);
        yield { rung: r.number, usage: `${OP_TEXT[e.op] ?? e.op}${write ? " (write)" : ""}`, name: e.operand, alias: e.alias };
      }
    }
  }
}
