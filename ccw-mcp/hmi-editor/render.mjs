// PanelView object -> HTML. Shared by the screen editor (static preview) and the simulator's virtual
// PanelView (live values). Browser + Node, no DOM access: every function returns an HTML string.
//
//   renderObject(o, ctx)
//   ctx = {
//     imgUrl(name)    -> URL of a built-in image
//     childCount(type) -> schema child count (editor only, optional)
//     stateIndex(o)   -> which state of a multistate object to draw
//     value(tag)      -> live HMI tag value (simulator only; absent = editor preview with placeholders)
//     alarms          -> [{ time, text, active, acked, kind }] for AlarmList objects (simulator only)
//   }
import { colorToCss } from "./model.mjs";

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
export const truthy = (v) => v === true || /^(true|1)$/i.test(String(v ?? ""));

// CCW enum numbers (NOT always 0..n-1: BACKCOLOR = 2, BORDER_LINE = 4). Stored values are numbers or names.
export const EN = {
  align: { HLEFT_VTOP: 0, HLEFT_VCENTER: 1, HLEFT_VBOTTOM: 2, HCENTER_VTOP: 3, HCENTER_VCENTER: 4, HCENTER_VBOTTOM: 5, HRIGHT_VTOP: 6, HRIGHT_VCENTER: 7, HRIGHT_VBOTTOM: 8 },
  fill: { NONE: 0, BACKCOLOR: 2, HLINES: 3, VLINES: 4, FDIAGONAL: 5, BDIAGONAL: 6, CROSSHATCH: 7, DCROSSHATCH: 8 },
  border: { BORDER_NONE: 0, BORDER_RAISED: 1, BORDER_INSET: 2, BORDER_LINE: 4 },
  shape: { RECTANGLE: 0, ROUNDED_RECTANGLE: 1, CIRCLE: 2, ELLIPSE: 3 },
  stretch: { STRETCH_NONE: 0, STRETCH_STRETCH: 1, STRETCH_FIT: 2, STRETCH_FITIFLARGER: 3 },
  orient: { ORIENTATION_AUTO: 0, ORIENTATION_LEFT: 1, ORIENTATION_BOTTOM: 2, ORIENTATION_RIGHT: 3, ORIENTATION_TOP: 4 },
};
export function ev(value, map) {
  if (value === undefined || value === null || value === "") return -1;
  if (/^-?\d+$/.test(String(value))) return Number(value);
  const k = Object.keys(map).find((n) => n.toLowerCase() === String(value).toLowerCase());
  return k === undefined ? -1 : map[k];
}

const ALIGN_H = ["flex-start", "flex-start", "flex-start", "center", "center", "center", "flex-end", "flex-end", "flex-end"];
const ALIGN_V = ["flex-start", "center", "flex-end"];
const TEXT_ALIGN = ["left", "left", "left", "center", "center", "center", "right", "right", "right"];

export function textStyle(p, fallbackColor = "#000") {
  const a = ev(p.Alignment, EN.align);
  const ai = a < 0 ? 4 : a;
  return `justify-content:${ALIGN_H[ai] ?? "center"};align-items:${ALIGN_V[ai % 3]};text-align:${TEXT_ALIGN[ai] ?? "center"};` +
    `font-family:${esc(p["Font Name"] || "Arial")},sans-serif;font-size:${num(p["Font Size"], 14)}px;font-weight:${truthy(p["Font Bold"]) ? 700 : 400};` +
    `font-style:${truthy(p["Font Italic"]) ? "italic" : "normal"};text-decoration:${truthy(p["Font Underline"]) ? "underline" : "none"};` +
    `color:${p["Text Color"] !== undefined && p["Text Color"] !== "" ? colorToCss(p["Text Color"]) : fallbackColor};` +
    `white-space:${truthy(p["Word Wrap"] ?? "True") ? "pre-wrap" : "pre"};padding:2px 4px;`;
}
export function boxStyle(p, bgProp = "Background Color") {
  const fill = ev(p["Background Fill Style"], EN.fill);
  const bg = fill === 0 || p[bgProp] === undefined ? "transparent" : colorToCss(p[bgProp]);
  const bs = ev(p["Border Style"], EN.border);
  const bw = num(p["Border Width"], 0);
  const bc = truthy(p["Use Background Color for Border"]) ? bg : colorToCss(p["Border Color"]);
  const border = bs > 0 && bw > 0 ? `border:${bw}px solid ${bc};` : "";
  const shadow = bs === 1 ? "box-shadow:inset 1px 1px rgba(255,255,255,.35),inset -2px -2px rgba(0,0,0,.35);" : bs === 2 ? "box-shadow:inset 2px 2px rgba(0,0,0,.35);" : "";
  const shape = ev(p.Shape, EN.shape);
  const radius = shape === 1 ? `border-radius:${num(p["Corner Radius"], 12)}px;` : shape >= 2 ? "border-radius:50%;" : "";
  return `background:${bg};${border}${shadow}${radius}box-sizing:border-box;`;
}

