// Summarize the PanelView 800 property tree that bridge `hmi-dump` returns
// ({ key, props, children } nodes, all property values are strings).
// The tree carries no object-type field, so object types are inferred from their properties.

const num = (v) => (v === undefined || v === "" ? undefined : Number(v));

/** Tag names embedded in object text, e.g. "/*S:0 $SysAlarmMsg SPACEFILL*\/" or "/*N:5 Tank_Level NOFILL DP:1*\/". */
export function embeddedTags(text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(/\/\*[A-Z]:\d+\s+([^\s*]+)/g)) out.push(m[1]);
  return out;
}

// A property only one panel-device type has -> that type's EnumPanelDeviceType name (what hmi-apply takes).
// Derived from bridge `hmi-schema {probeDevices:true}` on CCW 22 (one device of every type, property lists compared).
const UNIQUE_PROP = [
  ["Hold Time (msec)", "MomentaryPushButton"], ["Ignore Handshake While Off Screen", "LatchedPushButton"],
  ["Coarse Step", "NumericIncrDecr"], ["Key Type", "Key"], ["Decimal Point", "NumericEntry"], ["Password", "StringEntry"],
  ["Write Value Type", "ListSelector"], ["Display Screen", "ScreenSelector"], ["Number of Digits", "NumericDisplay"],
  ["Fixed Length", "StringDisplay"], ["Tick Mark Direction", "LinearScale"], ["Radius", "CircularScale"],
  ["Animation Option", "MultistateIndicator"], ["Fill From Direction", "BarGraph"], ["List Selection Foreground Color", "ListIndicator"],
  ["Timespan", "Trend"], ["Alarm Message Header", "AlarmList"], ["View Only", "RecipeTable"], ["Print Type", "Print"],
  ["Subject", "Email"], ["Needles", "AnalogGauge"], ["Screen", "GotoScreen"],
];

/**
 * Object type, as a CCW EnumPanelDeviceType name where the stored properties identify it. Types with identical
 * property lists come back as "A|B|..." groups; the last resort is a coarse kind (button, text, image, shape).
 */
export function objectType(p) {
  for (const [prop, type] of UNIQUE_PROP) if (prop in p) return type;
  if ("Write Tag" in p && "Indicator Tag" in p) return "MaintainedPushButton|MultistatePushButton";
  if ("Number of Visible Rows" in p) return "RecipeSelector|DataSetSelector";
  if ("Current Displayed State" in p && "Function Key" in p) return "EnableSecurity";
  if (/\$SysAlertMsg/.test(p.Text ?? "")) return "AlertMessage";
  if (/\$SysAlarmMsg/.test(p.Text ?? "")) return "AlarmMessage";
  if ("Function Key" in p || "Enable Touch" in p) {
    // Diagnostics/Alarm Banner buttons and the action buttons (Goto Config, Login, Next Screen, Recipe ...) share properties
    return "button (Ack|Clear|Close|OK|AckAll|ClearAll*|NextScreen|PrevScreen|GotoConfig|Login|Logout|ChangePassword|ResetPassword|Recipe*)";
  }
  if ("Text" in p) return embeddedTags(p.Text).length ? "Text (with embedded tags)" : "Text";
  if ("Image Name" in p) return "Image";
  if ("Corner Radius" in p && "Line Color" in p) return "RoundedRectangle";
  if ("Border Style" in p && "Shape" in p && !("Line Color" in p)) return "Border";
  if ("Line Color" in p || "Line Width" in p) return "shape (Line|Polyline|FreeForm|Polygon|Rectangle|Ellipse|Arc|Wedge|Border)";
  return "object";
}

function summarizeObject(n) {
  const p = n.props || {};
  const kidNodes = Array.isArray(n.children) ? n.children : [];
  let type = objectType(p);
  // An analog gauge's "Needles" list isn't in the stored props, so it looks like a Border - but a Border has no children.
  if (type === "Border" && kidNodes.length) type = "AnalogGauge";
  const o = { name: p.Name ?? null, type, left: num(p.Left), top: num(p.Top), width: num(p.Width), height: num(p.Height) };
  if (p.Text) o.text = p.Text;
  if (p["Image Name"]) o.image = p["Image Name"];
  if (p["Function Key"]) o.functionKey = p["Function Key"];
  if (p.Description) o.description = p.Description;
  const tags = {};
  for (const [k, v] of Object.entries(p)) if (/tag$/i.test(k) && v) tags[k] = v;
  embeddedTags(p.Text).forEach((t, i) => { tags[`Text embedded #${i + 1}`] = t; });
  // Tags bound on child objects: a gauge needle's Read Tag, a trend pen's tag, a state's embedded text ...
  kidNodes.forEach((k, i) => {
    const kp = k.props || {};
    for (const [key, v] of Object.entries(kp)) if (/tag$/i.test(key) && v) tags[`child ${i + 1} ${key}`] = v;
    embeddedTags(kp.Text).forEach((t, j) => { tags[`child ${i + 1} Text embedded #${j + 1}`] = t; });
  });
  if (Object.keys(tags).length) o.tags = tags;
  if (kidNodes.length) {
    o.children = kidNodes.length; // states, needles, pens ...
    const states = kidNodes.map((k) => k.props || {}).filter((kp) => "State" in kp || "Value" in kp);
    if (states.length) o.states = states.map((kp) => Object.fromEntries(Object.entries({ value: kp.Value, text: kp.Text, color: kp.Color }).filter(([, v]) => v !== undefined && v !== "")));
  }
  return o;
}

