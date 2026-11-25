// PanelView editor UI. State lives in S; every edit goes through mutate() (undo + dirty tracking + draft save).
import { colorToCss, cssToColor, defaultObject, checkModel, parsePropType, newId } from "/hmi-editor/model.mjs";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const truthy = (v) => v === true || /^(true|1)$/i.test(String(v ?? ""));

const S = {
  solution: "", path: "", model: null, schema: null, plc: [],
  screenId: null, sel: new Set(), zoom: 1, previewState: 0, stateTab: 0,
  dirty: { screens: new Set(), tags: new Set(), deleteScreens: new Set(), deleteTags: new Set() },
  undo: [], redo: [], tagEdit: null,
};

// ---------------- server ----------------
async function api(path, body) {
  const opt = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const r = await fetch(path, opt);
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
async function busy(text, fn) {
  $("busyText").textContent = text; $("busy").classList.remove("hidden");
  document.querySelectorAll(".actions button").forEach((b) => (b.disabled = true));
  try { return await fn(); } finally { $("busy").classList.add("hidden"); refreshButtons(); }
}
function showResult(title, html) { $("resultTitle").textContent = title; $("resultBody").innerHTML = html; $("resultDlg").showModal(); }
const errorBox = (e) => showResult("Something went wrong", `<p class="err">${esc(e.message)}</p>${/open in CCW/i.test(e.message) ? "<p>Close the solution in CCW (File → Close Solution), then try again.</p>" : ""}`);

// ---------------- draft (survives a page refresh) ----------------
const draftKey = () => `hmi-editor:${S.path}`;
let draftTimer = null;
function saveDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    if (!S.model) return;
    const d = S.dirty;
    const any = d.screens.size || d.tags.size || d.deleteScreens.size || d.deleteTags.size;
    if (!any) return localStorage.removeItem(draftKey());
    localStorage.setItem(draftKey(), JSON.stringify({ model: S.model, dirty: Object.fromEntries(Object.entries(d).map(([k, v]) => [k, [...v]])) }));
  }, 300);
}
function restoreDraft(baseLoadedAt) {
  const raw = localStorage.getItem(draftKey());
  if (!raw) return false;
  try {
    const d = JSON.parse(raw);
    if (d.model?.loadedAt !== baseLoadedAt) return false; // project was reloaded since: draft is stale
    S.model = d.model;
    for (const k of Object.keys(S.dirty)) S.dirty[k] = new Set(d.dirty[k] ?? []);
    return true;
  } catch { return false; }
}

// ---------------- model helpers ----------------
const screens = () => S.model?.screens ?? [];
const cur = () => screens().find((s) => s.id === S.screenId) ?? null;
const objById = (id) => cur()?.objects.find((o) => o.id === id);
const selected = () => [...S.sel].map(objById).filter(Boolean);
const editable = () => !!cur()?.editable;
const devSchema = (type) => S.schema?.devices?.[type];
const grid = () => Math.max(1, num(cur()?.props["Horizontal Grid Spacing"], 10));

function snapshot() { return JSON.stringify({ model: S.model, dirty: Object.fromEntries(Object.entries(S.dirty).map(([k, v]) => [k, [...v]])) }); }
function restore(snap) {
  const d = JSON.parse(snap);
  S.model = d.model;
  for (const k of Object.keys(S.dirty)) S.dirty[k] = new Set(d.dirty[k]);
}
/** Every change: undo point, run fn, mark dirty, redraw. */
function mutate(fn, { screen = true, tag = null } = {}) {
  S.undo.push(snapshot()); if (S.undo.length > 200) S.undo.shift();
  S.redo = [];
  fn();
  if (screen && cur()) S.dirty.screens.add(cur().id);
  if (tag) S.dirty.tags.add(tag);
  saveDraft();
  renderAll();
}
function undo() { if (!S.undo.length) return; S.redo.push(snapshot()); restore(S.undo.pop()); afterHistory(); }
function redo() { if (!S.redo.length) return; S.undo.push(snapshot()); restore(S.redo.pop()); afterHistory(); }
function afterHistory() {
  if (!cur()) S.screenId = screens().find((s) => s.editable)?.id ?? screens()[0]?.id ?? null;
  for (const id of [...S.sel]) if (!objById(id)) S.sel.delete(id);
  saveDraft(); renderAll();
}

function uniqueName(base) {
  const names = new Set(screens().flatMap((s) => s.objects.map((o) => String(o.props.Name ?? "").toLowerCase())));
  for (let i = 1; ; i++) { const n = `${base}_${i}`; if (!names.has(n.toLowerCase())) return n; }
}
const anyDirty = () => { const d = S.dirty; return !!(d.screens.size || d.tags.size || d.deleteScreens.size || d.deleteTags.size); };

// ---------------- enum helpers (stored values are names or numeric strings) ----------------
function enumOptions(type, prop, isState = false, stateIdx = 0) {
  const d = devSchema(type);
  const list = !d ? [] : isState ? d.children[stateIdx] ?? d.children[0] ?? [] : d.props;
  const p = (list.length ? list : S.schema?.screen ?? []).find((x) => x.name === prop);
  const t = p ? parsePropType(p.type) : null;
  return t?.kind === "enum" ? t.options : [];
}
function enumIdx(value, options) {
  if (value === undefined || value === null || value === "") return -1;
  if (/^\d+$/.test(String(value))) return Number(value);
  return options.findIndex((o) => o.toLowerCase() === String(value).toLowerCase());
}

// ---------------- rendering: objects ----------------
const ALIGN_H = ["flex-start", "flex-start", "flex-start", "center", "center", "center", "flex-end", "flex-end", "flex-end"];
const ALIGN_V = ["flex-start", "center", "flex-end"];
const TEXT_ALIGN = ["left", "left", "left", "center", "center", "center", "right", "right", "right"];

