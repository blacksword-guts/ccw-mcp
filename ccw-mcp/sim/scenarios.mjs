// Commissioning scenarios. Each one runs on a fresh session and returns { checks: [{ ok, text, finding? }] }.
// A check marked `finding` documents a known design limit (an open question), not a program bug.
// Used by sim/run.mjs, the UI's Scenarios tab and test/scenarios.test.mjs.
//
// COMMON scenarios work on any project. Machine-specific ones belong to the plant model
// (`export const scenarios = [...]` in sim/plants/<id>.mjs, built with the helpers below) - see
// docs/plant-models.md.
import { fmtTime } from "./session.mjs";

export const S = 1000, MIN = 60 * S;

/** Runs the session until cond() or maxMs; calls inv.check() every stepMs. Returns cond(). */
export function until(ses, cond, maxMs, inv, stepMs = 50) {
  const end = ses.plc.now + maxMs;
  while (!cond() && ses.plc.now < end && !ses.plc.fault) { ses.advance(stepMs); inv?.check(); }
  return cond();
}

/** One check line. `extra.finding: true` = known design limit, reported with !! but not a failure. */
export const chk = (ok, text, extra = {}) => ({ ok: !!ok, text, ...extra });

/** Alarm texts (from the plant's meta.alarms) that are active right now. */
export const activeAlarms = (ses) => ses.meta.alarms.filter((a) => ses.plc.get(a.tag)).map((a) => a.text);

/**
 * Safety invariants checked at every step: `rules` = { key: (ses) => "message" | falsy }.
 * The first violation of each rule is kept with its time; results() turns them into checks.
 */
export function invariants(ses, rules) {
  const bad = new Map();
  return {
    check() {
      for (const [k, rule] of Object.entries(rules)) {
        if (bad.has(k)) continue;
        const msg = rule(ses);
        if (msg) bad.set(k, `${fmtTime(ses.plc.now)} ${msg}`);
      }
    },
    results(ignore = []) {
      const broken = [...bad.entries()].filter(([k]) => !ignore.includes(k)).map(([, v]) => chk(false, `safety invariant broken: ${v}`));
      return broken.length ? broken : [chk(true, "safety invariants held the whole run")];
    },
    has: (k) => bad.has(k),
  };
}

/** Scenarios for any project, whatever the plant. */
export const COMMON = [
  {
    id: "program-check",
    title: "Program check: every POU compiles in the simulator, every name and type resolves",
    async run(ses) {
      const d = ses.plc.diagnostics;
      const errs = d.filter((x) => x.level === "error");
      return { checks: [
        chk(errs.length === 0, errs.length ? `${errs.length} program error(s): ${errs.slice(0, 3).map((x) => `${x.pou ?? ""}${x.line ? ":" + x.line : ""} ${x.msg}`).join("; ")}` : "no program errors"),
        chk(ses.plc.programs.length > 0, `${ses.plc.programs.length} program(s) in the scan`),
        chk(ses.missingTags.length === 0, ses.missingTags.length ? `tags the plant model expects but the project lacks: ${ses.missingTags.join(", ")}` : "every tag the plant model uses exists"),
      ] };
    },
  },
  {
    id: "runs-clean",
    title: "Cold start, 1 min, power cycle, 1 min: no runtime fault",
    async run(ses) {
      ses.advance(MIN);
      const first = ses.plc.fault;
      if (!first) { ses.reset("power"); ses.advance(MIN); }
      const f = ses.plc.fault;
      return { checks: [
        chk(!first, first ? `PLC fault after cold start in ${first.pou}: ${first.msg}` : `ran ${fmtTime(MIN)} after a cold start`),
        chk(!f, f ? `PLC fault in ${f.pou}: ${f.msg}` : `ran ${fmtTime(MIN)} after a power cycle (retained values kept)`),
      ] };
    },
  },
];

/** Every scenario for one (resolved) plant: the common ones, then the plant's own. */
export function scenariosFor(plant) {
  return [...COMMON, ...(plant?.scenarios ?? [])];
}