function screenKind(p) {
  if ("Screen Number" in p) return "screen";
  if ("Display Error Alert" in p) return "diagnostics";
  if ("Use Alarm Colors" in p) return "alarm banner";
  return "system";
}

const isScreen = (p) => !!p.Name && ("Screen Number" in p || "Focus Cursor Color" in p);

export function summarizeHmi(data) {
  const out = { platform: null, comms: [], tags: [], screens: [], other: [] };
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    const p = n.props || {};
    if (p.PlatformType) out.platform = { type: p.PlatformType, version: p.PlatformVersion, software: p.SoftwareVersion };
    if (p.protocol) out.comms.push({ protocol: p.protocol });
    if (p.Device_Name) out.comms.push({ device: p.Device_Name, model: p.Device_ModelInfo_Model });
    if (p["Tag Name"]) out.tags.push({ name: p["Tag Name"], controller: p.Controller || null, address: p.Address || null, dataType: p["Data Type"], access: p.Access, description: p.Description || null });
    if (isScreen(p)) {
      const s = { name: p.Name, kind: screenKind(p), number: num(p["Screen Number"]) ?? null };
      if (p.Description) s.description = p.Description;
      if (p["Access Rights"]) s.accessRights = p["Access Rights"];
      if (s.kind !== "screen") Object.assign(s, { left: num(p.Left), top: num(p.Top), width: num(p.Width), height: num(p.Height) });
      s.objects = Array.isArray(n.children) ? n.children.map(summarizeObject) : [];
      if (typeof n.children === "string") s.objectsTruncated = n.children; // depth limit hit
      out.screens.push(s);
      return; // objects are summarized above, don't walk into them
    }
    if (Array.isArray(n.children)) n.children.forEach(walk);
  };
  walk(data);
  out.screens.sort((a, b) => (a.number ?? -1) - (b.number ?? -1));
  return out;
}

/** Object tag bindings that name neither a known HMI tag nor a $Sys system tag. */
export function unknownScreenTags(summary) {
  const known = new Set(summary.tags.map((t) => t.name.toLowerCase()));
  const res = [];
  for (const s of summary.screens) for (const o of s.objects) for (const [prop, tag] of Object.entries(o.tags ?? {})) {
    if (tag.startsWith("$")) continue;
    if (!known.has(tag.toLowerCase())) res.push({ screen: s.name, object: o.name, property: prop, tag });
  }
  return res;
}

// ---------- write spec (ccw_hmi_write -> bridge hmi-apply) ----------

/** IEC/Micro800 data type -> PanelView tag data type (EnumTagDataType = VARIANT code name). */
export const HMI_DATA_TYPE = {
  BOOL: "MvVT_BOOL", SINT: "MvVT_I1", USINT: "MvVT_UI1", BYTE: "MvVT_UI1", INT: "MvVT_I2", UINT: "MvVT_UI2", WORD: "MvVT_UI2",
  DINT: "MvVT_I4", UDINT: "MvVT_UI4", DWORD: "MvVT_UI4", REAL: "MvVT_R4", STRING: "MvVT_BSTR",
};