function textStyle(p, fallbackColor = "#000") {
  const a = enumIdx(p.Alignment, ["HLEFT_VTOP", "HLEFT_VCENTER", "HLEFT_VBOTTOM", "HCENTER_VTOP", "HCENTER_VCENTER", "HCENTER_VBOT", "HRIGHT_VTOP", "HRIGHT_VCENTER", "HRIGHT_VBOT"]);
  const ai = a < 0 ? 4 : a;
  return `justify-content:${ALIGN_H[ai] ?? "center"};align-items:${ALIGN_V[ai % 3]};text-align:${TEXT_ALIGN[ai] ?? "center"};` +
    `font-family:${esc(p["Font Name"] || "Arial")},sans-serif;font-size:${num(p["Font Size"], 14)}px;font-weight:${truthy(p["Font Bold"]) ? 700 : 400};` +
    `font-style:${truthy(p["Font Italic"]) ? "italic" : "normal"};text-decoration:${truthy(p["Font Underline"]) ? "underline" : "none"};` +
    `color:${p["Text Color"] !== undefined && p["Text Color"] !== "" ? colorToCss(p["Text Color"]) : fallbackColor};` +
    `white-space:${truthy(p["Word Wrap"] ?? "True") ? "pre-wrap" : "pre"};padding:2px 4px;`;
}
function boxStyle(p, bgProp = "Background Color") {
  const fill = enumIdx(p["Background Fill Style"], ["NONE", "BACKCOLOR"]);
  const bg = fill === 0 || p[bgProp] === undefined ? "transparent" : colorToCss(p[bgProp]);
  const bs = enumIdx(p["Border Style"], ["BORDER_NONE", "BORDER_RAISED", "BORDER_INSET", "BORDER_LINE"]);
  const bw = num(p["Border Width"], 0);
  const bc = truthy(p["Use Background Color for Border"]) ? bg : colorToCss(p["Border Color"]);
  const border = bs > 0 && bw > 0 ? `border:${bw}px solid ${bc};` : "";
  const shadow = bs === 1 ? "box-shadow:inset 1px 1px rgba(255,255,255,.35),inset -2px -2px rgba(0,0,0,.35);" : bs === 2 ? "box-shadow:inset 2px 2px rgba(0,0,0,.35);" : "";
  const shape = enumIdx(p.Shape, ["RECTANGLE", "ROUNDED_RECTANGLE", "CIRCLE", "ELLIPSE"]);
  const radius = shape === 1 ? `border-radius:${num(p["Corner Radius"], 12)}px;` : shape >= 2 ? "border-radius:50%;" : "";
  return `background:${bg};${border}${shadow}${radius}box-sizing:border-box;`;
}
const embedded = (t) => esc(t ?? "").replace(/\/\*[A-Z]:\d+\s+([^\s*]+)[^*]*\*\//g, (_, tag) => `<span class="tagref">«${esc(tag)}»</span>`);
const imgUrl = (name) => `/api/image?name=${encodeURIComponent(name)}`;
function imgHtml(name, stretch) {
  const fit = ["none", "fill", "contain", "scale-down"][Math.max(0, enumIdx(stretch, ["STRETCH_NONE", "STRETCH_STRETCH", "STRETCH_FIT", "STRETCH_FITIFLARGER"]))] ?? "contain";
  return `<img src="${imgUrl(name)}" alt="${esc(name)}" style="object-fit:${fit}" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'ph',textContent:'image: '+this.alt+' (not a built-in image - only visible in CCW)'}))">`;
}
const STATEFUL = /PushButton|MultistateIndicator|EnableSecurity|ListIndicator/;

function renderObject(o) {
  const p = o.props, t = o.type, w = num(p.Width), h = num(p.Height);
  const st = o.states?.[Math.min(S.previewState, (o.states?.length || 1) - 1)] ?? {};
  if (STATEFUL.test(t) && o.states?.length) {
    const sp = { ...p, ...st };
    const bg = st.Color !== undefined ? colorToCss(st.Color) : colorToCss(p["Background Color"]);
    const img = st["Image Name"] ? imgHtml(st["Image Name"], st["Image Stretch Mode"]) : "";
    return `<div class="fill" style="${boxStyle({ ...p, "Background Fill Style": "1" })};background:${bg};${textStyle(sp, "#fff")}">${img ? `<div style="position:absolute;inset:0">${img}</div>` : ""}<span style="position:relative">${embedded(st.Text)}</span></div>`;
  }
  if (/^(Numeric(Display|Entry|IncrDecr))$/.test(t)) {
    const dig = num(p["Number of Digits"], 6), dec = num(p["Number of Decimal Places"], 0);
    const val = "8".repeat(Math.max(1, dig - dec - (dec ? 1 : 0))) + (dec ? "." + "8".repeat(dec) : "");
    return `<div class="fill" style="${boxStyle(p)}${textStyle(p, "#fff")}" title="${esc(p["Read Tag"] || p["Write Tag"] || "")}">${val}</div>`;
  }
  if (/^String(Display|Entry)$/.test(t)) return `<div class="fill" style="${boxStyle(p)}${textStyle(p, "#fff")}">ABCDEF</div>`;
  if (t === "Image") return p["Image Name"] ? imgHtml(p["Image Name"], p["Image Stretch Mode"]) : `<div class="ph">Image (no image chosen)</div>`;
  if (t === "BarGraph") {
    const dir = enumIdx(p["Fill From Direction"], ["ORIENTATION_AUTO", "ORIENTATION_LEFT", "ORIENTATION_BOTTOM", "ORIENTATION_RIGHT", "ORIENTATION_TOP"]);
    const d = dir <= 0 ? (h >= w ? 2 : 1) : dir;
    const side = { 1: "left:0;top:0;bottom:0;width:60%", 2: "left:0;right:0;bottom:0;height:60%", 3: "right:0;top:0;bottom:0;width:60%", 4: "left:0;right:0;top:0;height:60%" }[d];
    return `<div class="fill" style="${boxStyle(p)}"><div style="position:absolute;${side};background:${colorToCss(p["Foreground Color"])}"></div></div>`;
  }
  if (t === "AnalogGauge" || t === "CircularScale") {
    return `<div class="fill" style="${boxStyle(p)}"></div><svg viewBox="0 0 100 100" preserveAspectRatio="none"><circle cx="50" cy="50" r="44" fill="none" stroke="#9aa" stroke-width="3"/>` +
      Array.from({ length: 11 }, (_, i) => { const a = (-225 + i * 27) * Math.PI / 180; return `<line x1="${50 + 36 * Math.cos(a)}" y1="${50 + 36 * Math.sin(a)}" x2="${50 + 44 * Math.cos(a)}" y2="${50 + 44 * Math.sin(a)}" stroke="#677" stroke-width="2"/>`; }).join("") +
      `<line x1="50" y1="50" x2="74" y2="30" stroke="#d33" stroke-width="3"/><circle cx="50" cy="50" r="4" fill="#333"/></svg>`;
  }
  if (t === "LinearScale") return `<svg viewBox="0 0 100 100" preserveAspectRatio="none">${Array.from({ length: 11 }, (_, i) => `<line x1="${h > w ? 60 : i * 10}" y1="${h > w ? i * 10 : 40}" x2="${h > w ? 100 : i * 10}" y2="${h > w ? i * 10 : 0}" stroke="${colorToCss(p["Line Color"] ?? 0)}" stroke-width="1.5" vector-effect="non-scaling-stroke"/>`).join("")}</svg>`;
  if (/^(Text|AlertMessage|AlarmMessage)$/.test(t) || (p.Text !== undefined && !devSchema(t)?.childCount)) {
    return `<div class="fill" style="${boxStyle(p)}${textStyle(p, "#000")}">${embedded(p.Text)}</div>`;
  }
  if (/^(Rectangle|RoundedRectangle|Ellipse|Polygon|Border|Arc|Wedge|Line|Polyline|FreeForm)$/.test(t)) {
    const stroke = colorToCss(p["Line Color"] ?? p["Border Color"] ?? 0), sw = num(p["Line Width"] ?? p["Border Width"], 1);
    const fill = enumIdx(p["Background Fill Style"], ["NONE", "BACKCOLOR"]) === 0 || p["Background Color"] === undefined ? "none" : colorToCss(p["Background Color"]);
    const ve = `vector-effect="non-scaling-stroke" stroke="${stroke}" stroke-width="${sw}"`;
    const shape = {
      Rectangle: `<rect x="0" y="0" width="100" height="100" fill="${fill}" ${ve}/>`, Border: `<rect x="0" y="0" width="100" height="100" fill="none" ${ve}/>`,
      RoundedRectangle: `<rect x="0" y="0" width="100" height="100" rx="${Math.min(50, num(p["Corner Radius"], 12) * 100 / Math.max(1, w))}" fill="${fill}" ${ve}/>`,
      Ellipse: `<ellipse cx="50" cy="50" rx="50" ry="50" fill="${fill}" ${ve}/>`, Polygon: `<polygon points="50,0 100,100 0,100" fill="${fill}" ${ve}/>`,
      Arc: `<path d="M0,100 A100,100 0 0 1 100,0" fill="none" ${ve}/>`, Wedge: `<path d="M0,100 L0,0 A100,100 0 0 1 100,100 Z" fill="${fill}" ${ve}/>`,
      Line: `<line x1="0" y1="0" x2="100" y2="100" ${ve}/>`, Polyline: `<polyline points="0,100 40,20 100,60" fill="none" ${ve}/>`, FreeForm: `<path d="M0,80 C30,0 60,100 100,20" fill="none" ${ve}/>`,
    }[t];
    return `<svg viewBox="0 0 100 100" preserveAspectRatio="none">${shape}</svg>`;
  }
  if (p.Text !== undefined) return `<div class="fill" style="${boxStyle(p)}${textStyle(p, "#fff")}">${embedded(p.Text)}</div>`;
  return `<div class="ph">${esc(t)}<br>${esc(p.Name ?? "")}</div>`;
}

// ---------------- rendering: canvas ----------------
function renderCanvas() {
  const s = cur(), el = $("screen"), wrap = $("screenWrap");
  $("empty").classList.toggle("hidden", !!S.model);
  wrap.classList.toggle("hidden", !s);
  if (!s) return;
  const W = S.model.platform.width, H = S.model.platform.height;
  const sys = !s.editable;
  const fw = sys ? num(s.props.Width, W) : W, fh = sys ? num(s.props.Height, H) : H;
  let z = S.zoom;
  if (z === "fit") { const box = $("scroller").getBoundingClientRect(); z = Math.max(0.2, Math.min((box.width - 48) / fw, (box.height - 48) / fh)); }
  S.z = z;
  wrap.style.width = `${fw * z}px`; wrap.style.height = `${fh * z}px`;
  el.style.width = `${fw}px`; el.style.height = `${fh}px`; el.style.transform = `scale(${z})`;
  el.style.backgroundColor = colorToCss(s.props["Background Color"] ?? 16316664);
  el.classList.toggle("grid", $("chkGrid").checked && s.editable);
  el.style.backgroundSize = `${grid()}px ${num(s.props["Vertical Grid Spacing"], 10)}px`;
  const html = s.objects.map((o) => {
    const p = o.props;
    return `<div class="obj${s.editable ? "" : " ro"}" data-id="${o.id}" style="left:${num(p.Left)}px;top:${num(p.Top)}px;width:${Math.max(1, num(p.Width))}px;height:${Math.max(1, num(p.Height))}px" title="${esc(p.Name)} (${esc(o.type)})">${renderObject(o)}${o.exact ? "" : '<span class="uncertain" title="Exact CCW type unknown">?</span>'}</div>`;
  }).join("");
  el.innerHTML = html + selectionHtml();
  $("screenTitle").textContent = `${s.name}${s.props["Screen Number"] ? `  #${s.props["Screen Number"]}` : ""}  ·  ${fw}×${fh}${sys ? "  ·  view only (system screen)" : ""}`;
}
function selectionHtml() {
  const objs = selected();
  if (!objs.length) return "";
  const hs = 8 / (S.z || 1);
  return objs.map((o) => {
    const p = o.props, x = num(p.Left), y = num(p.Top), w = num(p.Width), h = num(p.Height);
    const handles = objs.length === 1 && editable()
      ? ["nw", "n", "ne", "e", "se", "s", "sw", "w"].map((d) => {
        const hx = d.includes("w") ? -hs / 2 : d.includes("e") ? w - hs / 2 : w / 2 - hs / 2;
        const hy = d.includes("n") ? -hs / 2 : d.includes("s") ? h - hs / 2 : h / 2 - hs / 2;
        return `<div class="handle" data-handle="${d}" style="left:${hx}px;top:${hy}px;width:${hs}px;height:${hs}px;cursor:${d}-resize;border-width:${1 / (S.z || 1)}px"></div>`;
      }).join("") : "";
    return `<div class="sel-box" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;border-width:${1 / (S.z || 1)}px">${handles}</div>`;
  }).join("");
}

// ---------------- rendering: side panels ----------------
function renderScreens() {
  $("screenList").innerHTML = screens().map((s) => {
    const d = S.dirty.screens.has(s.id) ? ' <span class="dot" title="Unsaved changes">●</span>' : "";
    return `<li data-id="${s.id}" class="${s.id === S.screenId ? "on" : ""} ${s.editable ? "" : "ro"}"><span>${esc(s.name)}${d}</span><span class="muted">${s.editable ? `#${esc(s.props["Screen Number"])}` : esc(s.kind)}</span></li>`;
  }).join("");
  $("btnDupScreen").disabled = $("btnDelScreen").disabled = !editable();
  $("btnNewScreen").disabled = !S.model;
}

const PALETTE = [
  ["Buttons", ["MomentaryPushButton", "MaintainedPushButton", "LatchedPushButton", "MultistatePushButton"]],
  ["Data", ["NumericDisplay", "NumericEntry", "NumericIncrDecr", "StringDisplay", "StringEntry", "ListSelector", "ListIndicator"]],
  ["Indicators", ["MultistateIndicator", "BarGraph", "AnalogGauge", "LinearScale", "CircularScale", "Trend"]],
  ["Graphics", ["Text", "Image", "Rectangle", "RoundedRectangle", "Ellipse", "Line", "Polyline", "Polygon", "Arc", "Wedge", "Border"]],
  ["Navigation", ["GotoScreen", "NextScreen", "PrevScreen", "ScreenSelector", "GotoConfig"]],
  ["Alarms & users", ["AlarmList", "AckAll", "ClearAllAlarms", "ClearAllAlerts", "Login", "Logout", "ChangePassword", "ResetPassword", "EnableSecurity"]],
];
const shortName = (t) => t.replace(/PushButton$/, " button").replace(/([a-z])([A-Z])/g, "$1 $2");
function renderPalette() {
  if (!S.schema) return;
  const known = new Set(PALETTE.flatMap(([, l]) => l));
  const more = Object.keys(S.schema.devices).filter((t) => !known.has(t));
  const groups = [...PALETTE, ["More", more]];
  $("palette").innerHTML = groups.map(([g, list]) => {
    const items = list.filter((t) => S.schema.devices[t]);
    return items.length ? `<div><div class="grp">${esc(g)}</div><div class="items">${items.map((t) => `<button draggable="true" data-type="${t}" title="${esc(t)} - click to add, or drag onto the screen">${esc(shortName(t))}</button>`).join("")}</div></div>` : "";
  }).join("");
  $("palette").querySelectorAll("button").forEach((b) => (b.disabled = !editable()));
}

function renderIssues() {
  if (!S.model) { $("issues").innerHTML = ""; return; }
  const list = checkModel(S.model);
  $("issues").innerHTML = list.map((i) => `<div data-screen="${i.screen}" data-object="${i.object}">⚠ ${esc(i.msg)}</div>`).join("");
}

function refreshButtons() {
  $("btnUndo").disabled = !S.undo.length; $("btnRedo").disabled = !S.redo.length;
  $("dirtyBadge").classList.toggle("hidden", !anyDirty());
  $("btnSave").disabled = $("btnCheck").disabled = !S.model || !anyDirty();
  $("btnLoad").disabled = false;
}

function renderAll() {
  renderScreens(); renderCanvas(); renderProps(); renderPalette(); renderTags(); renderIssues(); refreshButtons();
}

// ---------------- properties panel ----------------
const GROUPS = [
  ["Layout", (n) => ["Name", "Screen Number", "Left", "Top", "Width", "Height", "Description"].includes(n)],
  ["Tags", (n) => /tag$/i.test(n)],
  ["Text & font", (n) => /^(Text|Font|Alignment|Word Wrap|Scroll|Blink|Number of|Fill With|Group Separator|Negative|Decimal|Fixed)/.test(n) || n === "Text Color"],
  ["Colors & border", (n) => /Color|Border|Fill|Shape|Corner|Line (Style|Width)/.test(n)],
  ["Image", (n) => /^Image/.test(n)],
];
function field(prop, value, schemaProp, scope) {
  const t = parsePropType(schemaProp?.type ?? "String");
  const id = `f_${scope}_${prop.replace(/\W/g, "_")}`;
  const ro = !schemaProp?.write || !editable();
  const attrs = `id="${id}" data-prop="${esc(prop)}" data-scope="${scope}" ${ro ? "disabled" : ""}`;
  let input;
  if (t.kind === "int" && /colou?r/i.test(prop)) input = `<input type="color" ${attrs} value="${colorToCss(value)}">`;
  else if (t.kind === "enum") {
    const i = enumIdx(value, t.options);
    input = `<select ${attrs}>${t.options.map((o, k) => `<option value="${esc(o)}" ${k === i ? "selected" : ""}>${esc(o)}</option>`).join("")}</select>`;
  } else if (t.kind === "bool") input = `<input type="checkbox" ${attrs} ${truthy(value) ? "checked" : ""}>`;
  else if (t.kind === "int" || t.kind === "number" || t.kind === "nullable") input = `<input type="number" ${attrs} value="${esc(value ?? "")}" step="${t.kind === "int" ? 1 : "any"}">`;
  else if (prop === "Text") input = `<textarea ${attrs} rows="2">${esc(value ?? "")}</textarea>`;
  else if (/tag$/i.test(prop)) input = `<input ${attrs} list="dl_tags" value="${esc(value ?? "")}" placeholder="HMI tag">`;
  else if (prop === "Image Name") input = `<input ${attrs} list="dl_images" value="${esc(value ?? "")}" placeholder="built-in image">`;
  else if (t.kind === "complex") return "";
  else input = `<input ${attrs} value="${esc(value ?? "")}">`;
  return `<div class="field"><label for="${id}" title="${esc(prop)}">${esc(prop)}</label>${input}</div>`;
}
function groupedFields(schemaList, values, scope) {
  const used = new Set();
  const out = [];
  const order = ["Name", "Screen Number", "Left", "Top", "Width", "Height", "Description"];
  const rank = (n) => { const i = order.indexOf(n); return i < 0 ? order.length : i; };
  for (const [g, test] of [...GROUPS, ["Other", () => true]]) {
    const items = schemaList.filter((p) => !used.has(p.name) && test(p.name) && parsePropType(p.type).kind !== "complex").sort((a, b) => rank(a.name) - rank(b.name));
    items.forEach((p) => used.add(p.name));
    if (!items.length) continue;
    out.push(`<details ${["Layout", "Tags", "Text & font"].includes(g) ? "open" : ""}><summary>${g}</summary>${items.map((p) => field(p.name, values[p.name], p, scope)).join("")}</details>`);
  }
  return out.join("");
}
function datalists() {
  const tags = (S.model?.tags ?? []).map((t) => `<option value="${esc(t.name)}">${esc(t.props.Address ?? "memory")}</option>`).join("");
  const imgs = [...(S.schema?.systemImages ?? []), ...(S.schema?.appImages ?? [])].map((n) => `<option value="${esc(n)}">`).join("");
  return `<datalist id="dl_tags">${tags}</datalist><datalist id="dl_images">${imgs}</datalist>`;
}
function renderProps() {
  const box = $("props");
  if (!S.model) { box.innerHTML = `<p class="muted">Load the HMI from CCW to start.</p>`; return; }
  const s = cur();
  if (!s) { box.innerHTML = ""; return; }
  const objs = selected();
  if (objs.length > 1) {
    box.innerHTML = `<h3>${objs.length} objects</h3>
      <div class="row">${[["left", "Align left"], ["hcenter", "Align centers"], ["right", "Align right"], ["top", "Align top"], ["vcenter", "Align middles"], ["bottom", "Align bottom"]].map(([k, l]) => `<button class="small" data-align="${k}" ${editable() ? "" : "disabled"}>${l}</button>`).join("")}</div>
      <div class="row"><button class="small" data-align="samew" ${editable() ? "" : "disabled"}>Same width</button><button class="small" data-align="sameh" ${editable() ? "" : "disabled"}>Same height</button><button class="small" data-align="disth" ${editable() ? "" : "disabled"}>Distribute across</button><button class="small" data-align="distv" ${editable() ? "" : "disabled"}>Distribute down</button></div>
      <div class="row"><button class="small danger" id="btnDelSel" ${editable() ? "" : "disabled"}>Delete</button></div>`;
    return;
  }
  if (objs.length === 1) {
    const o = objs[0], d = devSchema(o.type);
    const schemaList = d?.props ?? Object.keys(o.props).map((n) => ({ name: n, type: "String", write: false }));
    const states = o.states ?? [];
    S.stateTab = Math.min(S.stateTab, Math.max(0, states.length - 1));
    const stateHtml = states.length ? `<details open><summary>States / parts (${states.length})</summary>
        <div class="statetabs">${states.map((st, i) => `<button class="small ${i === S.stateTab ? "on" : ""}" data-statetab="${i}">${i + 1}${st.Value !== undefined && st.Value !== "" ? ` = ${esc(st.Value)}` : ""}</button>`).join("")}</div>
        ${groupedFieldsFlat(d?.children?.[S.stateTab] ?? d?.children?.[0] ?? Object.keys(states[S.stateTab]).map((n) => ({ name: n, type: "String", write: false })), states[S.stateTab], "state")}
        <p class="note">The number of states is fixed by CCW for each object type.</p></details>` : "";
    box.innerHTML = `${datalists()}<h3>${esc(o.props.Name ?? o.type)}</h3><div class="type">${esc(o.type)}${o.exact ? "" : ' <span class="warn">(exact type unknown - saving recreates it as this type)</span>'}${d ? "" : ' <span class="warn">(cannot be created on a user screen)</span>'}</div>
      <div class="row"><button class="small" id="btnDupSel" ${editable() ? "" : "disabled"}>Duplicate</button><button class="small" data-z="front" ${editable() ? "" : "disabled"}>To front</button><button class="small" data-z="back" ${editable() ? "" : "disabled"}>To back</button><button class="small danger" id="btnDelSel" ${editable() ? "" : "disabled"}>Delete</button></div>
      ${groupedFields(schemaList, o.props, "obj")}${stateHtml}`;
    return;
  }
  // no selection: screen properties
  const list = S.schema?.screen?.length ? S.schema.screen : Object.keys(s.props).map((n) => ({ name: n, type: "String", write: false }));
  box.innerHTML = `${datalists()}<h3>${esc(s.name)}</h3><div class="type">${s.editable ? "Screen" : `${esc(s.kind)} - view only`}</div>
    ${s.editable ? groupedFields(list, { ...s.props, Name: s.name }, "screen") : `<p class="note">System screens (diagnostics, alarm banner) are shown for reference and are not changed by the editor.</p>`}
    <p class="note">${s.objects.length} objects. Click an object to edit it; drag to move; handles resize; Shift+click or drag a box to select several.</p>`;
}
function groupedFieldsFlat(schemaList, values, scope) {
  return schemaList.filter((p) => parsePropType(p.type).kind !== "complex").map((p) => field(p.name, values?.[p.name], p, scope)).join("");
}

function onPropChange(e) {
  const el = e.target.closest("[data-prop]");
  if (!el || !S.model) return;
  const prop = el.dataset.prop, scope = el.dataset.scope;
  let v;
  if (el.type === "checkbox") v = el.checked ? "True" : "False";
  else if (el.type === "color") v = String(cssToColor(el.value));
  else v = el.value;
  if (scope === "screen") {
    mutate(() => { const s = cur(); if (prop === "Name") s.name = v; s.props[prop] = v; });
  } else if (scope === "obj") {
    const o = selected()[0]; if (!o) return;
    mutate(() => { o.props[prop] = v; });
  } else if (scope === "state") {
    const o = selected()[0]; if (!o) return;
    mutate(() => { o.states[S.stateTab][prop] = v; });
    S.previewState = S.stateTab; $("selState").value = String(S.stateTab); renderCanvas();
  }
}

// ---------------- tags panel ----------------
const IEC_TO_VT = { BOOL: 11, SINT: 16, USINT: 17, BYTE: 17, INT: 2, UINT: 18, WORD: 18, DINT: 3, UDINT: 19, DWORD: 19, REAL: 4, STRING: 8, TIME: 3 };
const VT_NAME = { 11: "BOOL", 16: "SINT", 17: "USINT", 2: "INT", 18: "UINT", 3: "DINT", 19: "UDINT", 4: "REAL", 8: "STRING" };
function tagUsage(name) {
  const n = name.toLowerCase(); let c = 0;
  for (const s of screens()) for (const o of s.objects) for (const [k, v] of [...Object.entries(o.props), ...(o.states ?? []).flatMap((x) => Object.entries(x))]) {
    if ((/tag$/i.test(k) && String(v).toLowerCase() === n) || (k === "Text" && String(v).toLowerCase().includes(` ${n} `))) c++;
  }
  return c;
}
function renderTags() {
  const tags = S.model?.tags ?? [];
  $("tagList").innerHTML = tags.map((t) => `<li data-tag="${esc(t.name)}" class="${S.tagEdit === t.name ? "on" : ""}"><span>${esc(t.name)}${S.dirty.tags.has(t.name) ? ' <span class="dot">●</span>' : ""}</span><span class="muted mono">${esc(t.props.Address ?? "memory")} · ${VT_NAME[t.props["Data Type"]] ?? esc(t.props["Data Type"] ?? "")} · ${tagUsage(t.name)}×</span></li>`).join("")
    || `<li class="ro">No HMI tags yet. Add one per PLC variable a screen reads or writes.</li>`;
  const plc = S.plc.map((v) => `<option value="${esc(v.name)}">${esc(v.type)}${v.comment ? " - " + esc(v.comment) : ""}</option>`).join("");
  const t = tags.find((x) => x.name === S.tagEdit);
  const f = $("tagForm");
  if (!S.tagEdit) { f.classList.add("hidden"); f.innerHTML = `<datalist id="dl_plc">${plc}</datalist>`; return; }
  f.classList.remove("hidden");
  const p = t?.props ?? {};
  f.innerHTML = `<datalist id="dl_plc">${plc}</datalist>
    <div class="field"><label>Tag name</label><input id="tg_name" value="${esc(t?.name ?? "")}"></div>
    <div class="field"><label>Kind</label><select id="tg_kind"><option value="external" ${t?.kind !== "memory" ? "selected" : ""}>External (PLC)</option><option value="memory" ${t?.kind === "memory" ? "selected" : ""}>Memory</option></select></div>
    <div class="field"><label>PLC variable</label><input id="tg_addr" list="dl_plc" value="${esc(p.Address ?? "")}"></div>
    <div class="field"><label>Data type</label><select id="tg_type">${Object.entries(VT_NAME).map(([k, n]) => `<option value="${k}" ${String(p["Data Type"]) === k ? "selected" : ""}>${n}</option>`).join("")}</select></div>
    <div class="field"><label>Access</label><select id="tg_acc">${[["1", "Read"], ["2", "Write"], ["3", "Read/Write"]].map(([k, n]) => `<option value="${k}" ${String(p.Access ?? "3") === k ? "selected" : ""}>${n}</option>`).join("")}</select></div>
    <div class="field"><label>Description</label><input id="tg_desc" value="${esc(p.Description ?? "")}"></div>
    <div class="row"><button class="small primary" id="tg_apply">Apply</button><button class="small" id="tg_cancel">Close</button><button class="small danger" id="tg_delete">Delete tag</button></div>
    <p class="note">${tagUsage(t?.name ?? "")} uses on screens.</p>`;
}
function applyTagForm() {
  const old = S.tagEdit, name = $("tg_name").value.trim();
  if (!name) return;
  const addr = $("tg_addr").value.trim();
  const kind = $("tg_kind").value;
  mutate(() => {
    let t = S.model.tags.find((x) => x.name === old);
    if (!t) { t = { name, kind, props: {}, isNew: true }; S.model.tags.push(t); }
    if (old && old !== name) {
      if (!t.isNew) S.dirty.deleteTags.add(old); S.dirty.tags.delete(old);
      for (const s of screens()) for (const o of s.objects) for (const bag of [o.props, ...(o.states ?? [])]) for (const k of Object.keys(bag)) if (/tag$/i.test(k) && bag[k] === old) { bag[k] = name; S.dirty.screens.add(s.id); }
    }
    t.name = name; t.kind = kind;
    Object.assign(t.props, { "Tag Name": name, "Data Type": $("tg_type").value, Access: $("tg_acc").value, Description: $("tg_desc").value });
    if (kind === "external") Object.assign(t.props, { Address: addr, Controller: t.props.Controller || S.model.controllers[0] || "PLC-1" });
    else { delete t.props.Address; delete t.props.Controller; }
    S.dirty.tags.add(name);
    S.tagEdit = name;
  }, { screen: false });
}
function addTagsForPlc(vars) {
  const have = new Set(S.model.tags.map((t) => (t.props.Address ?? "").toLowerCase()));
  const names = new Set(S.model.tags.map((t) => t.name.toLowerCase()));
  const add = vars.filter((v) => !have.has(v.name.toLowerCase()) && !names.has(v.name.toLowerCase()));
  if (!add.length) return 0;
  mutate(() => {
    for (const v of add) {
      const vt = IEC_TO_VT[(v.type ?? "").toUpperCase()] ?? 3;
      S.model.tags.push({ name: v.name, kind: "external", isNew: true, props: { "Tag Name": v.name, Controller: S.model.controllers[0] || "PLC-1", Address: v.name, "Data Type": String(vt), Access: "3", Description: v.comment || "" } });
      S.dirty.tags.add(v.name);
    }
  }, { screen: false });
  return add.length;
}

// ---------------- object operations ----------------
function addObject(type, x, y) {
  if (!editable() || !S.schema) return;
  const s = cur();
  const o = defaultObject(S.schema, type, { Name: uniqueName(type.replace(/PushButton$/, "Button")) });
  const w = num(o.props.Width, 100), h = num(o.props.Height, 100);
  const W = S.model.platform.width, H = S.model.platform.height, g = grid();
  const left = Math.max(0, Math.min(W - w, Math.round((x ?? (W - w) / 2) / g) * g));
  const top = Math.max(0, Math.min(H - h, Math.round((y ?? (H - h) / 2) / g) * g));
  o.props.Left = String(left); o.props.Top = String(top);
  mutate(() => { s.objects.push(o); S.sel = new Set([o.id]); S.stateTab = 0; });
}
function deleteSelected() {
  if (!editable() || !S.sel.size) return;
  mutate(() => { const s = cur(); s.objects = s.objects.filter((o) => !S.sel.has(o.id)); S.sel.clear(); });
}
let clipboard = null;
function copySel() { const objs = selected(); if (objs.length) clipboard = JSON.stringify(objs); }
function paste(offset = 10) {
  if (!clipboard || !editable()) return;
  const objs = JSON.parse(clipboard);
  mutate(() => {
    S.sel.clear();
    for (const o of objs) {
      const c = { ...o, id: newId(), isNew: true, exact: true, props: { ...o.props, Name: uniqueName(o.type.replace(/PushButton$/, "Button")), Left: String(num(o.props.Left) + offset), Top: String(num(o.props.Top) + offset) } };
      cur().objects.push(c); S.sel.add(c.id);
    }
  });
}
function nudge(dx, dy) {
  if (!editable() || !S.sel.size) return;
  mutate(() => { for (const o of selected()) { o.props.Left = String(num(o.props.Left) + dx); o.props.Top = String(num(o.props.Top) + dy); } });
}
function align(kind) {
  const objs = selected(); if (objs.length < 2) return;
  const L = (o) => num(o.props.Left), T = (o) => num(o.props.Top), W = (o) => num(o.props.Width), H = (o) => num(o.props.Height);
  const minL = Math.min(...objs.map(L)), maxR = Math.max(...objs.map((o) => L(o) + W(o))), minT = Math.min(...objs.map(T)), maxB = Math.max(...objs.map((o) => T(o) + H(o)));
  const first = objs[0];
  mutate(() => {
    for (const o of objs) {
      const p = o.props;
      if (kind === "left") p.Left = String(minL);
      if (kind === "right") p.Left = String(maxR - W(o));
      if (kind === "hcenter") p.Left = String(Math.round((minL + maxR) / 2 - W(o) / 2));
      if (kind === "top") p.Top = String(minT);
      if (kind === "bottom") p.Top = String(maxB - H(o));
      if (kind === "vcenter") p.Top = String(Math.round((minT + maxB) / 2 - H(o) / 2));
      if (kind === "samew") p.Width = first.props.Width;
      if (kind === "sameh") p.Height = first.props.Height;
    }
    if (kind === "disth" || kind === "distv") {
      const horiz = kind === "disth";
      const sorted = [...objs].sort((a, b) => (horiz ? L(a) - L(b) : T(a) - T(b)));
      const total = sorted.reduce((s, o) => s + (horiz ? W(o) : H(o)), 0);
      const gap = ((horiz ? maxR - minL : maxB - minT) - total) / (sorted.length - 1);
      let pos = horiz ? minL : minT;
      for (const o of sorted) { if (horiz) o.props.Left = String(Math.round(pos)); else o.props.Top = String(Math.round(pos)); pos += (horiz ? W(o) : H(o)) + gap; }
    }
  });
}

// ---------------- screens ----------------
function selectScreen(id) { S.screenId = id; S.sel.clear(); S.stateTab = 0; renderAll(); }
function newScreen(copyFrom) {
  const used = new Set(screens().map((s) => num(s.props["Screen Number"], -1)));
  let n = 1; while (used.has(n)) n++;
  const base = copyFrom ? JSON.parse(JSON.stringify(copyFrom)) : null;
  const defaults = Object.fromEntries((S.schema?.screen ?? []).filter((p) => p.default !== null).map((p) => [p.name, String(p.default)]));
  const name = (() => { const names = new Set(screens().map((s) => s.name.toLowerCase())); let k = n, nm; do { nm = copyFrom ? `${copyFrom.name}_copy${k > n ? k - n : ""}` : `Screen_${k}`; k++; } while (names.has(nm.toLowerCase())); return nm; })();
  const s = base
    ? { ...base, id: newId("s"), name, origName: null, props: { ...base.props, Name: name, "Screen Number": String(n) }, objects: base.objects.map((o) => ({ ...o, id: newId(), props: { ...o.props, Name: uniqueName(o.type.replace(/PushButton$/, "Button")) } })) }
    : { id: newId("s"), name, origName: null, kind: "screen", editable: true, props: { ...defaults, Name: name, "Screen Number": String(n) }, objects: [] };
  S.screenId = s.id;
  mutate(() => { S.model.screens.push(s); S.sel.clear(); });
}
function deleteScreen() {
  const s = cur(); if (!s?.editable) return;
  if (!confirm(`Delete screen "${s.name}"? It is removed from the project when you save.`)) return;
  mutate(() => {
    if (s.origName) S.dirty.deleteScreens.add(s.origName);
    S.dirty.screens.delete(s.id);
    S.model.screens = S.model.screens.filter((x) => x.id !== s.id);
    S.screenId = screens().find((x) => x.editable)?.id ?? screens()[0]?.id ?? null;
    S.sel.clear();
  }, { screen: false });
}

// ---------------- canvas mouse ----------------
function toScreen(e) {
  const r = $("screen").getBoundingClientRect();
  return { x: (e.clientX - r.left) / S.z, y: (e.clientY - r.top) / S.z };
}
let drag = null;
$("screen").addEventListener("mousedown", (e) => {
  if (e.button !== 0 || !cur()) return;
  $("screen").focus();
  const pt = toScreen(e);
  const handle = e.target.closest("[data-handle]");
  const objEl = e.target.closest(".obj");
  if (handle && editable()) {
    const o = selected()[0];
    drag = { mode: "resize", dir: handle.dataset.handle, start: pt, o, orig: { ...o.props }, snap: snapshot(), moved: false };
  } else if (objEl) {
    const id = objEl.dataset.id;
    if (e.shiftKey || e.ctrlKey) { S.sel.has(id) ? S.sel.delete(id) : S.sel.add(id); }
    else if (!S.sel.has(id)) S.sel = new Set([id]);
    S.stateTab = 0;
    renderCanvas(); renderProps();
    if (editable() && S.sel.has(id)) drag = { mode: "move", start: pt, lead: objById(id), orig: selected().map((o) => ({ o, l: num(o.props.Left), t: num(o.props.Top) })), snap: snapshot(), moved: false };
  } else {
    if (!e.shiftKey) S.sel.clear();
    drag = { mode: "marquee", start: pt, base: new Set(S.sel) };
    renderCanvas(); renderProps();
  }
  e.preventDefault();
});
window.addEventListener("mousemove", (e) => {
  if (!cur()) return;
  const pt = toScreen(e);
  if (pt.x >= 0 && pt.y >= 0 && pt.x <= S.model.platform.width && pt.y <= S.model.platform.height) $("cursorPos").textContent = `x ${Math.round(pt.x)}  y ${Math.round(pt.y)}`;
  if (!drag) return;
  const dx = pt.x - drag.start.x, dy = pt.y - drag.start.y;
  const snap = $("chkSnap").checked && !e.altKey, g = grid();
  const sn = (v) => (snap ? Math.round(v / g) * g : Math.round(v));
  if (drag.mode === "move") {
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 2) return;
    drag.moved = true;
    const lead = drag.orig.find((x) => x.o === drag.lead) ?? drag.orig[0];
    const ddx = sn(lead.l + dx) - lead.l, ddy = sn(lead.t + dy) - lead.t;
    for (const { o, l, t } of drag.orig) { o.props.Left = String(l + ddx); o.props.Top = String(t + ddy); }
    renderCanvas();
  } else if (drag.mode === "resize") {
    drag.moved = true;
    const o = drag.o, p0 = drag.orig;
    let L = num(p0.Left), T = num(p0.Top), R = L + num(p0.Width), B = T + num(p0.Height);
    if (drag.dir.includes("w")) L = Math.min(sn(L + dx), R - 4);
    if (drag.dir.includes("e")) R = Math.max(sn(R + dx), L + 4);
    if (drag.dir.includes("n")) T = Math.min(sn(T + dy), B - 4);
    if (drag.dir.includes("s")) B = Math.max(sn(B + dy), T + 4);
    Object.assign(o.props, { Left: String(L), Top: String(T), Width: String(R - L), Height: String(B - T) });
    renderCanvas();
  } else if (drag.mode === "marquee") {
    const x1 = Math.min(drag.start.x, pt.x), y1 = Math.min(drag.start.y, pt.y), x2 = Math.max(drag.start.x, pt.x), y2 = Math.max(drag.start.y, pt.y);
    S.sel = new Set(drag.base);
    for (const o of cur().objects) {
      const p = o.props, l = num(p.Left), t = num(p.Top);
      if (l < x2 && l + num(p.Width) > x1 && t < y2 && t + num(p.Height) > y1) S.sel.add(o.id);
    }
    renderCanvas();
    $("screen").insertAdjacentHTML("beforeend", `<div class="marquee" style="left:${x1}px;top:${y1}px;width:${x2 - x1}px;height:${y2 - y1}px"></div>`);
  }
});
window.addEventListener("mouseup", () => {
  if (!drag) return;
  const d = drag; drag = null;
  if ((d.mode === "move" || d.mode === "resize") && d.moved) {
    S.undo.push(d.snap); S.redo = [];
    S.dirty.screens.add(cur().id); saveDraft();
  }
  renderAll();
});