/** Formats a number the way a numeric display shows it (fixed decimals; '*' when it does not fit). */
export function formatNumber(v, digits = 6, decimals = 0) {
  if (v === undefined || v === null || v === "") return "----";
  const n = typeof v === "boolean" ? Number(v) : Number(v);
  if (!Number.isFinite(n)) return "----";
  const s = n.toFixed(Math.max(0, decimals));
  return digits > 0 && s.replace("-", "").length > digits + (decimals ? 1 : 0) ? "*".repeat(Math.max(1, digits)) : s;
}

const EMBED = /\/\*([A-Z]):(\d+)\s+([^\s*]+)([^*]*)\*\//g;
/** Text with embedded tags: "/*N:5 Tank_Level NOFILL DP:1*\/". Editor: shows «Tag»; live: shows the value. */
export function embedded(t, value) {
  return esc(t ?? "").replace(EMBED, (_, kind, width, tag, rest) => {
    if (!value) return `<span class="tagref">«${esc(tag)}»</span>`;
    const v = value(tag);
    if (kind === "N") { const dp = /DP:(\d+)/.exec(rest); return esc(formatNumber(v, Number(width) || 0, dp ? Number(dp[1]) : 0)); }
    return esc(v === undefined ? "" : typeof v === "boolean" ? (v ? "1" : "0") : String(v));
  });
}

function imgHtml(ctx, name, stretch) {
  const fit = ["none", "fill", "contain", "scale-down"][Math.max(0, ev(stretch, EN.stretch))] ?? "contain";
  return `<img src="${esc(ctx.imgUrl(name))}" alt="${esc(name)}" draggable="false" style="object-fit:${fit}" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'ph',textContent:'image: '+this.alt+' (not a built-in image - only visible in CCW)'}))">`;
}

export const STATEFUL = /PushButton|MultistateIndicator|EnableSecurity|ListIndicator/;

/** Tag that drives what a stateful/numeric object shows. */
export function displayTag(o) {
  const p = o.props;
  return p["Indicator Tag"] || p["Read Tag"] || p["Write Tag"] || "";
}

