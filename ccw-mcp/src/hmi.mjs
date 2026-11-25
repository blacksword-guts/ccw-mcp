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

function objectType(p) {
  if ("Function Key" in p || "Enable Touch" in p) return "button";
  if (p["Image Name"] && !("Text" in p)) return "image";
  if ("Text" in p) return embeddedTags(p.Text).length ? "text (with embedded tags)" : "text";
  return "object";
}

function summarizeObject(n) {
  const p = n.props || {};
  const o = { name: p.Name ?? null, type: objectType(p), left: num(p.Left), top: num(p.Top), width: num(p.Width), height: num(p.Height) };
  if (p.Text) o.text = p.Text;
  if (p["Image Name"]) o.image = p["Image Name"];
  if (p["Function Key"]) o.functionKey = p["Function Key"];
  if (p.Description) o.description = p.Description;
  const tags = {};
  for (const [k, v] of Object.entries(p)) if (/tag$/i.test(k) && v) tags[k] = v;
  embeddedTags(p.Text).forEach((t, i) => { tags[`Text embedded #${i + 1}`] = t; });
  if (Object.keys(tags).length) o.tags = tags;
  const kids = Array.isArray(n.children) ? n.children.length : 0;
  if (kids) o.children = kids; // states, needles, pens ... (see raw:true)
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