// palette drag & drop
$("palette").addEventListener("click", (e) => { const b = e.target.closest("[data-type]"); if (b) addObject(b.dataset.type); });
$("palette").addEventListener("dragstart", (e) => { const b = e.target.closest("[data-type]"); if (b) e.dataTransfer.setData("text/hmi-type", b.dataset.type); });
$("scroller").addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("text/hmi-type")) e.preventDefault(); });
$("scroller").addEventListener("drop", (e) => {
  const t = e.dataTransfer.getData("text/hmi-type"); if (!t) return;
  e.preventDefault();
  const pt = toScreen(e);
  const d = S.schema.devices[t];
  const w = num(d?.props.find((p) => p.name === "Width")?.default, 100), h = num(d?.props.find((p) => p.name === "Height")?.default, 100);
  addObject(t, pt.x - w / 2, pt.y - h / 2);
});

// ---------------- keyboard ----------------
window.addEventListener("keydown", (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? "");
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === "s") { e.preventDefault(); save(false); return; }
  if (typing) return;
  if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  else if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
  else if (mod && e.key.toLowerCase() === "c") { copySel(); }
  else if (mod && e.key.toLowerCase() === "v") { e.preventDefault(); paste(); }
  else if (mod && e.key.toLowerCase() === "d") { e.preventDefault(); copySel(); paste(); }
  else if (mod && e.key.toLowerCase() === "a") { e.preventDefault(); S.sel = new Set(cur()?.objects.map((o) => o.id) ?? []); renderCanvas(); renderProps(); }
  else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); deleteSelected(); }
  else if (e.key === "Escape") { S.sel.clear(); renderCanvas(); renderProps(); }
  else if (e.key.startsWith("Arrow") && S.sel.size) {
    e.preventDefault();
    const step = e.shiftKey ? grid() : 1;
    nudge(e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0, e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0);
  }
});

