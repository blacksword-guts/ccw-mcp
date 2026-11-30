// Virtual staging UI: runs the CCW project on the virtual PLC in the browser and draws the plant.
import { createSession, fmtTime } from "/sim/session.mjs";
import { pickPlant } from "/sim/plants/index.mjs";
import { scenariosFor } from "/sim/scenarios.mjs";
import { createPanel, checkPanel } from "/sim/hmi.mjs";
import { renderObject } from "/hmi-editor/render.mjs";
import { colorToCss } from "/hmi-editor/model.mjs";

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v; else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else if (v !== false && v != null) e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k.nodeType ? k : document.createTextNode(String(k)));
  return e;
};
const cls = (node, name, on) => node && node.classList.toggle(name, !!on);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

let bundle, plantModule, meta, ses, stamp = 0, SCENARIOS = [];
// A static snapshot (npm run sim:export) embeds the project; otherwise the local server serves it.
const STATIC = document.getElementById("bundle-data");
let speed = 1, lastTs = null, tab = "events";
let lastSlow = 0, lastPanel = 0, shownEvents = -1;

// ------------------------------------------------------------------ load
async function load(first) {
  const data = STATIC ? JSON.parse(STATIC.textContent) : await (await fetch("/api/project")).json();
  if (data.error) throw new Error(data.error);
  bundle = data;
  plantModule = pickPlant(bundle);
  meta = plantModule.meta;
  SCENARIOS = scenariosFor(plantModule);
  const oldFaults = ses?.plant.faults;
  const oldCfg = ses?.plant.cfg;
  ses = createSession(bundle, plantModule, { plant: oldCfg ? { ...oldCfg } : undefined });
  if (oldFaults) Object.assign(ses.plant.faults, oldFaults);
  if (!STATIC) stamp = (await (await fetch("/api/stamp")).json()).stamp;
  $("reloadDot").classList.add("hidden");
  $("projName").textContent = bundle.name;
  document.title = `Virtual staging · ${bundle.name}`;
  $("projSub").textContent = (STATIC ? `Snapshot exported ${bundle.exportedAt ?? bundle.loadedAt} · ` : "") + `${bundle.pous.filter((p) => p.type === "program").length} programs, ${bundle.pous.filter((p) => p.type !== "program").length} FBs, ${bundle.globals.length} globals · plant model: ${meta.title} · ${bundle.solutionPath}`;
  buildStatic();
  if (first) await loadHmi().catch((e) => pvNote(`Could not read the PanelView screens: ${e.message}`, "err"));
  else buildPanel();
  if (!first) ses.log("info", "Project reloaded from disk");
}

// ------------------------------------------------------------------ PanelView (real screens)
// The project's own PanelView screens (read from CCW by the screen editor / "Read from CCW"), drawn with the
// editor's renderer and wired to the virtual PLC through the HMI tag database by sim/hmi.mjs.
const HMI_STATIC = document.getElementById("hmi-data");
let hmi = null, pv = null, pvShownId = null, pvDown = null, pvScale = 1;
const pvEls = new Map(), pvHtml = new Map();
const TOUCH = /PushButton|^(GotoScreen|NextScreen|PrevScreen|NumericEntry|StringEntry|NumericIncrDecr|Ack|AckAll|ClearAllAlarms|Clear|Close|OK)$/;
const touchable = (o) => TOUCH.test(o.type) && !/^(false|0)$/i.test(String(o.props["Enable Touch"] ?? "True"));
let pvImages = {}; // snapshot: built-in images inlined as data URLs
const pvImg = (name) => (STATIC ? pvImages[name] ?? "" : `/api/image?name=${encodeURIComponent(name)}`);

