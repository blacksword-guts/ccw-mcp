// Management of Change (MOC) report: the record a plant keeps for every change to a running machine - what
// changed, why, the risk, how it was tested, which documents follow, who approved it. ccw-mcp fills the
// factual parts from the project diff (diff.mjs), the vault logbook and checks it actually ran (lint,
// simulator scenarios, CCW build). Risk assessment and approvals are left as blank fields for people:
// the flags raised here are pointers for the reviewer, never an assessment. Pure functions.
import { namesInChanges, usageOf, diffToMarkdown } from "./diff.mjs";

const lc = (s) => String(s ?? "").toLowerCase();
const code = (s) => `\`${String(s ?? "").replace(/`/g, "'")}\``;
const cell = (v) => String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const SAFETY = /e_?stop|estop|emergency|safety|safe_|interlock|permissive|guard|light_?curtain|lock_?out|door|trip|flame|burner|purge|overtemp|over_?temp|high_?high|low_?low|pressure_?(hi|high|lo|low)|lsh|lsl|psh|psl|tsh/i;
const isOutputPoint = (n) => /^_IO_\w*_(DO|AO)_\d+$/i.test(n);

/**
 * Automatic flags for the risk review: things in the diff a reviewer should look at. Each is
 * { area, text, items }. Not a risk assessment.
 */
