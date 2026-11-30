// Virtual PanelView 800: runs the project's real HMI screens (the model the screen editor loads from CCW)
// against the virtual PLC. Isomorphic, no DOM - the browser UI draws it with hmi-editor/render.mjs.
//
//   const pv = createPanel(model, ses.plc, { fallbackAlarms, clock: () => fmtTime(plc.now) });
//   pv.screen                  current user screen
//   pv.visible(o) / pv.stateIndex(o) / pv.read(tag)
//   pv.press(o) -> { entry }   (numeric/string entry asks the UI for a value: pv.enter(o, value))
//   pv.release(o)              momentary buttons go back to their off value (after a minimum hold, in tick())
//   pv.tick()                  evaluates the alarms (call after each batch of PLC scans)
//   checkPanel(model, plc, sources) -> issues found without running anything
//
// What it models: tag reads/writes through the HMI tag database (external tag -> PLC variable by Address,
// memory tags local), Visibility Tag, momentary / maintained / multistate buttons, goto / next / prev screen,
// numeric + string entry with min/max, multistate indicators (unmatched value -> error state), bar graphs,
// gauges, embedded text variables and the alarm banner / alarm list. Not modelled: function keys, security,
// recipes, trends, update-rate delays (values are read every scan) and the 500 ms tag polling.

const lc = (s) => String(s ?? "").toLowerCase();
const truthy = (v) => v === true || /^(true|1)$/i.test(String(v ?? ""));
const hasValue = (st) => st && st.Value !== undefined && st.Value !== "";
const toNum = (v) => (typeof v === "boolean" ? Number(v) : Number(v));
// PanelView data type codes (VARIANT): BOOL 11, INT 2, DINT 3, REAL 4, STRING 8, SINT 16, USINT 17, UINT 18, UDINT 19
const VT_IEC = { 11: "BOOL", 2: "INT", 3: "DINT", 4: "REAL", 8: "STRING", 16: "SINT", 17: "USINT", 18: "UINT", 19: "UDINT" };
// warning alarms are written amber (#F0B400, ccw_hmi_write); the dump stores COLORREF numbers
const isAmber = (c) => /^#?f0b400$/i.test(String(c ?? "")) || Number(c) === 0x00b4f0;
const TYPE_CLASS = (t) => (/BOOL/i.test(t) ? "bool" : /REAL/i.test(t) ? "real" : /STRING/i.test(t) ? "string" : /TIME/i.test(t) ? "time" : "int");