// ---------------- wiring ----------------
$("screenList").addEventListener("click", (e) => { const li = e.target.closest("[data-id]"); if (li) selectScreen(li.dataset.id); });
$("btnNewScreen").onclick = () => newScreen(null);
$("btnDupScreen").onclick = () => cur() && newScreen(cur());
$("btnDelScreen").onclick = deleteScreen;
$("btnUndo").onclick = undo; $("btnRedo").onclick = redo;
$("chkGrid").onchange = renderCanvas;
$("selZoom").onchange = (e) => { S.zoom = e.target.value === "fit" ? "fit" : Number(e.target.value); renderCanvas(); };
$("selState").onchange = (e) => { S.previewState = Number(e.target.value); renderCanvas(); };
window.addEventListener("resize", () => S.zoom === "fit" && renderCanvas());
document.querySelectorAll(".tabs [data-tab]").forEach((b) => (b.onclick = () => {
  document.querySelectorAll(".tabs [data-tab]").forEach((x) => x.classList.toggle("on", x === b));
  document.querySelectorAll(".tabpane").forEach((p) => p.classList.toggle("hidden", p.id !== `tab-${b.dataset.tab}`));
}));
$("props").addEventListener("change", onPropChange);
$("props").addEventListener("click", (e) => {
  const st = e.target.closest("[data-statetab]");
  if (st) { S.stateTab = Number(st.dataset.statetab); S.previewState = S.stateTab; $("selState").value = String(S.stateTab); renderProps(); renderCanvas(); return; }
  const al = e.target.closest("[data-align]"); if (al) return align(al.dataset.align);
  const z = e.target.closest("[data-z]");
  if (z) return mutate(() => { const s = cur(), ids = S.sel; const sel = s.objects.filter((o) => ids.has(o.id)), rest = s.objects.filter((o) => !ids.has(o.id)); s.objects = z.dataset.z === "front" ? [...rest, ...sel] : [...sel, ...rest]; });
  if (e.target.id === "btnDelSel") deleteSelected();
  if (e.target.id === "btnDupSel") { copySel(); paste(); }
});
$("issues").addEventListener("click", (e) => {
  const d = e.target.closest("[data-screen]"); if (!d) return;
  S.screenId = d.dataset.screen; S.sel = new Set([d.dataset.object]); renderAll();
});
$("tagList").addEventListener("click", (e) => { const li = e.target.closest("[data-tag]"); if (!li) return; S.tagEdit = li.dataset.tag; renderTags(); });
$("btnNewTag").onclick = () => { S.tagEdit = "__new__"; renderTags(); $("tg_name").value = ""; $("tg_name").focus(); S.tagEdit = ""; };
$("tagForm").addEventListener("click", (e) => {
  if (e.target.id === "tg_apply") applyTagForm();
  if (e.target.id === "tg_cancel") { S.tagEdit = null; renderTags(); }
  if (e.target.id === "tg_delete") {
    const name = S.tagEdit; if (!name) { S.tagEdit = null; renderTags(); return; }
    const uses = tagUsage(name);
    if (uses && !confirm(`${name} is used ${uses}× on screens. Delete it anyway?`)) return;
    const wasNew = S.model.tags.find((t) => t.name === name)?.isNew;
    mutate(() => { S.model.tags = S.model.tags.filter((t) => t.name !== name); S.dirty.tags.delete(name); if (!wasNew) S.dirty.deleteTags.add(name); S.tagEdit = null; }, { screen: false });
  }
});
$("tagForm").addEventListener("change", (e) => {
  if (e.target.id !== "tg_addr") return;
  const v = S.plc.find((x) => x.name.toLowerCase() === e.target.value.toLowerCase());
  if (!v) return;
  if (!$("tg_name").value) $("tg_name").value = v.name;
  const vt = IEC_TO_VT[(v.type ?? "").toUpperCase()]; if (vt) $("tg_type").value = String(vt);
  if (!$("tg_desc").value && v.comment) $("tg_desc").value = v.comment;
});
$("btnAddMatching").onclick = () => {
  if (!S.model) return;
  const f = $("tagFilter").value.trim(); if (!f) { $("tagFilter").focus(); return; }
  let re; try { re = new RegExp(f, "i"); } catch { re = { test: (s) => s.toLowerCase().includes(f.toLowerCase()) }; }
  const n = addTagsForPlc(S.plc.filter((v) => re.test(v.name)));
  showResult("Tags", `<p>${n ? `Added ${n} HMI tag${n > 1 ? "s" : ""} for PLC variables matching <code>${esc(f)}</code>. They are written to CCW when you save.` : "Every matching PLC variable already has an HMI tag."}</p>`);
};