/** "#RRGGBB" -> Windows COLORREF (0x00BBGGRR), the format every PanelView color property uses. */
export function colorRef(v) {
  if (typeof v !== "string" || !/^#[0-9a-f]{6}$/i.test(v)) return v;
  const n = parseInt(v.slice(1), 16);
  return ((n & 0xff) << 16) | (n & 0xff00) | (n >> 16);
}

const colors = (props = {}) => Object.fromEntries(Object.entries(props).map(([k, v]) => [k, /colou?r/i.test(k) ? colorRef(v) : v]));

/**
 * Friendly HMI write input -> bridge hmi-apply args.
 *  tags:    [{ name, address, dataType (IEC, e.g. REAL), controller, description, access, props }]  (external tags)
 *  memory:  [{ name, dataType, description, props }]                                               (memory tags)
 *  screens: [{ name, number, replace, props, objects: [{ type, name, left, top, width, height, props, states:[props], stateCount }] }]
 *  alarms:  [{ trigger (HMI tag), message, kind: "fault"|"warning", ack, props }]  (replaceAlarms: delete all existing first)
 *  deleteScreens / deleteTags: names
 * `props` are raw CCW property names ("Write Tag", "Font Size" ...) and win over the friendly fields.
 * stateCount includes the error state (the last one): a 3-value indicator has stateCount 4.
 */
export const ALARM_COLORS = { fault: { back: "#D20000", fore: "#FFFFFF" }, warning: { back: "#F0B400", fore: "#000000" } };

export function toApplySpec({ tags = [], memory = [], screens = [], alarms = [], replaceAlarms = false, deleteScreens = [], deleteTags = [], dryRun = false }, { defaultController = "PLC-1", plcType = () => null } = {}) {
  const dt = (t, address) => {
    const iec = (t ?? plcType(address) ?? "").toUpperCase();
    return HMI_DATA_TYPE[iec] ?? (iec.startsWith("MVVT_") ? t : undefined);
  };
  const drop = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
  return {
    dryRun,
    deleteScreens, deleteTags, replaceAlarms,
    alarms: alarms.map((a) => {
      const c = ALARM_COLORS[a.kind ?? "fault"] ?? ALARM_COLORS.fault;
      return { props: colors(drop({ Trigger: a.trigger, "Alarm Type": "ALARM_BIT", "Edge Detection": "ALARM_LEVEL", Value: 1, Message: a.message, Ack: a.ack ?? false, Display: true, Log: true, "Back Color": c.back, "Fore Color": c.fore, ...a.props })) };
    }),
    externalTags: tags.map((t) => ({ props: drop({ "Tag Name": t.name, Controller: t.controller ?? defaultController, Address: t.address, "Data Type": dt(t.dataType, t.address), Description: t.description, Access: t.access, ...t.props }) })),
    memoryTags: memory.map((t) => ({ props: drop({ "Tag Name": t.name, "Data Type": dt(t.dataType), Description: t.description, ...t.props }) })),
    screens: screens.map((s) => ({
      replace: !!s.replace,
      props: colors(drop({ Name: s.name, "Screen Number": s.number, ...s.props })),
      objects: (s.objects ?? []).map((o) => drop({
        type: o.type,
        props: colors(drop({ Name: o.name, Left: o.left, Top: o.top, Width: o.width, Height: o.height, ...o.props })),
        states: (o.states ?? []).map((st) => ({ props: colors(st) })),
        stateCount: o.stateCount,
      })),
    })),
  };
}

/** Problems a PanelView build would trip over: objects off the 800x600 (T10) canvas, tag bindings to undefined tags. */
export function checkWriteSpec(spec, { width = 800, height = 600, knownTags = [] } = {}) {
  const issues = [];
  const tags = new Set([...knownTags, ...spec.externalTags.map((t) => t.props["Tag Name"]), ...spec.memoryTags.map((t) => t.props["Tag Name"])].filter(Boolean).map((t) => t.toLowerCase()));
  const unknown = (v) => typeof v === "string" && v && !v.startsWith("$") && !tags.has(v.toLowerCase());
  // CCW validation 4002: object names must be unique across the whole application, not just per screen.
  // (Only the screens in this write are checked; names on untouched screens can still clash.)
  const named = new Map();
  for (const s of spec.screens) for (const o of s.objects) {
    const p = o.props, where = `${s.props.Name}/${p.Name ?? o.type}`;
    if (p.Left < 0 || p.Top < 0 || p.Left + (p.Width ?? 0) > width || p.Top + (p.Height ?? 0) > height) issues.push(`${where}: outside the ${width}x${height} screen`);
    const bags = [p, ...(o.states ?? []).map((st) => st.props ?? {})];
    for (const bag of bags) for (const [k, v] of Object.entries(bag)) if (/tag$/i.test(k) && unknown(v)) issues.push(`${where}: ${k} '${v}' is not an HMI tag (add it under tags)`);
    if (p.Name) {
      const key = String(p.Name).toLowerCase();
      if (named.has(key)) issues.push(`${where}: object name '${p.Name}' is also used on screen ${named.get(key)} - PanelView names must be unique across the application (CCW validation 4002)`);
      else named.set(key, s.props.Name);
    }
    // CCW validation 4053: multistate state values must be unique (the trailing error state has none).
    const vals = (o.states ?? []).map((st) => st.props?.Value).filter((v) => v !== undefined && v !== null).map(String);
    const dup = vals.find((v, i) => vals.indexOf(v) !== i);
    if (dup !== undefined) issues.push(`${where}: state value ${dup} is used twice (CCW validation 4053)`);
  }
  for (const a of spec.alarms ?? []) if (unknown(a.props.Trigger)) issues.push(`alarm '${a.props.Message}': trigger '${a.props.Trigger}' is not an HMI tag`);
  return issues;
}