export function riskFlags(diff, { usage = [], names = { read: new Set(), written: new Set() } } = {}) {
  const flags = [];
  const add = (area, text, items = []) => flags.push({ area, text, items: [...new Set(items)] });
  const ioByName = new Map(usage.filter((u) => u.kind !== "global").map((u) => [lc(u.name), u]));

  // physical points shown with their alias: "DO_Bay1_Damper (_IO_EM_DO_01)"
  const show = (n) => { const u = ioByName.get(lc(n)); return u?.alias ? `${u.alias} (${u.name})` : u?.point ? `${u.name} (${u.point})` : n; };
  const physical = [...names.written].filter((n) => isOutputPoint(n) || (ioByName.get(lc(n)) && isOutputPoint(ioByName.get(lc(n)).point ?? ioByName.get(lc(n)).name)));
  // no physical point written directly (outputs copied in an I/O program): fall back to the DO_/AO_ naming convention
  const outputs = physical.length ? physical : [...names.written].filter((n) => /^(DO|AO)_/i.test(n));
  if (outputs.length) add("outputs", "Changed logic writes physical outputs - verify each one with the driven equipment safe to move.", outputs.map(show).sort());

  const changedPous = diff.pous.map((p) => p.name);
  // names worth flagging: project variables, or identifiers in changed rungs. ST hunks can start inside a
  // multi-line comment, so a bare word from ST is only trusted when it is a known variable.
  const known = new Set(usage.map((u) => lc(u.name)));
  const inRungs = new Set(diff.pous.flatMap((p) => (p.rungs ?? []).flatMap((r) => [r.from?.text, r.to?.text])).flatMap((t) => String(t ?? "").match(/[A-Za-z_]\w*/g) ?? []).map(lc));
  const real = (n) => known.has(lc(n)) || inRungs.has(lc(n));
  const comments = diff.pous.flatMap((p) => (p.rungs ?? []).flatMap((r) => [r.from?.comment, r.to?.comment])).filter(Boolean);
  const safetyNames = [...new Set([...[...names.read, ...names.written].filter(real), ...changedPous])].filter((n) => SAFETY.test(n) && !/^(XIC|XIO|OTE|OTL|OTU)$/.test(n));
  if (safetyNames.length || comments.some((c) => SAFETY.test(c))) add("safety", "Change touches safety-, interlock- or permissive-related logic (by name/comment) - confirm whether a safety function is affected and whether it needs revalidation.", safetyNames);

  const ioChanged = [...diff.io.added, ...diff.io.removed, ...diff.io.changed].map((x) => x.name);
  const ioPous = diff.pous.filter((p) => /^io_|_io$|^io$|mapping|scaling/i.test(p.name)).map((p) => p.name);
  if (ioChanged.length) add("io", "I/O definitions changed (alias, comment or type) - re-check the affected points and update the I/O list / drawings.", ioChanged);
  else if (ioPous.length) add("io", "I/O mapping/scaling logic changed - ring out the affected points (ccw_export_io_checkout).", ioPous);

  const setpoints = diff.globals.changed.filter((c) => c.changes.some((x) => x.field === "initialValue")).map((c) => c.name);
  const timeLits = diff.pous.some((p) => (p.rungs ?? []).some((r) => r.delta && [...r.delta.removed, ...r.delta.added].some((t) => /T#/i.test(t))) || (p.lines ?? []).some((h) => [...h.removed, ...h.added].some((l) => /T#|\b\d+\.\d+\b/i.test(l))));
  if (setpoints.length || timeLits) add("process", "Timing, setpoint or limit values changed - confirm the process stays inside its operating window.", setpoints);

  const retain = diff.globals.changed.filter((c) => c.changes.some((x) => x.field === "retain")).map((c) => c.name);
  if (retain.length) add("retain", "Retain flag changed - these values reset (or now survive) across power cycles and downloads.", retain);
  const typeChanged = [...diff.globals.changed.filter((c) => c.changes.some((x) => x.field === "type")).map((c) => c.name), ...diff.dataTypes.changed.map((d) => d.name), ...diff.dataTypes.removed.map((d) => d.name)];
  if (typeChanged.length) add("types", "Variable types or data type layouts changed - values of these variables start from their initial values after the download.", typeChanged);

  const removed = [...diff.pous.filter((p) => p.change === "removed").map((p) => p.name), ...diff.globals.removed.map((g) => g.name)];
  if (removed.length) add("removed", "POUs or variables removed - check nothing else (HMI tags, other controllers, datalogs) still reads them.", removed);
  if (diff.scanOrder) add("scan-order", "Program scan order changed - the order in which programs write shared tags (and the outputs) is different.", diff.scanOrder.to);
  if (diff.hmi) add("hmi", "PanelView application changed - operator screens or alarms differ; update operating procedures / brief operators.", diff.hmi.files ?? []);
  if (diff.config.length) add("controller", "Controller settings changed (communications, datalog, recipes...) - connections to HMI/SCADA/other devices may be affected.", diff.config.map((c) => c.file));
  const alarmNames = [...new Set([...names.read, ...names.written])].filter((n) => real(n) && /alarm|fault|warn/i.test(n));
  if (alarmNames.length) add("alarms", "Alarm or fault logic touched - test each alarm still raises, latches and resets as intended.", alarmNames);
  return flags;
}

/** Witnessed field-test steps derived from the diff (a starting point; the engineer edits them). */
export function testSteps(diff, flags) {
  const steps = [];
  const outFlag = flags.find((f) => f.area === "outputs");
  for (const o of outFlag?.items ?? []) steps.push({ step: `Drive ${o} through the changed logic (equipment safe / LOTO as required)`, expect: "Output follows the new logic; nothing else energizes" });
  for (const p of diff.pous) {
    if (p.change === "removed") { steps.push({ step: `Confirm the functions of deleted POU ${p.name} are no longer needed or moved elsewhere`, expect: "No missing behaviour" }); continue; }
    const rungs = [...new Set((p.rungs ?? []).filter((r) => !r.commentOnly && r.to).map((r) => r.to.number))].sort((x, y) => x - y);
    const gone = (p.rungs ?? []).filter((r) => r.change === "removed").length;
    const lines = (p.lines ?? []).map((h) => h.toLine);
    if (!rungs.length && !gone && !lines.length && p.change !== "added") continue;
    const where = p.change === "added" ? "new POU" : rungs.length || gone ? [rungs.length && `rung${rungs.length > 1 ? "s" : ""} ${rungs.slice(0, 12).join(", ")}${rungs.length > 12 ? " ..." : ""}`, gone && `${gone} rung(s) deleted`].filter(Boolean).join("; ") : `line${lines.length > 1 ? "s" : ""} ${lines.slice(0, 12).join(", ")}`;
    steps.push({ step: `${p.name} (${where}): exercise each changed condition online in CCW`, expect: "Behaves as described in section 1" });
  }
  if (flags.some((f) => f.area === "alarms")) steps.push({ step: "Raise, acknowledge and reset each affected alarm", expect: "Alarm shows on the PanelView and clears only after the cause is gone" });
  if (flags.some((f) => f.area === "hmi")) steps.push({ step: "Walk every changed PanelView screen: buttons, entries, navigation", expect: "Each object reads/writes the intended tag" });
  steps.push({ step: "Run the machine through a normal cycle", expect: "Normal operation, no new faults" });
  return steps;
}

/**
 * The report model. diff = diffSnapshots(); toSnap = loadSnapshot() of the "to" side (for usage);
 * logEntries = logbook entries related to the change; evidence = [{check, status: pass|fail|not run, detail}];
 * meta = { id, title, reason, requestedBy, preparedBy, changeType, revertBy, solution, controller, hmiUsage };
 * liveWrites = summarizeWrites() rows of the live PLC write log (src/plclog.mjs) in the change window.
 */
export function buildChangeReport({ diff, toSnap, logEntries = [], evidence = [], liveWrites = [], meta = {}, generated = new Date().toISOString() }) {
  const names = namesInChanges(diff);
  const defChanged = [...diff.globals.added, ...diff.globals.changed, ...diff.io.added, ...diff.io.changed].map((x) => x.name);
  const usage = toSnap ? usageOf(toSnap, [...names.read, ...names.written, ...defChanged]) : [];
  const flags = riskFlags(diff, { usage, names });
  const written = liveWrites.filter((w) => w.outcome === "written" || w.outcome === "unfinished");
  if (written.length) flags.push({ area: "live", text: "live values were written to the running controller in this period (not part of the project files - they are lost on the next download unless the logic or initial values match):", items: [...new Set(written.map((w) => w.tag))] });
  const refused = liveWrites.filter((w) => w.outcome === "refused" || w.outcome === "declined");
  if (refused.length) flags.push({ area: "live", text: `${refused.length} live write attempt(s) were refused or not approved - check why the AI tried them:`, items: [...new Set(refused.map((w) => w.tag))] });
  const s = diff.summary;
  const what = [];
  for (const p of diff.pous) {
    if (p.change !== "changed") { what.push(`${p.change === "added" ? "Added" : "Deleted"} ${String(p.type).replace("_", " ")} ${code(p.name)} (${p.language})`); continue; }
    const parts = [];
    const rc = (k) => (p.rungs ?? []).filter((r) => r.change === k && !r.commentOnly).length;
    if (rc("changed")) parts.push(`${rc("changed")} rung(s) changed`);
    if (rc("added")) parts.push(`${rc("added")} added`);
    if (rc("removed")) parts.push(`${rc("removed")} removed`);
    const cmt = (p.rungs ?? []).filter((r) => r.commentOnly).length;
    if (cmt) parts.push(`${cmt} rung comment(s) edited`);
    if (p.lines?.length) parts.push(`${p.lines.reduce((n, h) => n + Math.max(h.removed.length, h.added.length), 0)} ST line(s) in ${p.lines.length} place(s)`);
    if (p.locals) parts.push(`locals +${p.locals.added.length}/-${p.locals.removed.length}/~${p.locals.changed.length}`);
    if (p.meta) parts.push(p.meta.map((m) => `${m.field} changed`).join(", "));
    what.push(`${code(p.name)}: ${parts.join(", ") || "changed"}`);
  }
  const named = (label, d) => { const n = d.added.length + d.removed.length + d.changed.length; if (n) what.push(`${label}: ${[d.added.length && `${d.added.length} added (${d.added.slice(0, 8).map((x) => code(x.name)).join(", ")}${d.added.length > 8 ? " ..." : ""})`, d.removed.length && `${d.removed.length} removed (${d.removed.slice(0, 8).map((x) => code(x.name)).join(", ")})`, d.changed.length && `${d.changed.length} changed (${d.changed.slice(0, 8).map((x) => code(x.name)).join(", ")})`].filter(Boolean).join("; ")}`); };
  named("Global variables", diff.globals); named("I/O points", diff.io); named("Data types", diff.dataTypes); named("Defines", diff.defines);
  if (diff.scanOrder) what.push(`Program scan order: ${diff.scanOrder.to.map(code).join(" → ")}`);
  for (const c of diff.config) what.push(`Controller settings file ${code(c.file)} ${c.change}`);
  if (diff.hmi) what.push(`PanelView application ${diff.hmi.change}${diff.hmi.files ? ` (${diff.hmi.files.map(code).join(", ")})` : ""}`);

  const impact = usage.filter((u) => u.usedIn.length).map((u) => {
    const pous = [...new Set(u.usedIn.map((x) => x.pou))];
    const writers = [...new Set(u.usedIn.filter((x) => x.write).map((x) => `${x.pou} ${x.where}`))];
    const hmi = (meta.hmiUsage ?? []).filter((h) => lc(h.plcTag) === lc(u.name));
    return { name: u.name, kind: u.kind, address: u.address ?? null, pous, writers, hmi, uses: u.usedIn.length };
  }).sort((a, b) => b.pous.length - a.pous.length || a.name.localeCompare(b.name));

  const docs = [
    { item: "Project documentation (vault / docs site) regenerated", how: "ccw_export_vault, ccw_generate_documentation", needed: true },
    { item: "I/O list / electrical drawings", how: "ccw_export_io_checkout", needed: flags.some((f) => f.area === "io") },
    { item: "Operating procedure / operator briefing", how: "", needed: flags.some((f) => ["hmi", "alarms", "process"].includes(f.area)) },
    { item: "Alarm list", how: "", needed: flags.some((f) => f.area === "alarms") },
    { item: "Safety function documentation (SRS / validation)", how: "", needed: flags.some((f) => f.area === "safety") },
    { item: "Maintenance / spare parts records", how: "", needed: false },
  ];
  return {
    title: meta.title || `${meta.solution?.name ?? "Project"} change`,
    meta: { ...meta, generated },
    from: diff.from, to: diff.to, identical: diff.identical, summary: s,
    what, flags, impact, logEntries, liveWrites, evidence, steps: testSteps(diff, flags), docs,
    rollback: diff.from.backup ? { backup: diff.from.backup, path: diff.from.path } : diff.from.path ? { path: diff.from.path } : null,
    diffMarkdown: diffToMarkdown(diff),
  };
}

const box = (v) => (v ? "☒" : "☐");

/** Printable Markdown MOC record (fill in the blanks, sign, file it with the change). */
export function changeReportToMarkdown(r) {
  const m = r.meta;
  const d = (iso) => (iso ? String(iso).slice(0, 16).replace("T", " ") : "");
  const out = [
    `# Management of Change${m.id ? ` ${cell(m.id)}` : ""}: ${cell(r.title)}`, "",
    "| | |", "|---|---|",
    `| MOC number | ${cell(m.id) || "________"} |`,
    `| Machine / solution | ${cell(m.solution?.name)}${m.controller?.catalog ? ` (${cell(m.controller.catalog)}${m.controller.ip ? ` @ ${cell(m.controller.ip)}` : ""})` : ""} |`,
    `| Requested by | ${cell(m.requestedBy) || "________"} |`,
    `| Prepared by | ${cell(m.preparedBy) || "________"} (draft generated by ccw-mcp ${d(m.generated)} UTC) |`,
    `| Change type | ${box(m.changeType !== "temporary")} Permanent  ${box(m.changeType === "temporary")} Temporary${m.changeType === "temporary" ? ` - revert by ${cell(m.revertBy) || "________"}` : ""} |`,
    `| Compared | ${cell(r.from.label)} → ${cell(r.to.label)} |`,
    "| Status | **DRAFT - not approved** |", "",
    "> [!note] Sections 1, 3, 5 and 6 (automatic evidence) were filled from the project files, the logbook and checks ccw-mcp ran. The risk review, field tests and approvals are for people to complete and sign; the automatic flags in section 4 are pointers, not an assessment.", "",
    "## 1. Description of change", "",
  ];
  if (r.identical) out.push("No differences were found between the two project states.", "");
  else out.push(...r.what.map((w) => `- ${w}`), "", "Full detail (every rung, line and value before/after): Appendix A.", "");

  out.push("## 2. Reason for change", "", m.reason ? String(m.reason).trim() : "_(state why the change is needed: fault, incident, improvement, request)_", "");
  const why = r.logEntries.filter((e) => e.kind !== "change" && e.kind !== "plc-write");
  if (why.length) out.push("Related logbook entries:", "", ...why.map((e) => `- [[${e.page.replace(/^Log\//, "")}|${cell(e.title)}]] (${e.kind}${e.status ? `, ${e.status}` : ""}, ${d(e.date)}): ${cell(e.summary).slice(0, 300)}`), "");

  out.push("## 3. Scope and impact", "");
  if (r.impact.length) {
    out.push("Tags in the changed logic (or whose definition changed) and everywhere else they are used:", "", "| Tag | Kind | Used in | Written by | PanelView |", "|---|---|---|---|---|");
    for (const i of r.impact.slice(0, 60)) out.push(`| ${code(i.name)}${i.address ? ` (${i.address})` : ""} | ${i.kind} | ${cell(i.pous.join(", "))} | ${cell(i.writers.slice(0, 4).join("; "))}${i.writers.length > 4 ? " ..." : ""} | ${cell(i.hmi.map((h) => `${h.screen}: ${h.object}`).join("; "))} |`);
    if (r.impact.length > 60) out.push(`| … | ${r.impact.length - 60} more | | | |`);
    out.push("");
  } else out.push("_(no shared tags involved)_", "");

  out.push("## 4. Risk review", "", "### Flags raised automatically (for the reviewer)", "");
  if (r.flags.length) out.push(...r.flags.map((f) => `- **${f.area}** - ${f.text}${f.items.length ? ` ${f.items.slice(0, 12).map(code).join(", ")}${f.items.length > 12 ? " ..." : ""}` : ""}`), "");
  else out.push("_(none)_", "");
  const has = (a) => r.flags.some((f) => f.area === a);
  out.push("### Review questions", "", "| Question | Yes | No | Notes |", "|---|---|---|---|",
    `| Does the change affect a safety function, E-stop, guard or interlock?${has("safety") ? " (flagged)" : ""} | ☐ | ☐ | |`,
    `| Can it start, stop or move equipment differently?${has("outputs") ? " (flagged)" : ""} | ☐ | ☐ | |`,
    `| Does it change process conditions (temperature, pressure, level, timing, setpoints)?${has("process") ? " (flagged)" : ""} | ☐ | ☐ | |`,
    `| Does it change what operators see or do (screens, alarms, procedure)?${has("hmi") || has("alarms") ? " (flagged)" : ""} | ☐ | ☐ | |`,
    `| Does it affect other systems (HMI tags, SCADA, other controllers, datalogs)?${has("removed") || has("controller") ? " (flagged)" : ""} | ☐ | ☐ | |`,
    "| Is downtime or a production stop needed to download? | ☐ | ☐ | |",
    "| Is the rollback plan (section 5) tested / understood? | ☐ | ☐ | |", "",
    "### Hazards and mitigations", "", "| Hazard | Consequence | Mitigation | Owner |", "|---|---|---|---|", "| | | | |", "| | | | |", "");

  out.push("## 5. Implementation", "");
  if (r.rollback) out.push(`- **Rollback point:** ${r.rollback.backup ? `ccw-mcp backup ${code(r.rollback.backup)}` : ""} ${code(r.rollback.path)} - restore by closing the solution in CCW, copying this folder back over the solution, then Build and Download.`);
  const changes = r.logEntries.filter((e) => e.kind === "change");
  if (changes.length) out.push("- **Edits recorded in the logbook:**", ...changes.map((e) => `  - ${d(e.date)} ${cell(e.title)}${e.author ? ` (${cell(e.author)})` : ""}`));
  const lw = r.liveWrites ?? [];
  if (lw.length) {
    out.push("", "**Live writes to the controller in this period** (from the ccw-mcp write log; not in the project files):", "", "| Time (UTC) | Tag | Value | Outcome | Before → after | Reason |", "|---|---|---|---|---|---|");
    for (const w of lw) out.push(`| ${d(w.time)} | ${code(w.tag)} | ${cell(JSON.stringify(w.value))} | ${w.outcome}${w.holds === false ? " (did not hold)" : ""}${w.why ? `: ${cell(w.why)}` : w.error ? `: ${cell(w.error)}` : ""} | ${w.outcome === "written" ? `${cell(JSON.stringify(w.before))} → ${cell(JSON.stringify(w.after))}` : ""} | ${cell(w.reason)} |`);
  }
  out.push("", "| Step | Done | By | Date |", "|---|---|---|---|", "| Build in CCW (0 errors) | ☐ | | |", "| Download to the controller | ☐ | | |", "| Controller back in Run, no faults | ☐ | | |", "| PanelView application downloaded (if changed) | ☐ | | |", "");

  out.push("## 6. Verification", "", "### Automatic checks (run by ccw-mcp on the changed project)", "", "| Check | Result | Detail |", "|---|---|---|");
  if (r.evidence.length) out.push(...r.evidence.map((e) => `| ${cell(e.check)} | ${e.status === "pass" ? "✅ pass" : e.status === "fail" ? "❌ fail" : e.status === "warn" ? "⚠️ pass with warnings" : "not run"} | ${cell(e.detail)} |`));
  else out.push("| _(none run)_ | | |");
  out.push("", "These checks run offline (or on a copy) and do not replace testing on the machine. A simulator failure can be a limit of the simulator (e.g. a library block it does not model) rather than a program fault - read the detail.", "", "### Field test (witnessed)", "", "| # | Test | Expected | Result (P/F) | By | Date |", "|---|---|---|---|---|---|",
    ...r.steps.map((t, i) => `| ${i + 1} | ${cell(t.step)} | ${cell(t.expect)} | | | |`), "");

  out.push("## 7. Documents to update", "", "| Document | Needed | Done | Tool |", "|---|---|---|---|", ...r.docs.map((x) => `| ${x.item} | ${box(x.needed)} | ☐ | ${cell(x.how)} |`), "");
  out.push("## 8. Approvals", "", "Approve before the change is downloaded.", "", "| Role | Name | Signature | Date |", "|---|---|---|---|", "| Controls engineer | | | |", "| Operations / production | | | |", "| Safety / EHS | | | |", "| Maintenance | | | |", "| Quality (if product affected) | | | |", "");
  out.push("## 9. Close-out", "", "| | Done | By | Date |", "|---|---|---|---|", "| Field tests passed | ☐ | | |", "| Documents updated | ☐ | | |", "| Operators briefed | ☐ | | |", `| Temporary change reverted${m.changeType === "temporary" ? "" : " (n/a for permanent)"} | ☐ | | |`, "| MOC closed | ☐ | | |", "");
  out.push("## Appendix A - Detailed changes", "", r.diffMarkdown, "");
  return out.join("\n");
}
