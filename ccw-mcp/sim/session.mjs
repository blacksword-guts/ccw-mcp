// A simulation session = virtual PLC + plant model + event log + trends. Isomorphic.
//
//   const ses = createSession(bundle, pickPlant(bundle));   // plant from sim/plants/index.mjs
//   ses.advance(60_000);            // run one simulated minute (6000 scans at 10 ms)
//   ses.events / ses.trend / ses.plc.get("VAR_Mode")

import { createPlc } from "./runtime.mjs";

export function createSession(bundle, plantModule, opts = {}) {
  const scanMs = opts.scanMs ?? 10;
  const plc = createPlc(bundle, { scanMs });
  const plant = plantModule.createPlant(opts.plant);
  const meta = plantModule.meta;
  const events = [];
  const trend = [];
  const maxEvents = opts.maxEvents ?? 2000;
  const maxTrend = opts.maxTrend ?? 7200;
  const prev = new Map();
  let nextSample = 0;

  const ses = {
    plc, plant, meta, events, trend, scanMs,
    autoOperator: null,
    missingTags: [],
    forces: new Map(), // UPPERCASE tag -> value, like forcing I/O in CCW
    force(tag, value) {
      const K = String(tag).toUpperCase();
      if (value === null || value === undefined) { ses.forces.delete(K); ses.log("info", `Force removed: ${tag}`); return; }
      const v = typeof value === "boolean" ? value : Number(value);
      ses.forces.set(K, v); ses.log("info", `Forced ${tag} = ${v}`);
    },
    log(kind, text) {
      events.push({ t: plc.now, kind, text });
      if (events.length > maxEvents) events.splice(0, events.length - maxEvents);
    },
    /** One-shot HMI command (the PLC's HMI program clears it after the scan, like a PanelView momentary). */
    press(tag) { plc.set(tag, true); },
    advance(ms) {
      const n = Math.max(1, Math.round(ms / scanMs));
      for (let i = 0; i < n; i++) {
        if (plc.fault) break;
        plant.step(plc.G, scanMs);
        for (const [k, v] of ses.forces) plc.G[k] = v; // forced inputs override the plant
        if (ses.autoOperator) ses.autoOperator.step(ses);
        plc.scan();
        for (const [k, v] of ses.forces) plc.G[k] = v; // forced outputs override the program
        watch();
        if (plc.now >= nextSample) { sample(); nextSample = plc.now + 1000; }
      }
      if (plc.fault && !prev.get("__fault")) { prev.set("__fault", true); ses.log("fault", `PLC FAULT in ${plc.fault.pou}: ${plc.fault.msg}`); }
    },
    reset(mode = "cold") {
      plc.reset(mode); plant.reset(); ses.forces.clear(); events.length = 0; trend.length = 0; prev.clear(); nextSample = 0;
      ses.log("info", mode === "power" ? "Power cycle (retained CFG_ values kept)" : "Cold start (all variables to initial values)");
    },
  };

  // tags the plant / UI expect but the project doesn't have (e.g. renamed variables)
  const expected = [...Object.keys(meta.steps), ...(meta.modes ? [meta.modes.tag] : []), ...meta.alarms.map((a) => a.tag), ...meta.io.map((x) => x.tag),
    ...meta.setpoints.map((x) => x.tag), ...meta.commands.map((x) => x.tag), ...meta.manual.map((x) => x.tag)];
  ses.missingTags = [...new Set(expected)].filter((t) => !plc.has(t));

  const stepName = (tag, v) => meta.steps[tag]?.names?.[v] ?? `step ${v}`;
  function watch() {
    for (const tag of Object.keys(meta.steps)) {
      const v = plc.get(tag);
      if (v !== undefined && prev.get(tag) !== v) {
        if (prev.has(tag)) ses.log("step", `${meta.steps[tag].label}: ${stepName(tag, prev.get(tag))} → ${stepName(tag, v)}`);
        prev.set(tag, v);
      }
    }
    const m = meta.modes ? plc.get(meta.modes.tag) : undefined;
    if (m !== undefined && prev.get("__mode") !== m) {
      if (prev.has("__mode")) ses.log("mode", `Mode: ${meta.modes.names[m] ?? m}`);
      prev.set("__mode", m);
    }
    for (const a of meta.alarms) {
      const v = !!plc.get(a.tag);
      if (prev.get(a.tag) !== v) {
        if (prev.has(a.tag) || v) ses.log(v ? (a.warning ? "warning" : "alarm") : "clear", v ? a.text : `cleared: ${a.text}`);
        prev.set(a.tag, v);
      }
    }
  }
  function sample() {
    const row = { t: plc.now };
    for (const tr of meta.trends) row[tr.tag] = tr.plant ? (plant.s?.[tr.plant] ?? plc.get(tr.tag)) : plc.get(tr.tag);
    for (const tr of meta.trends) row[tr.tag] = Number(row[tr.tag]) || 0;
    trend.push(row);
    if (trend.length > maxTrend) trend.splice(0, trend.length - maxTrend);
  }

  if (plc.diagnostics.some((d) => d.level === "error")) ses.log("warning", `${plc.diagnostics.filter((d) => d.level === "error").length} program error(s) - see Program check`);
  ses.log("info", `Loaded ${bundle.name}: ${bundle.pous.length} POUs, ${bundle.globals.length} globals`);
  return ses;
}

export function fmtTime(ms) {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return (h ? `${h}:${String(m).padStart(2, "0")}` : `${m}`) + `:${String(r).padStart(2, "0")}`;
}
