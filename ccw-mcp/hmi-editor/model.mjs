// HMI editor model - shared by the editor server (Node) and the browser UI. No Node imports.
//
//   hmi-dump tree  --dumpToModel-->  model  --toSaveSpec(schema)-->  bridge hmi-apply args
//
// model = {
//   platform: { type, width, height },
//   controllers: ["PLC-1"],
//   tags:    [{ name, kind: "external"|"memory", props: {raw CCW props} }],          ($Sys tags are left out)
//   alarms:  [{raw CCW alarm props: Trigger, Message, Value, Ack, ...}],
//   screens: [{ id, name, origName, kind: "screen"|"diagnostics"|"alarm banner", editable, props: {raw},
//               objects: [{ id, type, exact, props: {raw}, states: [{raw}] }] }],
// }
// Raw props use CCW display names ("Write Tag", "Left") and string values exactly as hmi-dump returns them.
import { objectType } from "../src/hmi.mjs";

// ---------- colors ----------
/** Windows COLORREF (0x00BBGGRR, number or numeric string) -> "#rrggbb". */
export function colorToCss(c) {
  const n = Number(c);
  if (!Number.isFinite(n)) return "#000000";
  const r = n & 0xff, g = (n >> 8) & 0xff, b = (n >> 16) & 0xff;
  return "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
/** "#rrggbb" -> COLORREF number. */
export function cssToColor(hex) {
  const n = parseInt(String(hex).replace("#", ""), 16);
  return ((n & 0xff) << 16) | (n & 0xff00) | ((n >> 16) & 0xff);
}

// ---------- platform ----------
/** PanelView 800 screen size from the platform type (2711R-T4T 480x272, T7T 800x480, T10T 800x600). */
export function screenSize(platformType) {
  const m = /T(4|7|10)T/i.exec(platformType ?? "");
  return { 4: { width: 480, height: 272 }, 7: { width: 800, height: 480 }, 10: { width: 800, height: 600 } }[m?.[1]] ?? { width: 800, height: 600 };
}

// ---------- object types ----------
const ACTION_TEXT = {
  "Next": "NextScreen", "Prev": "PrevScreen", "Change Password": "ChangePassword", "Download": "RecipeDownload", "Goto Config": "GotoConfig",
  "Login": "Login", "Logout": "Logout", "Reset Password": "ResetPassword", "Restore": "RecipeRestore", "Save": "RecipeSave", "Upload": "RecipeUpload",
  "Ack All": "AckAll", "Clear All Alarms": "ClearAllAlarms", "Clear All Alerts": "ClearAllAlerts", "Ack": "Ack", "Clear": "Clear", "Close": "Close", "OK": "OK",
};
const NAME_PREFIX = [
  [/^Line_/i, "Line"], [/^Polyline_/i, "Polyline"], [/^FreeForm_/i, "FreeForm"], [/^Polygon_/i, "Polygon"], [/^Rectangle_/i, "Rectangle"],
  [/^Ellipse_/i, "Ellipse"], [/^Arc_/i, "Arc"], [/^Wedge_/i, "Wedge"], [/^RecipeSelector_/i, "RecipeSelector"], [/^RecipeDataSelector_/i, "DataSetSelector"],
];

/**
 * Exact CCW EnumPanelDeviceType for a dumped object, or the best guess with exact=false.
 * hmi.mjs objectType() narrows by properties; groups are split here by child count, default text or default name.
 */
export function resolveType(props, childCount = 0) {
  let t = objectType(props);
  if (t === "Border" && childCount) t = "AnalogGauge";
  if (/^[A-Z][A-Za-z]+$/.test(t)) return { type: t, exact: true };
  if (t === "MaintainedPushButton|MultistatePushButton") return { type: childCount === 3 ? "MaintainedPushButton" : "MultistatePushButton", exact: true };
  if (t === "RecipeSelector|DataSetSelector") {
    const hit = NAME_PREFIX.find(([re]) => re.test(props.Name ?? ""));
    return hit ? { type: hit[1], exact: true } : { type: "RecipeSelector", exact: false };
  }
  if (t.startsWith("button (")) {
    const hit = ACTION_TEXT[(props.Text ?? "").trim()];
    return hit ? { type: hit, exact: true } : { type: "GotoConfig", exact: false };
  }
  if (t.startsWith("Text")) return { type: "Text", exact: true };
  if (t.startsWith("shape (")) {
    const hit = NAME_PREFIX.find(([re]) => re.test(props.Name ?? ""));
    return hit ? { type: hit[1], exact: true } : { type: "Rectangle", exact: false };
  }
  return { type: t, exact: false };
}

// ---------- dump -> model ----------
let seq = 0;
export const newId = (p = "o") => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`;

const isScreenNode = (p) => !!p.Name && ("Screen Number" in p || "Focus Cursor Color" in p);
const screenKind = (p) => ("Screen Number" in p ? "screen" : "Display Error Alert" in p ? "diagnostics" : "Use Alarm Colors" in p ? "alarm banner" : "system");

export function dumpToModel(data) {
  const model = { platform: null, controllers: [], tags: [], alarms: [], screens: [] };
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    const p = n.props || {};
    if (p.PlatformType) model.platform = { type: p.PlatformType, ...screenSize(p.PlatformType) };
    if (p.Device_Name) model.controllers.push(p.Device_Name);
    if (p["Tag Name"] && !p["Tag Name"].startsWith("$")) model.tags.push({ name: p["Tag Name"], kind: "Address" in p || "Controller" in p ? "external" : "memory", props: { ...p } });
    if (p.Trigger !== undefined && p.Message !== undefined) model.alarms.push({ ...p }); // PanelView alarm (used by the simulator)
    if (isScreenNode(p)) {
      const kind = screenKind(p);
      model.screens.push({
        id: newId("s"), name: p.Name, origName: p.Name, kind, editable: kind === "screen", props: { ...p },
        objects: (Array.isArray(n.children) ? n.children : []).map((o) => {
          const kids = Array.isArray(o.children) ? o.children : [];
          const { type, exact } = resolveType(o.props || {}, kids.length);
          return { id: newId(), type, exact, props: { ...(o.props || {}) }, states: kids.map((k) => ({ ...(k.props || {}) })) };
        }),
      });
      return;
    }
    if (Array.isArray(n.children)) n.children.forEach(walk);
  };
  walk(data);
  model.platform ??= { type: "unknown", ...screenSize("") };
  model.screens.sort((a, b) => (Number(a.props["Screen Number"] ?? -1)) - (Number(b.props["Screen Number"] ?? -1)));
  return model;
}

// ---------- schema ----------
/** Parses a schema type string: "Int32", "enum EnumShape {RECTANGLE,...}", "Nullable`1", "Boolean" ... */
export function parsePropType(t = "") {
  const m = /^enum (\w+) \{(.*)\}$/.exec(t);
  if (m) {
    // "A=0,B=4" (current bridge: real values) or "A,B" (older schema: values = position)
    const items = m[2] ? m[2].split(",") : [];
    return { kind: "enum", name: m[1], options: items.map((s) => s.split("=")[0]), values: items.map((s, i) => (s.includes("=") ? Number(s.split("=")[1]) : i)) };
  }
  if (t === "Boolean") return { kind: "bool" };
  if (t === "String") return { kind: "string" };
  if (/^(U?Int(16|32|64)|Byte|SByte)$/.test(t)) return { kind: "int" };
  if (/^(Double|Single|Decimal)$/.test(t)) return { kind: "number" };
  if (t.startsWith("Nullable")) return { kind: "nullable" };
  return { kind: "complex", name: t };
}

/** Stored enum value (number, numeric string or name) -> option name, using a parsed enum type. */
export function enumName(value, t) {
  if (value === undefined || value === null || value === "" || t?.kind !== "enum") return null;
  if (/^-?\d+$/.test(String(value))) { const i = t.values.indexOf(Number(value)); return i >= 0 ? t.options[i] : null; }
  return t.options.find((o) => o.toLowerCase() === String(value).toLowerCase()) ?? null;
}

const slimProps = (list = []) => list.filter((p) => typeof p === "object").map((p) => ({ name: p.name, type: p.type, write: p.write, default: p.value ?? null }));

/** Bridge hmi-schema {probeDevices:true} result -> what the editor needs. */
export function reduceSchema(raw) {
  const devices = {};
  for (const [type, v] of Object.entries(raw.devices ?? {})) {
    if (typeof v !== "object") continue;
    devices[type] = { props: slimProps(v.props), childCount: v.children?.length ?? 0, children: (v.children ?? []).map((c) => slimProps(c.props)) };
  }
  return {
    screen: slimProps(typeof raw.scratchScreen === "object" ? raw.scratchScreen.props : []),
    devices,
    systemImages: raw.systemImages ?? [],
    appImages: raw.appImages ?? [],
    unavailable: Object.entries(raw.devices ?? {}).filter(([, v]) => typeof v !== "object").map(([k]) => k),
  };
}

/** Props of a new object of `type`, from the schema defaults (Left/Top/Name overridden by the caller). */
export function defaultObject(schema, type, over = {}) {
  const d = schema.devices[type];
  if (!d) throw new Error(`unknown object type ${type}`);
  const props = {};
  for (const p of d.props) if (p.default !== null && parsePropType(p.type).kind !== "complex") props[p.name] = String(p.default);
  const states = d.children.map((list) => Object.fromEntries(list.filter((p) => p.default !== null && parsePropType(p.type).kind !== "complex").map((p) => [p.name, String(p.default)])));
  return { id: newId(), type, exact: true, props: { ...props, ...over }, states, isNew: true };
}

// ---------- model -> hmi-apply ----------
/** Keeps only properties the schema lists as writable; drops empty values for non-string types. */
export function writableProps(schemaProps = [], props = {}) {
  const byName = new Map(schemaProps.map((p) => [p.name.toLowerCase(), p]));
  const out = {};
  for (const [k, v] of Object.entries(props)) {
    const s = byName.get(k.toLowerCase());
    if (!s || !s.write) continue;
    const kind = parsePropType(s.type).kind;
    if (kind === "complex") continue;
    if ((v === "" || v === null || v === undefined) && kind !== "string") continue;
    out[s.name] = v;
  }
  return out;
}

/**
 * Builds bridge hmi-apply args from the model.
 * save = { screens: [screen ids to write], deleteScreens: [names], tags: [tag names to upsert], deleteTags: [names] }
 * Screens are written whole (replace by name); a renamed screen also deletes its old name.
 */
export function toSaveSpec(model, schema, save = {}, dryRun = false) {
  const spec = { dryRun, deleteScreens: [...(save.deleteScreens ?? [])], deleteTags: [...(save.deleteTags ?? [])], externalTags: [], memoryTags: [], screens: [] };
  const warnings = [];
  for (const name of save.tags ?? []) {
    const t = model.tags.find((x) => x.name === name);
    if (!t) continue;
    const props = { ...t.props, "Tag Name": t.name };
    // tag props have no schema in the device probe: send the known writable ones
    const keep = ["Tag Name", "Controller", "Address", "Data Type", "Description", "Access", "Update Rate", "MinValue", "MaxValue", "Scaling", "RawMin", "RawMax", "ScaledMin", "ScaledMax", "Initial Value", "Retentive"];
    const clean = Object.fromEntries(Object.entries(props).filter(([k, v]) => keep.includes(k) && v !== "" && v !== null && v !== undefined));
    (t.kind === "memory" ? spec.memoryTags : spec.externalTags).push({ props: clean });
  }
  for (const id of save.screens ?? []) {
    const s = model.screens.find((x) => x.id === id);
    if (!s || !s.editable) continue;
    if (s.origName && s.origName.toLowerCase() !== s.name.toLowerCase() && !spec.deleteScreens.includes(s.origName)) spec.deleteScreens.push(s.origName);
    spec.screens.push({
      replace: true,
      props: writableProps(schema.screen, { ...s.props, Name: s.name }),
      objects: s.objects.map((o) => {
        const d = schema.devices[o.type];
        if (!d) { warnings.push(`${s.name}/${o.props.Name}: type ${o.type} cannot be created on a screen - skipped`); return null; }
        if (!o.exact) warnings.push(`${s.name}/${o.props.Name}: exact CCW type unknown, recreated as ${o.type}`);
        return {
          type: o.type,
          props: writableProps(d.props, o.props),
          states: (o.states ?? []).slice(0, d.childCount || o.states.length).map((st, i) => ({ props: writableProps(d.children[i] ?? d.children[0] ?? [], st) })),
        };
      }).filter(Boolean),
    });
  }
  return { spec, warnings };
}

// ---------- checks ----------
const num = (v) => Number(v ?? 0);
/** Editor-side checks: objects off the screen, bindings to tags the HMI doesn't have. */
export function checkModel(model) {
  const issues = [];
  const tags = new Set(model.tags.map((t) => t.name.toLowerCase()));
  const { width, height } = model.platform;
  for (const s of model.screens) {
    if (!s.editable) continue;
    for (const o of s.objects) {
      const p = o.props, where = `${s.name} / ${p.Name ?? o.type}`;
      if (num(p.Left) < 0 || num(p.Top) < 0 || num(p.Left) + num(p.Width) > width || num(p.Top) + num(p.Height) > height) issues.push({ screen: s.id, object: o.id, msg: `${where}: outside the ${width}x${height} screen` });
      const bind = [...Object.entries(p), ...(o.states ?? []).flatMap((st) => Object.entries(st))];
      for (const [k, v] of bind) if (/tag$/i.test(k) && v && !String(v).startsWith("$") && !tags.has(String(v).toLowerCase())) issues.push({ screen: s.id, object: o.id, msg: `${where}: ${k} '${v}' is not an HMI tag` });
      if (!o.exact) issues.push({ screen: s.id, object: o.id, msg: `${where}: exact type unknown (shown as ${o.type})` });
    }
  }
  return issues;
}