export function renderObject(o, ctx) {
  const p = o.props, t = o.type, w = num(p.Width), h = num(p.Height);
  const live = typeof ctx.value === "function" ? ctx.value : null;
  if (STATEFUL.test(t) && o.states?.length) {
    const st = o.states[Math.max(0, Math.min(ctx.stateIndex(o), o.states.length - 1))] ?? {};
    const sp = { ...p, ...st };
    const bg = st.Color !== undefined ? colorToCss(st.Color) : colorToCss(p["Background Color"]);
    const img = st["Image Name"] ? imgHtml(ctx, st["Image Name"], st["Image Stretch Mode"]) : "";
    const blink = live && truthy(st.Blink) ? " blink" : "";
    return `<div class="fill${blink}" style="${boxStyle({ ...p, "Background Fill Style": "1" })};background:${bg};${textStyle(sp, "#fff")}">${img ? `<div style="position:absolute;inset:0">${img}</div>` : ""}<span style="position:relative">${embedded(st.Text, live)}</span></div>`;
  }
  if (/^(Numeric(Display|Entry|IncrDecr))$/.test(t)) {
    const dig = num(p["Number of Digits"] ?? p["Numeric Field Width"], 6), dec = num(p["Number of Decimal Places"], 0);
    const val = live ? formatNumber(live(displayTag(o)), dig, dec) : "8".repeat(Math.max(1, dig - dec - (dec ? 1 : 0))) + (dec ? "." + "8".repeat(dec) : "");
    return `<div class="fill" style="${boxStyle(p)}${textStyle(p, "#fff")}" title="${esc(displayTag(o))}">${esc(val)}</div>`;
  }
  if (/^String(Display|Entry)$/.test(t)) return `<div class="fill" style="${boxStyle(p)}${textStyle(p, "#fff")}">${live ? esc(live(displayTag(o)) ?? "") : "ABCDEF"}</div>`;
  if (t === "Image") return p["Image Name"] ? imgHtml(ctx, p["Image Name"], p["Image Stretch Mode"]) : `<div class="ph">Image (no image chosen)</div>`;
  if (t === "BarGraph") {
    const dir = ev(p["Fill From Direction"], EN.orient);
    const d = dir <= 0 ? (h >= w ? 2 : 1) : dir;
    let frac = 0.6;
    if (live) {
      const min = num(p["Minimum Value"], 0), max = num(p["Maximum Value"], 100);
      frac = Math.max(0, Math.min(1, (num(live(p["Read Tag"])) - min) / Math.max(1e-9, max - min)));
    }
    const pc = `${(frac * 100).toFixed(1)}%`;
    const side = { 1: `left:0;top:0;bottom:0;width:${pc}`, 2: `left:0;right:0;bottom:0;height:${pc}`, 3: `right:0;top:0;bottom:0;width:${pc}`, 4: `left:0;right:0;top:0;height:${pc}` }[d];
    return `<div class="fill" style="${boxStyle(p)}"><div style="position:absolute;${side};background:${colorToCss(p["Foreground Color"])}"></div></div>`;
  }
  if (t === "AnalogGauge" || t === "CircularScale") {
    let frac = 0.7;
    const needle = o.states?.[0] ?? {};
    if (live && needle["Read Tag"]) {
      const min = num(p["Minimum Value"] ?? needle["Minimum Value"], 0), max = num(p["Maximum Value"] ?? needle["Maximum Value"], 100);
      frac = Math.max(0, Math.min(1, (num(live(needle["Read Tag"])) - min) / Math.max(1e-9, max - min)));
    }
    const a = (-225 + frac * 270) * Math.PI / 180;
    return `<div class="fill" style="${boxStyle(p)}"></div><svg viewBox="0 0 100 100" preserveAspectRatio="none"><circle cx="50" cy="50" r="44" fill="none" stroke="#9aa" stroke-width="3"/>` +
      Array.from({ length: 11 }, (_, i) => { const b = (-225 + i * 27) * Math.PI / 180; return `<line x1="${50 + 36 * Math.cos(b)}" y1="${50 + 36 * Math.sin(b)}" x2="${50 + 44 * Math.cos(b)}" y2="${50 + 44 * Math.sin(b)}" stroke="#677" stroke-width="2"/>`; }).join("") +
      (t === "AnalogGauge" ? `<line x1="50" y1="50" x2="${(50 + 32 * Math.cos(a)).toFixed(2)}" y2="${(50 + 32 * Math.sin(a)).toFixed(2)}" stroke="#d33" stroke-width="3"/><circle cx="50" cy="50" r="4" fill="#333"/>` : "") + `</svg>`;
  }
  if (t === "LinearScale") return `<svg viewBox="0 0 100 100" preserveAspectRatio="none">${Array.from({ length: 11 }, (_, i) => `<line x1="${h > w ? 60 : i * 10}" y1="${h > w ? i * 10 : 40}" x2="${h > w ? 100 : i * 10}" y2="${h > w ? i * 10 : 0}" stroke="${colorToCss(p["Line Color"] ?? 0)}" stroke-width="1.5" vector-effect="non-scaling-stroke"/>`).join("")}</svg>`;
  if (t === "AlarmList" && ctx.alarms) {
    const rows = ctx.alarms.map((a) => `<tr class="${a.active ? (a.kind === "warning" ? "warn" : "alm") : "rtn"}${a.acked ? " acked" : ""}"><td>${esc(a.time)}</td><td>${esc(a.text)}</td><td>${a.active ? (a.acked ? "ACK" : "ACTIVE") : "cleared"}</td></tr>`).join("");
    return `<div class="fill alarmlist" style="${boxStyle(p)}"><table><thead><tr><th>Time</th><th>Message</th><th>State</th></tr></thead><tbody>${rows || '<tr><td colspan="3" class="none">No alarms</td></tr>'}</tbody></table></div>`;
  }
  if (/^(Text|AlertMessage|AlarmMessage)$/.test(t) || (p.Text !== undefined && !ctx.childCount?.(t))) {
    return `<div class="fill" style="${boxStyle(p)}${textStyle(p, "#000")}">${embedded(p.Text, live)}</div>`;
  }
  if (/^(Rectangle|RoundedRectangle|Ellipse|Polygon|Border|Arc|Wedge|Line|Polyline|FreeForm)$/.test(t)) {
    const stroke = colorToCss(p["Line Color"] ?? p["Border Color"] ?? 0), sw = num(p["Line Width"] ?? p["Border Width"], 1);
    const fill = ev(p["Background Fill Style"], EN.fill) === 0 || p["Background Color"] === undefined ? "none" : colorToCss(p["Background Color"]);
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
  if (p.Text !== undefined) return `<div class="fill" style="${boxStyle(p)}${textStyle(p, "#fff")}">${embedded(p.Text, live)}</div>`;
  return `<div class="ph">${esc(t)}<br>${esc(p.Name ?? "")}</div>`;
}
