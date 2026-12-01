// Server configuration: the optional ccw-mcp/.env file (convenience settings) and the live PLC write policy.
//
// Two kinds of settings:
// - convenience (CCW_SOLUTION, CCW_BRIDGE_*, CCW_MCP_DATA_DIR ...): may come from ccw-mcp/.env; the real environment wins.
// - safety (CCW_PLC_WRITE*): ONLY from the real process environment, i.e. the env block of the MCP client's own config
//   (Claude Code local/user scope, Claude Desktop config). A .env file sits in the folder the AI agent works in, so a
//   safety key found there is ignored: otherwise the agent could switch on its own write access with a one-line edit.
import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

export const SAFETY_KEYS = ["CCW_PLC_WRITE", "CCW_PLC_WRITE_TAGS", "CCW_PLC_WRITE_IP", "CCW_PLC_WRITE_SERIAL", "CCW_PLC_WRITE_POLICY"];
const isSafetyKey = (k) => /^CCW_PLC_WRITE/i.test(k);

/**
 * Loads a .env file into env without overriding keys that are already set. Safety keys (CCW_PLC_WRITE*) are never
 * loaded from it. Returns { file, loaded: [keys], ignored: [safety keys found] } or null when the file does not exist.
 */
export function loadDotEnv(file, env = process.env) {
  if (!file || !fs.existsSync(file)) return null;
  const parsed = parseEnv(fs.readFileSync(file, "utf8"));
  const loaded = [], ignored = [];
  for (const [k, v] of Object.entries(parsed)) {
    if (isSafetyKey(k)) { ignored.push(k); continue; }
    if (env[k] !== undefined) continue;
    env[k] = v;
    loaded.push(k);
  }
  return { file, loaded, ignored };
}

// ---------- live PLC write policy ----------

/**
 * One allow rule from "Name", "Name:0..90", "Name:..90", "Name:10..", "Name:true|false" (or a policy-file entry
 * {min, max} / {values: [...]} / {}). '*' in the name matches any characters (CFG_*, Arr[*]).
 */