export function createPanel(model, plc, opts = {}) {
  const tags = new Map();
  for (const t of model.tags ?? []) {
    const p = t.props ?? {};
    if (t.kind === "external") tags.set(lc(t.name), { kind: "external", name: t.name, address: p.Address || t.name, type: VT_IEC[p["Data Type"]] ?? null });
    else tags.set(lc(t.name), { kind: "memory", name: t.name, type: VT_IEC[p["Data Type"]] ?? null, value: p["Initial Value"] !== undefined && p["Initial Value"] !== "" ? toNum(p["Initial Value"]) : 0 });
  }
  const userScreens = (model.screens ?? []).filter((s) => s.kind === "screen").sort((a, b) => toNum(a.props["Screen Number"]) - toNum(b.props["Screen Number"]));
  const banner = (model.screens ?? []).find((s) => s.kind === "alarm banner") ?? null;
  const clock = opts.clock ?? (() => "");
  const holdMs = opts.holdMs ?? 250; // minimum time a momentary button stays on (simulated ms)
  const held = new Map();            // pressed momentary buttons -> { at, released }

  // alarms: PanelView alarm definitions, or (older cached models) the plant model's alarm tags
  const defs = (model.alarms ?? []).length
    ? model.alarms.map((a, i) => ({ id: i, trigger: a.Trigger, type: String(a["Alarm Type"] ?? "ALARM_BIT"), value: toNum(a.Value ?? 1), text: a.Message ?? "", needsAck: truthy(a.Ack), back: a["Back Color"], display: a.Display === undefined || truthy(a.Display), kind: isAmber(a["Back Color"]) || /warn/i.test(a.Message ?? "") ? "warning" : "fault", plcDirect: false }))
    : (opts.fallbackAlarms ?? []).map((a, i) => ({ id: i, trigger: a.tag, type: "ALARM_BIT", value: 1, text: a.text, needsAck: false, display: true, kind: a.warning ? "warning" : "fault", plcDirect: true }));

  const pv = {
    model, plc, tags, userScreens, banner,
    screen: userScreens[0] ?? null,
    bannerOpen: false,
    alarmLog: [],      // newest first: { id, text, kind, time, active, acked }
    lastError: null,
    writes: [],        // recent writes, newest last: { tag, address, value, time }

    /** HMI tag -> current value (undefined = no such tag / not in the PLC). */
    read(tag, plcDirect = false) {
      if (!tag) return undefined;
      if (String(tag).startsWith("$")) return sysTag(tag);
      if (plcDirect) return plc.get(tag);
      const t = tags.get(lc(tag));
      if (!t) return undefined;
      if (t.kind === "memory") return t.value;
      return plc.has(t.address.split(/[.[]/)[0]) ? plc.get(t.address) : undefined;
    },
    /** Writes through the HMI tag database, like the terminal does. Returns an error text or null. */
    write(tag, value) {
      const t = tags.get(lc(tag));
      if (!t) return (pv.lastError = `'${tag}' is not an HMI tag`);
      if (t.kind === "memory") { t.value = value; return null; }
      try {
        plc.set(t.address, value);
        pv.writes.push({ tag: t.name, address: t.address, value, time: clock() });
        if (pv.writes.length > 200) pv.writes.splice(0, pv.writes.length - 200);
        opts.onWrite?.(t, value);
        return null;
      } catch (e) { return (pv.lastError = `write ${t.name} -> ${t.address}: ${e.message}`); }
    },
    visible(o) {
      const vt = o.props["Visibility Tag"];
      if (!vt) return true;
      const v = pv.read(vt);
      return v !== undefined && v !== false && toNum(v) !== 0; // unknown tag = hidden, like a comms error
    },
    /** Index of the state a multistate object shows: the state whose Value matches its tag, else the error state. */
    stateIndex(o) {
      const st = o.states ?? [];
      if (!st.length) return 0;
      const tag = o.props["Indicator Tag"] || o.props["Read Tag"] || o.props["Write Tag"];
      const v = pv.read(tag);
      if (v !== undefined) {
        const i = st.findIndex((s) => hasValue(s) && toNum(s.Value) === toNum(v));
        if (i >= 0) return i;
      }
      return st.length - 1; // error state ("no data")
    },
    goto(number) {
      const s = userScreens.find((x) => toNum(x.props["Screen Number"]) === toNum(number));
      if (s) pv.screen = s;
      return !!s;
    },
    gotoName(name) { const s = userScreens.find((x) => lc(x.name) === lc(name)); if (s) pv.screen = s; return !!s; },
    /** Touch down on an object. Returns { entry } when the UI must ask for a value. */
    press(o) {
      const p = o.props, t = o.type, wt = p["Write Tag"];
      const vals = (o.states ?? []).filter(hasValue).map((s) => toNum(s.Value));
      switch (true) {
        case t === "MomentaryPushButton": pv.write(wt, vals[1] ?? 1); held.set(o, { at: plc.now, released: false }); return {};
        case t === "MaintainedPushButton": {
          const on = vals[1] ?? 1, off = vals[0] ?? 0;
          pv.write(wt, toNum(pv.read(wt)) === on ? off : on); return {};
        }
        case t === "MultistatePushButton": {
          if (!vals.length) return {};
          const cur = toNum(pv.read(p["Indicator Tag"] || wt));
          const i = vals.indexOf(cur);
          pv.write(wt, vals[(i + 1) % vals.length]); return {};
        }
        case t === "GotoScreen": pv.goto(p.Screen); return {};
        case t === "NextScreen" || t === "PrevScreen": {
          const i = userScreens.indexOf(pv.screen), n = userScreens.length;
          if (n) pv.screen = userScreens[(i + (t === "NextScreen" ? 1 : n - 1)) % n];
          return {};
        }
        case /^(NumericEntry|StringEntry)$/.test(t): {
          const numeric = t === "NumericEntry";
          return { entry: { numeric, tag: wt, current: pv.read(p["Indicator Tag"] || wt), min: numeric ? toNum(p["Minimum Value"] ?? -Infinity) : null, max: numeric ? toNum(p["Maximum Value"] ?? Infinity) : null, decimals: toNum(p["Number of Decimal Places"] ?? 0) } };
        }
        case t === "NumericIncrDecr": {
          const step = toNum(p["Increment Value"] ?? p.Increment ?? 1) || 1;
          pv.write(wt, clampNum(toNum(pv.read(wt) ?? 0) + step, p)); return {};
        }
        case t === "Ack" || t === "AckAll": pv.ackAll(); return {};
        case t === "ClearAllAlarms": pv.alarmLog.length = 0; return {};
        case t === "Close" || t === "OK" || t === "Clear": pv.bannerOpen = false; return {};
        default: return {};
      }
    },
    release(o) {
      // the terminal keeps a momentary button on for a minimum hold time, so the PLC always sees the press
      const h = held.get(o);
      if (h) { h.released = true; settleHeld(); }
    },
    /** Value typed on the keypad. Returns an error text (out of range, not a number) or null. */
    enter(o, raw) {
      const p = o.props;
      if (o.type === "StringEntry") return pv.write(p["Write Tag"], String(raw));
      const v = Number(String(raw).trim());
      if (!Number.isFinite(v) || String(raw).trim() === "") return "not a number";
      const min = p["Minimum Value"], max = p["Maximum Value"];
      if (min !== undefined && min !== "" && v < toNum(min)) return `below the minimum ${min}`;
      if (max !== undefined && max !== "" && v > toNum(max)) return `above the maximum ${max}`;
      return pv.write(p["Write Tag"], v);
    },
    ackAll() { for (const a of pv.alarmLog) if (a.active) a.acked = true; },
    activeAlarms() { return pv.alarmLog.filter((a) => a.active); },
    /** Alarm evaluation; call after the PLC has scanned. */
    tick() {
      settleHeld();
      for (const d of defs) {
        const v = pv.read(d.trigger, d.plcDirect);
        let on;
        if (typeof v === "boolean") on = v;
        else if (v === undefined) on = false;
        else if (/BIT/i.test(d.type)) on = d.value <= 1 ? toNum(v) !== 0 : ((toNum(v) >> d.value) & 1) === 1; // approximation for integer triggers
        else on = toNum(v) === d.value;
        const cur = pv.alarmLog.find((a) => a.id === d.id && a.active);
        if (on && !cur) {
          pv.alarmLog.unshift({ id: d.id, text: d.text, kind: d.kind, back: d.back, time: clock(), active: true, acked: false });
          if (d.display && banner) pv.bannerOpen = true;
          if (pv.alarmLog.length > 200) pv.alarmLog.length = 200;
        } else if (!on && cur) cur.active = false;
      }
    },
    alarmRows() { return pv.alarmLog.map((a) => ({ ...a })); },
    reset() {
      for (const t of tags.values()) if (t.kind === "memory") t.value = 0;
      held.clear(); pv.alarmLog.length = 0; pv.bannerOpen = false; pv.writes.length = 0; pv.screen = userScreens[0] ?? null;
    },
  };

  function settleHeld() {
    for (const [o, h] of held) {
      if (!h.released || plc.now - h.at < holdMs) continue;
      held.delete(o);
      const vals = (o.states ?? []).filter(hasValue).map((x) => toNum(x.Value));
      pv.write(o.props["Write Tag"], vals[0] ?? 0);
    }
  }
  function clampNum(v, p) {
    const min = p["Minimum Value"], max = p["Maximum Value"];
    if (min !== undefined && min !== "") v = Math.max(v, toNum(min));
    if (max !== undefined && max !== "") v = Math.min(v, toNum(max));
    return v;
  }
  function sysTag(tag) {
    const k = lc(tag);
    if (k === "$sysalarmmsg") return pv.alarmLog.find((a) => a.active)?.text ?? "";
    if (k === "$syscurrentscreen") return toNum(pv.screen?.props["Screen Number"]);
    return undefined;
  }
  return pv;
}

/** Tags an object binds, as [property, tag] (object props and child states). */
export function objectBindings(o) {
  const out = [];
  for (const [k, v] of Object.entries(o.props ?? {})) if (/tag$/i.test(k) && v) out.push([k, v]);
  (o.states ?? []).forEach((st, i) => { for (const [k, v] of Object.entries(st)) if (/tag$/i.test(k) && v) out.push([`state ${i} ${k}`, v]); });
  for (const m of String(o.props?.Text ?? "").matchAll(/\/\*[A-Z]:\d+\s+([^\s*]+)/g)) out.push(["Text", m[1]]);
  return out;
}

/**
 * Static checks of the HMI against the PLC program - no simulation needed:
 *  - external HMI tags whose Address is not a PLC global, or whose data type class differs
 *  - screen objects bound to tags the HMI does not define
 *  - buttons/entries writing a tag the PLC program never reads (the press would do nothing)
 *  - multistate objects whose states share a Value, GotoScreen to a screen that doesn't exist
 * sources = PLC program text (all POUs), used for the "never read" check.
 */
export function checkPanel(model, plc, sources = "") {
  const issues = [];
  const add = (level, where, msg) => issues.push({ level, where, msg });
  const hmiTags = new Map((model.tags ?? []).map((t) => [lc(t.name), t]));
  for (const t of model.tags ?? []) {
    if (t.kind !== "external") continue;
    const addr = t.props?.Address || t.name, base = addr.split(/[.[]/)[0];
    if (!plc.has(base)) { add("error", `tag ${t.name}`, `address '${addr}' is not a PLC global variable`); continue; }
    const hv = VT_IEC[t.props?.["Data Type"]], pt = plc.typeOf(base);
    if (hv && pt && !addr.includes(".") && !addr.includes("[") && TYPE_CLASS(hv) !== TYPE_CLASS(pt)) add("warning", `tag ${t.name}`, `HMI data type ${hv} but the PLC variable is ${pt}`);
  }
  const numbers = new Set((model.screens ?? []).filter((s) => s.kind === "screen").map((s) => toNum(s.props["Screen Number"])));
  const words = new Set((String(sources).match(/[A-Za-z_]\w*/g) ?? []).map(lc));
  for (const s of model.screens ?? []) {
    for (const o of s.objects ?? []) {
      const where = `${s.name} / ${o.props.Name ?? o.type}`;
      for (const [prop, tag] of objectBindings(o)) {
        if (String(tag).startsWith("$")) continue;
        if (!hmiTags.has(lc(tag))) add("error", where, `${prop} '${tag}' is not an HMI tag`);
      }
      const wt = o.props["Write Tag"];
      if (wt && hmiTags.get(lc(wt))?.kind === "external" && sources) {
        const addr = hmiTags.get(lc(wt)).props?.Address || wt;
        const base = lc(addr.split(/[.[]/)[0]);
        // the name appears in the logic at least once outside the variable list -> assume it's used
        if (!words.has(base)) add("warning", where, `writes '${addr}', which no PLC program uses - pressing it does nothing`);
      }
      const vals = (o.states ?? []).filter(hasValue).map((x) => toNum(x.Value));
      if (new Set(vals).size !== vals.length) add("error", where, `states share a Value (${vals.join(", ")})`);
      if (o.type === "GotoScreen" && o.props.Screen !== undefined && o.props.Screen !== "" && !numbers.has(toNum(o.props.Screen))) add("error", where, `goes to screen ${o.props.Screen}, which does not exist`);
    }
  }
  return issues;
}