// ---------------- load / check / save ----------------
async function load() {
  if (anyDirty() && !confirm("Loading from CCW discards your unsaved changes. Continue?")) return;
  try {
    const model = await busy("Loading the PanelView application from CCW (~20 s)…", () => api("/api/load", {}));
    setModel(model, true);
    await ensureSchema();
  } catch (e) { errorBox(e); }
}
async function ensureSchema() {
  if (S.schema) return;
  try { S.schema = await busy("Reading object types from CCW (first time only, ~20 s)…", () => api("/api/schema")); renderAll(); }
  catch (e) { errorBox(e); }
}
function setModel(model, fresh) {
  const keepName = cur()?.name;
  S.model = model;
  if (fresh) { for (const k of Object.keys(S.dirty)) S.dirty[k].clear(); S.undo = []; S.redo = []; localStorage.removeItem(draftKey()); }
  S.screenId = (keepName && screens().find((s) => s.name === keepName)?.id) || screens().find((s) => s.editable)?.id || screens()[0]?.id || null;
  S.sel.clear(); S.tagEdit = null;
  renderAll();
}
const savePayload = (dryRun) => ({
  model: S.model, dryRun,
  save: { screens: [...S.dirty.screens], deleteScreens: [...S.dirty.deleteScreens], tags: [...S.dirty.tags], deleteTags: [...S.dirty.deleteTags] },
});
function resultHtml(r, extra = "") {
  const res = r.result ?? {};
  const li = (arr, cls) => (arr?.length ? `<ul>${arr.map((x) => `<li class="${cls}">${esc(x)}</li>`).join("")}</ul>` : "");
  return `${extra}
    ${res.errors?.length ? `<h4 class="err">Errors (${res.errors.length})</h4>${li(res.errors, "err")}` : `<p class="ok">No errors.</p>`}
    ${res.adjusted?.length ? `<h4 class="adj">Changed by CCW (${res.adjusted.length})</h4><p class="note">CCW stored a different value than requested:</p>${li(res.adjusted, "adj")}` : ""}
    ${r.warnings?.length ? `<h4 class="adj">Warnings</h4>${li(r.warnings, "adj")}` : ""}
    ${res.done?.length ? `<details><summary>Done (${res.done.length})</summary>${li(res.done, "")}</details>` : ""}
    ${r.backup ? `<p class="note">Backup taken first: <span class="mono">${esc(r.backup)}</span></p>` : ""}`;
}
async function save(dryRun) {
  if (!S.model || !anyDirty()) return;
  const issues = checkModel(S.model).filter((i) => !/exact type unknown/.test(i.msg));
  if (!dryRun && issues.length && !confirm(`${issues.length} warning(s) (objects off screen or bound to missing tags). Save anyway?`)) return;
  try {
    await ensureSchema();
    const r = await busy(dryRun ? "Checking the changes through CCW's API…" : "Saving to CCW: backup, write, read back (~45 s)…", () => api("/api/save", savePayload(dryRun)));
    if (!dryRun && r.model) setModel(r.model, true);
    showResult(dryRun ? "Check result (nothing saved)" : "Saved to CCW", resultHtml(r, dryRun ? "" : "<p>The screens are in the project. Open it in CCW and Build to verify.</p>"));
  } catch (e) { errorBox(e); }
}
$("btnLoad").onclick = load; $("btnLoad2").onclick = load;
$("btnCheck").onclick = () => save(true);
$("btnSave").onclick = () => save(false);
window.addEventListener("beforeunload", (e) => { if (anyDirty()) { saveDraft(); e.preventDefault(); } });

// ---------------- start ----------------
(async function start() {
  try {
    const st = await api("/api/state");
    S.solution = st.solution; S.path = st.path; S.plc = st.plcGlobals ?? [];
    $("projName").textContent = st.solution;
    document.title = `PanelView editor - ${st.solution}`;
    if (st.model) {
      S.model = st.model;
      const restored = restoreDraft(st.model.loadedAt);
      setModel(S.model, false);
      $("projSub").textContent = `Last loaded from CCW ${new Date(st.model.loadedAt).toLocaleString()}${restored ? " · unsaved edits restored from this browser" : ""} · ${st.model.platform.type} ${st.model.platform.width}×${st.model.platform.height}`;
      if (st.schemaCached) S.schema = await api("/api/schema");
      renderAll();
    } else renderAll();
  } catch (e) { errorBox(e); }
})();