function makeRule(name, spec, source) {
  const n = String(name).trim();
  if (!n) throw new Error(`empty tag name in ${source}`);
  const re = new RegExp(`^${n.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
  const rule = { name: n, re, source };
  if (spec == null || spec === "" || (typeof spec === "object" && !Array.isArray(spec) && spec.min == null && spec.max == null && spec.values == null)) return rule;
  if (typeof spec === "object") {
    if (spec.values != null) rule.values = (Array.isArray(spec.values) ? spec.values : [spec.values]).map((v) => String(v).toLowerCase());
    if (spec.min != null) rule.min = num(spec.min, n, source);
    if (spec.max != null) rule.max = num(spec.max, n, source);
    return rule;
  }
  const s = String(spec).trim();
  const range = s.match(/^(-?[\d.eE+-]*)\.\.(-?[\d.eE+-]*)$/);
  if (range) {
    if (range[1] !== "") rule.min = num(range[1], n, source);
    if (range[2] !== "") rule.max = num(range[2], n, source);
    if (rule.min == null && rule.max == null) throw new Error(`empty range for ${n} in ${source}`);
  } else rule.values = s.split("|").map((v) => v.trim().toLowerCase()).filter(Boolean);
  if (rule.min != null && rule.max != null && rule.min > rule.max) throw new Error(`range min > max for ${n} in ${source}`);
  return rule;
}

function num(v, name, source) {
  const x = Number(v);
  if (!Number.isFinite(x)) throw new Error(`invalid number "${v}" for ${name} in ${source}`);
  return x;
}

/** "A:0..90, B, C:true" -> rules. Commas separate entries (values inside an entry use '|'). */
export function parseTagList(text, source = "CCW_PLC_WRITE_TAGS") {
  return String(text ?? "").split(",").map((s) => s.trim()).filter(Boolean).map((entry) => {
    const i = entry.indexOf(":");
    return i < 0 ? makeRule(entry, null, source) : makeRule(entry.slice(0, i), entry.slice(i + 1), source);
  });
}

/**
 * Reads the write policy from the real environment (never from .env - see loadDotEnv).
 * mode: "off" (default; ccw_plc_write is not registered), "gated" (CCW_PLC_WRITE=1: allowlist, value ranges, pinned
 * controller), "unrestricted" (CCW_PLC_WRITE=unrestricted: any tag, value and controller; still logged).
 * Configuration mistakes never widen access: they turn writes off and are listed in `errors`.
 */
export function readWritePolicy(env = process.env, { readFile = (f) => fs.readFileSync(f, "utf8") } = {}) {
  const raw = String(env.CCW_PLC_WRITE ?? "").trim();
  const policy = { mode: "off", raw, ip: null, serial: null, rules: [], errors: [], policyFile: null };
  if (!raw || raw === "0" || /^(false|off|no)$/i.test(raw)) return policy;
  if (/^unrestricted$/i.test(raw)) { policy.mode = "unrestricted"; return policy; }
  if (!/^(1|true|on|yes|gated)$/i.test(raw)) {
    policy.errors.push(`CCW_PLC_WRITE="${raw}" is not a known value (use 1 or unrestricted) - live writes stay off`);
    return policy;
  }
  try {
    let fileRules = [];
    if (env.CCW_PLC_WRITE_POLICY) {
      policy.policyFile = path.resolve(env.CCW_PLC_WRITE_POLICY);
      const j = JSON.parse(readFile(policy.policyFile));
      if (j.ip) policy.ip = String(j.ip).trim();
      if (j.serial) policy.serial = normSerial(j.serial);
      const tags = j.tags ?? {};
      fileRules = Array.isArray(tags) ? tags.map((t) => makeRule(t, null, "policy file")) : Object.entries(tags).map(([k, v]) => makeRule(k, v, "policy file"));
    }
    const envRules = parseTagList(env.CCW_PLC_WRITE_TAGS);
    // an env entry replaces a policy-file entry with the same name
    const envNames = new Set(envRules.map((r) => r.name.toLowerCase()));
    policy.rules = [...envRules, ...fileRules.filter((r) => !envNames.has(r.name.toLowerCase()))];
    if (env.CCW_PLC_WRITE_IP) policy.ip = String(env.CCW_PLC_WRITE_IP).trim();
    if (env.CCW_PLC_WRITE_SERIAL) policy.serial = normSerial(env.CCW_PLC_WRITE_SERIAL);
  } catch (e) {
    policy.errors.push(`live write policy not loaded (${e.message}) - live writes stay off`);
    policy.rules = [];
    return policy;
  }
  policy.mode = "gated";
  return policy;
}

/** Serial as the CIP identity reports it: 8 upper-case hex digits. */
export function normSerial(s) {
  return String(s).trim().replace(/^0x/i, "").toUpperCase().padStart(8, "0");
}

/** One line for stderr at startup and for ccw_help. */
export function describePolicy(p) {
  if (p.mode === "off") return `live PLC writes OFF${p.errors.length ? ` (${p.errors.join("; ")})` : " (set CCW_PLC_WRITE in the MCP client's config to enable)"}`;
  if (p.mode === "unrestricted") return "!!! live PLC writes UNRESTRICTED: any tag, any value, any controller (CCW_PLC_WRITE=unrestricted) - every write is still logged";
  return `live PLC writes GATED: ${p.rules.length ? `${p.rules.length} allowed tag rule(s) (${p.rules.slice(0, 6).map(ruleText).join(", ")}${p.rules.length > 6 ? " ..." : ""})` : "NO tags allowed yet (set CCW_PLC_WRITE_TAGS or CCW_PLC_WRITE_POLICY)"}; controller ${p.ip ?? "= project IP"}${p.serial ? `, serial ${p.serial}` : ""}`;
}

export function ruleText(r) {
  if (r.values) return `${r.name}:${r.values.join("|")}`;
  if (r.min != null || r.max != null) return `${r.name}:${r.min ?? ""}..${r.max ?? ""}`;
  return r.name;
}

/**
 * Checks one write against the policy (everything that can be decided before talking to the controller).
 * projectIp = the solution's controller IP (DevicePref.xml), used when no IP is pinned.
 * Returns { allowed, reason, rule }.
 */
export function checkWrite(p, { tag, value, ip, projectIp }) {
  if (p.mode === "unrestricted") return { allowed: true, reason: "unrestricted mode" };
  if (p.mode !== "gated") return { allowed: false, reason: "live PLC writes are off" };
  const target = p.ip ?? projectIp;
  if (!target) return { allowed: false, reason: "no controller pinned: set CCW_PLC_WRITE_IP (or the policy file's ip), or open a solution whose DevicePref.xml has the controller IP" };
  if (ip && ip !== target) return { allowed: false, reason: `controller ${ip} is not the allowed one (${target}${p.ip ? ", pinned" : ", the project's controller"})` };
  const rule = p.rules.find((r) => r.re.test(String(tag)));
  if (!rule) return { allowed: false, reason: p.rules.length ? `tag ${tag} is not in the write allowlist` : "no tags are allowed (CCW_PLC_WRITE_TAGS / CCW_PLC_WRITE_POLICY is empty)" };
  if (rule.values && !rule.values.includes(String(value).trim().toLowerCase())) return { allowed: false, reason: `value ${JSON.stringify(value)} for ${tag} is not one of ${rule.values.join("|")}`, rule };
  if (rule.min != null || rule.max != null) {
    const x = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
    if (!Number.isFinite(x)) return { allowed: false, reason: `${tag} has a numeric range (${ruleText(rule)}); ${JSON.stringify(value)} is not a number`, rule };
    if ((rule.min != null && x < rule.min) || (rule.max != null && x > rule.max)) return { allowed: false, reason: `value ${x} for ${tag} is outside the allowed range ${rule.min ?? "-inf"}..${rule.max ?? "+inf"}`, rule };
  }
  return { allowed: true, reason: `allowed by ${ruleText(rule)} (${rule.source})`, rule, target };
}