function pvNote(text, kind = "") {
  const n = $("pvNote");
  n.innerHTML = text; n.className = `pvnote ${kind}`; cls(n, "hidden", !text);
}
async function loadHmi() {
  if (STATIC) {
    const d = HMI_STATIC ? JSON.parse(HMI_STATIC.textContent) : { hasHmi: false, model: null };
    pvImages = d.images ?? {};
    hmi = d;
  } else hmi = await (await fetch("/api/hmi")).json();
  if (hmi.error) throw new Error(hmi.error);
  buildPanel();
}
function buildPanel() {
  pvEls.clear(); pvHtml.clear(); pvShownId = null; pvDown = null;
  $("pvScreen").replaceChildren(); $("pvBanner").replaceChildren();
  cls($("pvLoad"), "hidden", !!STATIC);
  const m = hmi?.model;
  if (!m) {
    pv = null;
    cls($("pvBody"), "hidden", true); cls($("pvScreenSel"), "hidden", true);
    pvNote(hmi && !hmi.hasHmi ? "This solution has no PanelView project." : STATIC ? "This snapshot was exported without PanelView screens."
      : "The screens have not been read from CCW yet. Close the solution in CCW, then press <b>Read from CCW</b> (about 15-30 s the first time).");
    return;
  }
  pv = createPanel(m, ses.plc, { fallbackAlarms: meta.alarms, clock: () => fmtTime(ses.plc.now) });
  cls($("pvBody"), "hidden", !$("pvShow").checked); cls($("pvScreenSel"), "hidden", false);
  $("pvScreenSel").replaceChildren(...pv.userScreens.map((s) => el("option", { value: s.name }, `${s.props["Screen Number"]} · ${s.name}`)));
  $("pvSub").textContent = `${m.platform.type} ${m.platform.width}×${m.platform.height} · ${pv.userScreens.length} screens · read from CCW ${new Date(m.loadedAt).toLocaleString()}`;
  const notes = [];
  if (hmi.stale) notes.push("The HMI file changed after these screens were read - press <b>Read from CCW</b> to get the current version.");
  if (!(m.alarms ?? []).length) notes.push("No PanelView alarm list in this copy (read before alarms were captured) - the banner uses the PLC alarm tags instead.");
  pvNote(notes.join(" "), notes.length ? "warn" : "");
  const issues = checkPanel(m, ses.plc, bundle.pous.map((p) => p.source).join("\n"));
  cls($("pvIssuesBox"), "hidden", !issues.length);
  const errs = issues.filter((i) => i.level === "error").length;
  $("pvIssuesSum").textContent = `Panel check: ${errs} error(s), ${issues.length - errs} warning(s) - bindings, PLC addresses, button targets, state values`;
  $("pvIssues").tBodies[0].innerHTML = issues.map((i) => `<tr class="${i.level}"><td class="lvl">${i.level}</td><td>${esc(i.where)}</td><td>${esc(i.msg)}</td></tr>`).join("");
  renderPanel();
}
function pvCtx() {
  return { imgUrl: pvImg, stateIndex: (o) => pv.stateIndex(o), value: (t) => pv.read(t), alarms: pv.alarmRows() };
}
function pvFit() {
  const m = hmi.model, wrap = $("pvWrap");
  const avail = Math.max(200, $("pvPanel").clientWidth - 48);
  pvScale = Math.min(1, avail / m.platform.width);
  wrap.style.width = `${m.platform.width * pvScale}px`; wrap.style.height = `${m.platform.height * pvScale}px`;
  for (const id of ["pvScreen", "pvBanner"]) $(id).style.transform = `scale(${pvScale})`;
}
function syncObjects(layer, objects, ctx, prefix) {
  for (const o of objects) {
    const key = prefix + o.id;
    let node = pvEls.get(key);
    if (!node) {
      const p = o.props;
      node = el("div", { class: `obj${touchable(o) ? " touch" : ""}`, "data-id": o.id, title: `${p.Name ?? ""} (${o.type})` });
      node.style.cssText = `left:${Number(p.Left) || 0}px;top:${Number(p.Top) || 0}px;width:${Math.max(1, Number(p.Width) || 0)}px;height:${Math.max(1, Number(p.Height) || 0)}px`;
      layer.append(node); pvEls.set(key, node);
    }
    const vis = pv.visible(o);
    node.style.display = vis ? "" : "none";
    if (!vis) continue;
    const html = renderObject(o, ctx);
    if (pvHtml.get(key) !== html) { node.innerHTML = html; pvHtml.set(key, html); }
    cls(node, "down", pvDown === o);
  }
}
function renderPanel() {
  if (!pv || !$("pvShow").checked) return;
  const s = pv.screen, scr = $("pvScreen"), m = hmi.model;
  if (!s) return;
  if (pvShownId !== s.id) {
    pvShownId = s.id;
    for (const k of [...pvEls.keys()]) if (!k.startsWith("b:")) { pvEls.get(k).remove(); pvEls.delete(k); pvHtml.delete(k); }
    scr.style.width = `${m.platform.width}px`; scr.style.height = `${m.platform.height}px`;
    scr.style.background = colorToCss(s.props["Background Color"] ?? 16316664);
    $("pvScreenSel").value = s.name;
    pvFit();
  }
  const ctx = pvCtx();
  syncObjects(scr, s.objects, ctx, "s:");
  // alarm banner: PanelView pops it up over the screen when a displayed alarm triggers
  const b = pv.banner, bl = $("pvBanner");
  cls(bl, "hidden", !(b && pv.bannerOpen));
  if (b && pv.bannerOpen) {
    const p = b.props;
    bl.style.cssText = `left:${(Number(p.Left) || 0) * pvScale}px;top:${(Number(p.Top) || 0) * pvScale}px;width:${Number(p.Width) || 400}px;height:${Number(p.Height) || 200}px;transform:scale(${pvScale});background:${bannerColor(p)}`;
    syncObjects(bl, b.objects, ctx, "b:");
  }
}
function bannerColor(p) {
  const a = pv.activeAlarms()[0];
  if (/^(true|1)$/i.test(String(p["Use Alarm Colors"] ?? "")) && a) return a.back !== undefined && a.back !== "" ? colorToCss(a.back) : a.kind === "warning" ? "#f0b400" : "#d20000";
  return colorToCss(p["Background Color"] ?? 16316664);
}
function pvObjFromEvent(e) {
  const node = e.target.closest?.(".obj");
  if (!node || !pv) return null;
  const inBanner = !!node.closest("#pvBanner");
  const list = inBanner ? pv.banner?.objects ?? [] : pv.screen?.objects ?? [];
  return list.find((o) => o.id === node.dataset.id) ?? null;
}
function pvPress(e) {
  const o = pvObjFromEvent(e);
  if (!o || !touchable(o)) return;
  e.preventDefault();
  pvDown = o;
  const r = pv.press(o);
  const name = o.props.Name ?? o.type;
  if (!/Goto|Next|Prev|Entry/.test(o.type)) ses.log("info", `PanelView ${pv.screen?.name}: ${name} pressed${o.props["Write Tag"] ? ` (${o.props["Write Tag"]})` : ""}`);
  if (r.entry) openKeypad(o, r.entry);
  if (pv.lastError) { ses.log("warning", `PanelView: ${pv.lastError}`); pv.lastError = null; }
  renderPanel();
}
function pvRelease() {
  if (!pvDown) return;
  pv.release(pvDown); pvDown = null; renderPanel();
}
function openKeypad(o, entry) {
  pvDown = null;
  const d = $("pvKeypad");
  $("kpTitle").textContent = `${o.props.Name ?? o.type} → ${entry.tag}`;
  $("kpInput").value = entry.current ?? "";
  $("kpRange").textContent = entry.numeric ? `Range ${Number.isFinite(entry.min) ? entry.min : "−∞"} … ${Number.isFinite(entry.max) ? entry.max : "∞"}` : "Text";
  $("kpErr").textContent = "";
  d.onclose = null;
  $("kpOk").onclick = (ev) => {
    const err = pv.enter(o, $("kpInput").value);
    if (err) { ev.preventDefault(); $("kpErr").textContent = err; return; }
    ses.log("info", `PanelView ${pv.screen?.name}: ${o.props.Name ?? o.type} entered ${$("kpInput").value} → ${entry.tag}`);
  };
  d.showModal(); $("kpInput").select();
}
$("pvWrap").addEventListener("pointerdown", pvPress);
window.addEventListener("pointerup", pvRelease);
window.addEventListener("pointercancel", pvRelease);
window.addEventListener("resize", () => { if (pv) { pvFit(); renderPanel(); } });
$("pvScreenSel").addEventListener("change", (e) => { pv?.gotoName(e.target.value); renderPanel(); });
$("pvShow").addEventListener("change", (e) => { cls($("pvBody"), "hidden", !e.target.checked || !pv); if (e.target.checked && pv) { pvShownId = null; renderPanel(); } });
$("pvLoad").addEventListener("click", async () => {
  const b = $("pvLoad");
  b.disabled = true; b.textContent = "Reading from CCW…";
  pvNote("Reading the PanelView project through CCW's API (instant if unchanged, else about 15-30 s). The solution must be closed in CCW.");
  try {
    const r = await (await fetch("/api/hmi/load", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
    if (r.error) throw new Error(r.error);
    hmi = r; buildPanel(); ses.log("info", "PanelView screens read from CCW");
  } catch (e) {
    pvNote(`Read from CCW failed: ${esc(e.message)}${/open/i.test(e.message) ? " - close the solution in CCW (File → Close Solution) and try again." : ""}`, "err");
  } finally { b.disabled = false; b.textContent = "Read from CCW"; }
});

// ------------------------------------------------------------------ static UI
function buildStatic() {
  // modes
  const mb = $("modeBtns"); mb.replaceChildren();
  cls(mb, "hidden", !meta.modes);
  if (meta.modes) for (const [v, name] of Object.entries(meta.modes.names)) mb.append(el("button", { "data-mode": v, onclick: () => ses.plc.set(meta.modes.request, Number(v)) }, name));
  // sequence cards
  const sc = $("seqCards"); sc.replaceChildren();
  for (const [tag, s] of Object.entries(meta.steps)) {
    sc.append(el("div", { class: "card", id: `card-${tag}` },
      el("div", { class: "head" }, el("span", {}, s.label), el("span", { class: "mono", id: `et-${tag}` }, "")),
      el("div", { class: "step", id: `step-${tag}` }, "–"),
      el("div", { class: "bar" }, el("i", { id: `bar-${tag}` }))));
  }
  // commands
  const cb = $("cmdBtns"); cb.replaceChildren();
  for (const c of meta.commands) cb.append(el("button", { onclick: () => { ses.press(c.tag); ses.log("info", `HMI: ${c.label}`); } }, c.label));
  // plant buttons (ACK, E-stop ...): meta.buttons = [{ id, label, title, style, press(plant), on(plant) }]
  const pb = $("plantBtns"); pb.replaceChildren();
  for (const b of meta.buttons ?? []) pb.append(el("button", { id: `pb-${b.id}`, class: b.style ?? "", title: b.title ?? "", onclick: () => { const msg = b.press(ses.plant); ses.log("info", msg || b.label); } }, b.label));
  cls($("autoOpLabel"), "hidden", !plantModule.createAutoOperator);
  // process drawing: plantModule.drawing = { svg, render(ses, root, { speed, realMs }) }
  const pp = $("procPanel");
  cls(pp, "hidden", !plantModule.drawing);
  pp.innerHTML = plantModule.drawing?.svg ?? "";
  // manual toggles
  const man = $("manBtns"); man.replaceChildren();
  cls($("manualBox"), "hidden", !meta.manual.length);
  for (const m of meta.manual) man.append(el("button", { "data-tag": m.tag, onclick: (e) => { const v = !ses.plc.get(m.tag); ses.plc.set(m.tag, v); cls(e.currentTarget, "on", v); } }, m.label));
  // faults
  const fl = $("faultList"); fl.replaceChildren();
  cls($("faultPanel"), "hidden", !meta.faults.length);
  let grp = null;
  for (const f of meta.faults) {
    if (f.group !== grp) { grp = f.group; fl.append(el("div", { class: "grp" }, grp)); }
    const cb2 = el("input", { type: "checkbox", onchange: (e) => { ses.plant.faults[f.id] = e.target.checked; cls(e.target.parentNode, "on", e.target.checked); ses.log(e.target.checked ? "warning" : "info", `${e.target.checked ? "Fault injected" : "Fault removed"}: ${f.label}`); } });
    cb2.checked = !!ses.plant.faults[f.id];
    fl.append(el("label", { class: cb2.checked ? "on" : "" }, cb2, f.label));
  }
  // I/O table
  const io = $("ioTable").tBodies[0]; io.replaceChildren();
  for (const p of meta.io) {
    const exists = ses.plc.has(p.tag);
    const fcb = el("input", { type: "checkbox", title: "Force this point", onchange: (e) => {
      const cur = ses.plc.get(p.tag);
      if (!e.target.checked) ses.force(p.tag, null);
      else if (!p.analog) ses.force(p.tag, !cur);
      else editInline($(`iov-${p.tag}`), cur, (v) => ses.force(p.tag, v), () => { e.target.checked = false; });
    } });
    io.append(el("tr", { id: `io-${p.tag}` }, el("td", { class: "mono" }, p.point), el("td", { class: "mono" }, p.tag + (exists ? "" : " (missing)")), el("td", {}, p.label), el("td", { class: "v", id: `iov-${p.tag}` }, ""), el("td", {}, fcb)));
  }
  // setpoints
  const sp = $("spGrid"); sp.replaceChildren();
  for (const s of meta.setpoints) {
    if (!ses.plc.has(s.tag)) continue;
    const inp = el("input", { type: "number", step: "any", id: `sp-${s.tag}`, onchange: (e) => {
      const v = Number(e.target.value);
      ses.plc.set(s.tag, s.unit === "time" ? v * 1000 : v);
      ses.log("info", `HMI: ${s.label} = ${v}${s.unit === "time" ? " s" : " " + s.unit}`);
    } });
    sp.append(el("label", { title: s.tag }, `${s.label}${s.unit === "time" ? " (s)" : s.unit ? ` (${s.unit})` : ""}`, inp));
  }
  // trend legend
  $("trendLegend").replaceChildren(...meta.trends.map((t, i) => el("span", {}, el("i", { style: `background:${TREND_COLORS[i % TREND_COLORS.length]}` }), `${t.label} (0-${t.max})`)));
  // scenarios
  const sl = $("scenarioList"); sl.replaceChildren();
  for (const s of SCENARIOS) {
    const res = el("div", { class: "res", id: `scn-${s.id}` });
    sl.append(el("div", { class: "scn" }, el("div", { class: "h" }, el("b", {}, s.title), el("span", { class: "muted mono" }, s.id), el("button", { onclick: () => runScenario(s) }, "Run")), res));
  }
  buildCheck();
  shownEvents = -1;
}

function buildCheck() {
  const b = $("checkBox"); b.replaceChildren();
  const d = ses.plc.diagnostics;
  b.append(el("h3", {}, `Program check (simulator's compiler, not CCW's): ${d.filter((x) => x.level === "error").length} errors, ${d.filter((x) => x.level === "warning").length} warnings`));
  if (!d.length) b.append(el("div", { class: "muted" }, "Every name resolves and every type matches. Still Build in CCW - its checks are the real ones."));
  for (const x of d) b.append(el("div", { class: `diag ${x.level} mono` }, `${x.level.toUpperCase()}  ${x.pou ?? ""}${x.line ? ":" + x.line : ""}  ${x.msg}`));
  if (ses.missingTags.length) b.append(el("div", { class: "diag warning" }, `Tags the plant model expects but the project lacks: ${ses.missingTags.join(", ")}`));
  b.append(el("h3", {}, "Scan order"));
  b.append(el("div", { class: "mono" }, ses.plc.programs.map((p, i) => `${i + 1}. ${p.name} (${p.language})`).join("   ")));
  if (bundle.pous.some((p) => p.type !== "program")) b.append(el("div", { class: "mono muted" }, "Function blocks: " + bundle.pous.filter((p) => p.type !== "program").map((p) => p.name).join(", ")));
  // plant model settings: plantModule.config = [{ key, label, options?: [[value, text]] }], plantModule.assumptions = text
  const conf = plantModule.config ?? [];
  b.append(el("h3", {}, `Plant model: ${meta.title}${conf.length ? " (edit to match the real machine)" : ""}`));
  const pc = el("div", { class: "plantcfg" });
  for (const c of conf) {
    const set = (v) => { ses.plant.cfg[c.key] = v; ses.log("info", `Plant: ${c.label} = ${v}`); };
    const input = c.options
      ? el("select", { onchange: (e) => set(e.target.value) }, ...c.options.map(([v, t]) => el("option", { value: v }, t)))
      : el("input", { type: "number", step: "any", value: ses.plant.cfg[c.key], onchange: (e) => set(Number(e.target.value)) });
    if (c.options) input.value = ses.plant.cfg[c.key];
    pc.append(el("label", {}, c.label, input));
  }
  if (conf.length) b.append(pc);
  if (plantModule.assumptions) b.append(el("p", { class: "muted" }, plantModule.assumptions));
  if (!plantModule.drawing && !meta.faults.length) b.append(el("p", { class: "muted" }, "No machine model for this project: inputs only change when you force them in the I/O tab. See docs/plant-models.md to write one."));
}

// ------------------------------------------------------------------ controls
for (const b of document.querySelectorAll(".speed button[data-speed]")) b.addEventListener("click", () => setSpeed(Number(b.dataset.speed)));
function setSpeed(v) { speed = v; for (const b of document.querySelectorAll(".speed button[data-speed]")) cls(b, "on", Number(b.dataset.speed) === v); }
setSpeed(1);
$("btnStep").addEventListener("click", () => { setSpeed(0); ses.advance(ses.scanMs); pv?.tick(); });
$("btnCold").addEventListener("click", () => { ses.reset("cold"); pv?.reset(); syncInputs(); });
$("btnPower").addEventListener("click", () => { ses.reset("power"); pv?.reset(); syncInputs(); });
$("btnReload").addEventListener("click", () => load(false).catch(showError));
if (STATIC) $("btnReload").classList.add("hidden");
$("autoOp").addEventListener("change", (e) => { ses.autoOperator = e.target.checked && plantModule.createAutoOperator ? plantModule.createAutoOperator() : null; ses.log("info", `Auto operator ${e.target.checked ? "on" : "off"}`); });
for (const b of document.querySelectorAll("#tabNav button")) b.addEventListener("click", () => {
  tab = b.dataset.tab;
  for (const x of document.querySelectorAll("#tabNav button")) cls(x, "on", x === b);
  for (const t of document.querySelectorAll(".tab")) cls(t, "on", t.id === `tab-${tab}`);
  if (tab === "setpoints") syncInputs();
  if (tab === "events") shownEvents = -1;
});
$("varSearch").addEventListener("input", () => renderVars(true));
$("runAll").addEventListener("click", async () => { for (const s of SCENARIOS) await runScenario(s); });
document.addEventListener("keydown", (e) => { if (e.code === "Space" && !/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) { e.preventDefault(); setSpeed(speed ? 0 : 1); } });

function syncInputs() {
  for (const s of meta.setpoints) {
    const i = $(`sp-${s.tag}`);
    if (i && document.activeElement !== i) { const v = ses.plc.get(s.tag); i.value = s.unit === "time" ? +(v / 1000).toFixed(3) : +Number(v).toFixed(2); }
  }
  for (const b of document.querySelectorAll("#manBtns button")) cls(b, "on", ses.plc.get(b.dataset.tag));
  $("autoOp").checked = !!ses.autoOperator;
}

async function runScenario(s) {
  const out = $(`scn-${s.id}`);
  out.innerHTML = "running…";
  await new Promise((r) => setTimeout(r, 20));
  const sub = createSession(bundle, plantModule, { plant: { ...ses.plant.cfg } });
  let res;
  try { res = await s.run(sub); } catch (e) { res = { checks: [{ ok: false, text: `crashed: ${e.message}` }] }; }
  const pass = res.checks.every((c) => c.ok || c.finding);
  out.innerHTML = `<span class="${pass ? "pass" : "fail"}">${pass ? "PASS" : "FAIL"}</span> after ${fmtTime(sub.plc.now)} simulated\n` +
    res.checks.map((c) => `${c.ok ? '<span class="pass">ok</span>' : c.finding ? '<span class="find">!!</span>' : '<span class="fail">XX</span>'}  ${esc(c.text)}`).join("\n") +
    `\n<details><summary>event log (${sub.events.length})</summary>${sub.events.map((e) => `${fmtTime(e.t).padStart(7)}  ${e.kind.padEnd(7)} ${esc(e.text)}`).join("\n")}</details>`;
}

// ------------------------------------------------------------------ render
function frame(ts) {
  if (lastTs == null) lastTs = ts;
  const dt = Math.min(ts - lastTs, 100);
  lastTs = ts;
  if (ses && speed > 0 && !ses.plc.fault) {
    ses.advance(dt * speed);
  }
  if (ses) {
    pv?.tick();
    renderProcess(speed > 0 ? dt : 0);
    if (ts - lastPanel > 120) { lastPanel = ts; renderPanel(); }
    if (ts - lastSlow > 200) { lastSlow = ts; renderSlow(); }
  }
  requestAnimationFrame(frame);
}

function renderProcess(realMs) {
  if (plantModule.drawing) plantModule.drawing.render(ses, $("procPanel"), { speed, realMs: ses.plc.fault ? 0 : realMs });
  for (const b of meta.buttons ?? []) cls($(`pb-${b.id}`), "pressed", b.on?.(ses.plant));
}

function renderSlow() {
  const { plc } = ses;
  $("simClock").textContent = fmtTime(plc.now);
  $("scanInfo").textContent = `scan ${plc.scanCount.toLocaleString()} · ${ses.scanMs} ms · ${speed ? speed + "×" : "paused"}`;
  const st = $("plcState");
  st.textContent = plc.fault ? `FAULT ${plc.fault.pou}` : speed ? "RUN" : "PAUSED";
  cls(st, "fault", !!plc.fault);
  // banner = newest active alarm
  const active = meta.alarms.filter((a) => plc.get(a.tag));
  const ban = $("alarmBanner");
  const worst = active.find((a) => !a.warning) || active[0];
  ban.textContent = worst ? `${worst.warning ? "WARNING" : "ALARM"}: ${worst.text}${active.length > 1 ? `  (+${active.length - 1} more)` : ""}` : "";
  cls(ban, "hidden", !worst); cls(ban, "warn", worst && worst.warning);
  // mode
  const mode = meta.modes ? plc.get(meta.modes.tag) : undefined;
  for (const b of $("modeBtns").children) cls(b, "on", Number(b.dataset.mode) === mode);
  // sequence cards
  for (const [tag, s] of Object.entries(meta.steps)) {
    const v = plc.get(tag);
    $(`step-${tag}`).textContent = s.names[v] ?? `step ${v}`;
    const et = s.et ? plc.get(s.et) : 0;
    $(`et-${tag}`).textContent = `step ${v} · ${fmtTime(et || 0)}`;
    const card = $(`card-${tag}`);
    cls(card, "aborted", v === 999); cls(card, "waiting", v === 100); cls(card, "running", v > 0 && v < 100);
    const pr = s.progress?.[v];
    let frac = 0;
    if (pr?.time) frac = (et || 0) / Math.max(1, plc.get(pr.time));
    else if (pr?.value) frac = plc.get(pr.value) / Math.max(0.001, plc.get(pr.target));
    $(`bar-${tag}`).style.width = `${Math.max(0, Math.min(1, frac)) * 100}%`;
  }
  // tabs
  if (tab === "events") renderEvents();
  if (tab === "alarms") renderAlarms();
  if (tab === "trend") renderTrend();
  if (tab === "io") renderIo();
  if (tab === "vars") renderVars(false);
  // project changed on disk?
  pollStamp();
}

function renderEvents() {
  if (shownEvents === ses.events.length) return;
  shownEvents = ses.events.length;
  const rows = ses.events.slice(-400).reverse().map((e) => `<tr class="${e.kind}"><td class="t">${fmtTime(e.t)}</td><td class="k">${e.kind}</td><td class="x">${esc(e.text)}</td></tr>`);
  $("eventTable").tBodies[0].innerHTML = rows.join("");
}
function renderAlarms() {
  const rows = meta.alarms.map((a) => {
    const on = ses.plc.get(a.tag);
    return `<tr class="${on ? (a.warning ? "warning" : "alarm") : ""}"><td class="k">${on ? (a.warning ? "WARN" : "ACTIVE") : "ok"}</td><td class="x">${esc(a.text)}</td><td class="mono muted">${a.tag}</td></tr>`;
  });
  $("alarmTable").tBodies[0].innerHTML = rows.join("") || `<tr><td colspan="3" class="muted">No alarm tags known (the plant model lists none and the project has no VAR_Alm_* / VAR_Wrn_* globals).</td></tr>`;
}
function fmtVal(v) { return typeof v === "boolean" ? (v ? "TRUE" : "FALSE") : typeof v === "number" ? (Number.isInteger(v) ? String(v) : v.toFixed(3)) : v && typeof v === "object" ? "{FB}" : String(v); }
function renderIo() {
  for (const p of meta.io) {
    const c = $(`iov-${p.tag}`); if (!c || c === editing) continue;
    const v = ses.plc.get(p.tag);
    c.textContent = p.format ? `${fmtVal(v)}  (${p.format(v)})` : fmtVal(v);
    cls(c, "true", v === true);
    cls($(`io-${p.tag}`), "forced", ses.forces.has(p.tag.toUpperCase()));
  }
}
function renderVars(rebuild) {
  const q = $("varSearch").value.trim();
  let re; try { re = new RegExp(q || ".", "i"); } catch { return; }
  const tb = $("varTable").tBodies[0];
  if (rebuild || !tb.dataset.q || tb.dataset.q !== q) {
    tb.dataset.q = q;
    const names = [...ses.plc.globals().map((g) => ({ name: g.name, type: g.type, global: true })),
      ...ses.plc.programs.flatMap((p) => [...p.local.values()].map((l) => ({ name: `${p.name}.${l.name}`, type: l.type, global: false })))]
      .filter((x) => re.test(x.name)).slice(0, 200);
    tb.replaceChildren(...names.map((x) => el("tr", {}, el("td", { class: "mono" }, x.name), el("td", { class: "mono muted" }, x.type),
      el("td", { class: "v", "data-var": x.name, title: x.global ? "click to write" : "", onclick: x.global ? () => writeVar(x) : null }, ""))));
  }
  for (const td of tb.querySelectorAll("td[data-var]")) { if (td === editing) continue; const v = ses.plc.get(td.dataset.var); td.textContent = fmtVal(v); cls(td, "true", v === true); }
}
function writeVar(x) {
  const cur = ses.plc.get(x.name);
  if (typeof cur === "boolean") { ses.plc.set(x.name, !cur); ses.log("info", `Wrote ${x.name} = ${!cur}`); return; }
  const td = document.querySelector(`td[data-var="${x.name}"]`);
  editInline(td, cur, (v) => { ses.plc.set(x.name, v); ses.log("info", `Wrote ${x.name} = ${v}${x.type === "TIME" ? " ms" : ""}`); });
}

/** Replaces a cell's text with a number box; Enter or leaving the box applies, Escape cancels. */
let editing = null;
function editInline(cell, current, apply, cancel) {
  if (!cell) return;
  const inp = el("input", { type: "number", step: "any", value: current, style: "width:110px", "aria-label": "New value" });
  editing = cell;
  cell.replaceChildren(inp);
  inp.focus(); inp.select();
  let done = false;
  const finish = (ok) => {
    if (done) return; done = true; editing = null;
    const v = Number(inp.value);
    if (ok && inp.value !== "" && Number.isFinite(v)) apply(v); else cancel?.();
    cell.textContent = "";
  };
  inp.addEventListener("keydown", (e) => { if (e.key === "Enter") finish(true); if (e.key === "Escape") finish(false); });
  inp.addEventListener("blur", () => finish(true));
}

const TREND_COLORS = ["#2f5d9e", "#c62828", "#1f8a4c", "#8e44ad", "#d97706", "#0e7490"];
function renderTrend() {
  const c = $("trend");
  const w = c.clientWidth, h = c.height;
  if (c.width !== w) c.width = w;
  const ctx = c.getContext("2d");
  ctx.clearRect(0, 0, w, h);
  const data = ses.trend;
  const windowMs = 40 * 60 * 1000;
  const tEnd = Math.max(ses.plc.now, windowMs), tStart = tEnd - windowMs;
  const pad = { l: 40, r: 10, t: 10, b: 22 };
  const X = (t) => pad.l + ((t - tStart) / windowMs) * (w - pad.l - pad.r);
  ctx.strokeStyle = "#e3e5e8"; ctx.fillStyle = "#6b7280"; ctx.font = "11px system-ui"; ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) { const y = pad.t + (i / 4) * (h - pad.t - pad.b); ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke(); ctx.fillText(`${100 - i * 25}%`, 4, y + 4); }
  for (let m = Math.ceil(tStart / 300000) * 300000; m <= tEnd; m += 300000) { const x = X(m); ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, h - pad.b); ctx.stroke(); ctx.fillText(fmtTime(m), x - 12, h - 6); }
  meta.trends.forEach((tr, i) => {
    ctx.strokeStyle = TREND_COLORS[i % TREND_COLORS.length]; ctx.lineWidth = 2; ctx.beginPath();
    let started = false;
    for (const row of data) {
      if (row.t < tStart) continue;
      const y = pad.t + (1 - Math.max(0, Math.min(1, row[tr.tag] / tr.max))) * (h - pad.t - pad.b);
      if (!started) { ctx.moveTo(X(row.t), y); started = true; } else ctx.lineTo(X(row.t), y);
    }
    ctx.stroke();
  });
  ctx.fillStyle = "#6b7280";
  ctx.fillText(meta.trends.length ? "each pen scaled 0 to its max (see legend)" : "no trend pens: the plant model lists none", pad.l + 6, pad.t + 12);
}

let stampBusy = false, lastStamp = 0;
async function pollStamp() {
  if (STATIC) return;
  if (stampBusy || performance.now() - lastStamp < 3000) return;
  stampBusy = true; lastStamp = performance.now();
  try { const s = (await (await fetch("/api/stamp")).json()).stamp; cls($("reloadDot"), "hidden", !(s > stamp)); } catch { /* server stopped */ }
  stampBusy = false;
}

function showError(e) { const b = $("alarmBanner"); b.textContent = `Error: ${e.message}`; b.classList.remove("hidden"); }

load(true).then(() => { syncInputs(); requestAnimationFrame(frame); }).catch(showError);
