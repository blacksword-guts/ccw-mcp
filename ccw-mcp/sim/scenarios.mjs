// Commissioning scenarios for the Sanitizer and Centrifuge panel. Each runs on a fresh session and
// returns { checks: [{ ok, text, finding? }] }. Used by sim/run.mjs and the UI's Scenarios tab.
// A check marked `finding` documents a known design limit (an open question), not a program bug.
import { createAutoOperator } from "./plants/sanitizer_centrifuge.mjs";
import { fmtTime } from "./session.mjs";

const S = 1000, MIN = 60 * S;

/** Runs the session until cond() or maxMs; checks invariants every stepMs. */
function until(ses, cond, maxMs, inv, stepMs = 50) {
  const end = ses.plc.now + maxMs;
  while (!cond() && ses.plc.now < end && !ses.plc.fault) { ses.advance(stepMs); inv?.check(); }
  return cond();
}
const g = (ses, t) => ses.plc.get(t);
const chk = (ok, text, extra = {}) => ({ ok: !!ok, text, ...extra });

/** Safety invariants that must hold at every moment, whatever the program does. */
function invariants(ses) {
  const bad = new Map();
  const note = (k, msg) => { if (!bad.has(k)) bad.set(k, `${fmtTime(ses.plc.now)} ${msg}`); };
  return {
    check() {
      const s = ses.plant.s, G = ses.plc.G;
      if (s.cent > 0.5 && !s.locked) note("spinUnlocked", "centrifuge turning while lid unlocked");
      if (G._IO_P3_DO_02 && (s.centLid > 0.01 || !s.locked)) note("k5", "K5 run enable on with lid not closed+locked");
      if (G._IO_EM_DO_02 && s.cent > 0.5) note("sv2a", "centrifuge lid open solenoid on while turning");
      if (G._IO_P3_DO_01 && s.tankLid > 0.01) note("k4", "recirc pump enabled with tank lid not closed");
      if (G._IO_P3_DO_00 && s.tankLid > 0.01) note("k3", "blower enabled with tank lid not closed");
      if (s.sr1Tripped && (G._IO_P3_DO_00 || G._IO_P3_DO_01 || G._IO_P3_DO_02)) note("estop", "run enable on while E-stop tripped");
      if (s.spilledGal > 0.01) note("spill", `tank overflowed (${s.spilledGal.toFixed(1)} gal)`);
    },
    results(ignore = []) {
      const broken = [...bad.entries()].filter(([k]) => !ignore.includes(k)).map(([, v]) => chk(false, `safety invariant broken: ${v}`));
      return broken.length ? broken : [chk(true, "safety invariants held the whole run")];
    },
    has: (k) => bad.has(k),
  };
}

function startAuto(ses) {
  ses.advance(2 * S);
  ses.plc.set("VAR_HMI_Mode_Req", 2);
  ses.advance(100);
}
function activeAlarms(ses) { return ses.meta.alarms.filter((a) => g(ses, a.tag)).map((a) => a.text); }
const ackOnce = (ses) => { ses.plant.pressAck(); ses.advance(500); };

export const SCENARIOS = [
  {
    id: "startup",
    title: "Cold start: defaults load, system OK, no alarms, mode Off",
    async run(ses) {
      ses.advance(3 * S);
      return { checks: [
        chk(g(ses, "CFG_Defaults_Loaded"), "placeholder setpoints loaded on first scan"),
        chk(g(ses, "VAR_Sys_OK"), "VAR_Sys_OK is TRUE with healthy plant"),
        chk(activeAlarms(ses).length === 0, `no alarms (${activeAlarms(ses).join(", ") || "none"})`),
        chk(g(ses, "VAR_Mode") === 0, "powers up in Off"),
        chk(Math.abs(g(ses, "AI_Tank_Level_Pct")) < 0.5 && !g(ses, "AI_Tank_Level_Fault"), "LT1 reads 0 % (4 mA) and is healthy"),
      ] };
    },
  },
  {
    id: "full-cycle",
    title: "Auto: tank cycle -> operator moves parts -> centrifuge cycle, no alarms",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.autoOperator = createAutoOperator({ handlingS: 10 });
      const seen = { fillLvl: null, fillTemp: null, washMs: 0, maxCent: 0, maxLevel: 0, steps: new Set(), centSteps: new Set() };
      let washStart = null;
      const ok = until(ses, () => ses.autoOperator.cycles >= 1 || g(ses, "VAR_Fault_Active"), 3 * 3600 * S, {
        check() {
          inv.check();
          const ts = g(ses, "VAR_Tank_Step"), cs = g(ses, "VAR_Cent_Step");
          seen.steps.add(ts); seen.centSteps.add(cs);
          if (ts === 30 && washStart == null) { washStart = ses.plc.now; seen.fillLvl = ses.plant.s.levelPct; seen.fillTemp = ses.plant.s.tempF; }
          if (ts !== 30 && washStart != null && !seen.washMs) seen.washMs = ses.plc.now - washStart;
          seen.maxCent = Math.max(seen.maxCent, ses.plant.s.cent);
          seen.maxLevel = Math.max(seen.maxLevel, ses.plant.s.levelPct);
        },
      });
      const sp = g(ses, "CFG_Tank_Fill_Temp_F"), band = g(ses, "CFG_Tank_Temp_Band_F");
      return { checks: [
        chk(ok && ses.autoOperator.cycles >= 1, `one full cycle completed in ${fmtTime(ses.plc.now)}`),
        chk([10, 20, 30, 40, 50, 60, 100].every((s) => seen.steps.has(s)), `tank went through every step (${[...seen.steps].join(", ")})`),
        chk([10, 20, 30, 40, 50, 60, 70, 80, 100].every((s) => seen.centSteps.has(s)), `centrifuge went through every step (${[...seen.centSteps].join(", ")})`),
        chk(seen.fillLvl != null && Math.abs(seen.fillLvl - g(ses, "CFG_Tank_Fill_Level_Pct")) < 3, `filled to ${seen.fillLvl?.toFixed(1)} % (setpoint ${g(ses, "CFG_Tank_Fill_Level_Pct")} %)`),
        chk(seen.fillTemp != null && Math.abs(seen.fillTemp - sp) <= band, `water ${seen.fillTemp?.toFixed(1)} °F at end of fill (setpoint ${sp} ±${band})`),
        chk(Math.abs(seen.washMs - g(ses, "CFG_Tank_Wash_Time")) < 2 * S, `washed ${fmtTime(seen.washMs)} (setpoint ${fmtTime(g(ses, "CFG_Tank_Wash_Time"))})`),
        chk(seen.maxCent >= g(ses, "CFG_Cent_Spin_Speed_Pct") - 2, `centrifuge reached ${seen.maxCent.toFixed(0)} % speed`),
        chk(ses.events.filter((e) => e.kind === "alarm" || e.kind === "warning").length === 0, `no alarms or warnings (${ses.events.filter((e) => e.kind === "alarm" || e.kind === "warning").map((e) => e.text).join("; ") || "none"})`),
        chk(ses.plant.s.levelPct < 1, `tank empty at the end (${ses.plant.s.levelPct.toFixed(1)} %)`),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "estop-during-spin",
    title: "E-stop while spinning: K5 drops, sequence aborts, lid stays locked until standstill, ACK restart",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.press("VAR_HMI_Cent_Start");
      until(ses, () => g(ses, "VAR_Cent_Step") === 40, 5 * MIN, inv);
      ses.advance(5 * S);
      const speedAtTrip = ses.plant.s.cent;
      ses.plant.setEstop(true);
      ses.advance(30);
      const k5Off = !ses.plc.G._IO_P3_DO_02;
      ses.advance(S);
      const aborted = g(ses, "VAR_Cent_Step") === 999, alarm = g(ses, "VAR_Alm_EStop");
      until(ses, () => ses.plant.s.cent < 0.5, 5 * MIN, inv);
      const stillLocked = ses.plant.s.locked;
      ses.plant.setEstop(false); ses.advance(S);
      ackOnce(ses); // resets SR1 (assumed manual reset on ACK)
      ackOnce(ses); // clears the latched alarm
      ackOnce(ses);
      ses.advance(2 * S);
      return { checks: [
        chk(speedAtTrip > 50, `was spinning at ${speedAtTrip.toFixed(0)} %`),
        chk(k5Off, "K5 run enable dropped within 3 scans"),
        chk(aborted && alarm, "centrifuge sequence aborted (999) and E-stop alarm latched"),
        chk(stillLocked, "lid still locked when the drum reached standstill (no unlock request during an abort)"),
        chk(!g(ses, "VAR_Alm_EStop") && g(ses, "VAR_Sys_OK"), "alarm cleared and system OK after release + ACK"),
        chk(g(ses, "VAR_Cent_Step") === 0, `centrifuge back to Idle (step ${g(ses, "VAR_Cent_Step")})`),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "vibration-trip",
    title: "Unbalanced load: vibration trips above 30 %, coast down, unlock only at standstill (Manual)",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.plant.faults.imbalance = true;
      ses.press("VAR_HMI_Cent_Start");
      until(ses, () => g(ses, "VAR_Alm_Vibration") || g(ses, "VAR_Cent_Step") === 100, 5 * MIN, inv);
      const tripSpeed = ses.plant.s.cent;
      ses.advance(S);
      const aborted = g(ses, "VAR_Cent_Step") === 999;
      ses.plant.faults.imbalance = false;
      // operator: ACK, Manual, ask for unlock + open while still coasting
      ackOnce(ses); ses.plc.set("VAR_HMI_Mode_Req", 1); ses.advance(200);
      const manual = g(ses, "VAR_Mode") === 1;
      ses.plc.set("VAR_HMI_Man_Cent_Unlock", true); ses.plc.set("VAR_HMI_Man_CentLid_Open", true);
      ses.advance(2 * S);
      const lockedWhileTurning = ses.plant.s.cent > 0.5 ? ses.plant.s.locked : true;
      until(ses, () => ses.plant.s.centLid > 0.99, 5 * MIN, inv);
      return { checks: [
        chk(g(ses, "VAR_Alm_Vibration") || tripSpeed > 0, `vibration alarm at ${tripSpeed.toFixed(0)} % speed`),
        chk(aborted, "centrifuge sequence aborted"),
        chk(manual, "Manual mode accepted after abort"),
        chk(lockedWhileTurning, "lid stayed locked while the drum was still turning (SSM + program interlock)"),
        chk(ses.plant.s.centLid > 0.99 && ses.plant.s.cent < 0.5, `lid opened after standstill (${fmtTime(ses.plc.now)})`),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "tank-lid-stuck",
    title: "Tank lid stuck: travel timeout alarm, cycle aborts, nothing else runs",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.plant.faults.tankLidStuck = true;
      ses.press("VAR_HMI_Tank_Start");
      until(ses, () => g(ses, "VAR_Alm_TankLid_Timeout"), MIN, inv);
      ses.advance(S);
      return { checks: [
        chk(g(ses, "VAR_Alm_TankLid_Timeout"), `tank lid timeout alarm after ${fmtTime(ses.plc.now)} (setpoint ${fmtTime(g(ses, "CFG_Lid_Travel_Timeout"))})`),
        chk(g(ses, "VAR_Tank_Step") === 999, "tank sequence aborted"),
        chk(!ses.plc.G._IO_EM_DO_01 && !ses.plc.G._IO_EM_DO_06 && !ses.plc.G._IO_EM_DO_07, "close solenoid and fill valves off"),
        chk(ses.plant.s.stack.red, "red stack light on"),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "field-loss-during-fill",
    title: "Field supply lost while filling: valves drop, alarm, abort",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.press("VAR_HMI_Tank_Start");
      until(ses, () => ses.plant.s.levelPct > 20, 10 * MIN, inv);
      ses.plant.faults.fieldLoss = true;
      ses.advance(S);
      const lvl = ses.plant.s.levelPct;
      ses.advance(10 * S);
      return { checks: [
        chk(g(ses, "VAR_Alm_FieldSupply"), "field supply alarm"),
        chk(g(ses, "VAR_Tank_Step") === 999, "tank sequence aborted"),
        chk(Math.abs(ses.plant.s.levelPct - lvl) < 0.1, "no more water in after the trip"),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "drain-blocked",
    title: "Blocked drain: slow drain alarm, cycle aborts before drying",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.plant.faults.drainBlocked = true;
      ses.press("VAR_HMI_Tank_Start");
      until(ses, () => g(ses, "VAR_Alm_SlowDrain") || g(ses, "VAR_Tank_Step") >= 50, 40 * MIN, inv, 200);
      ses.advance(S);
      return { checks: [
        chk(g(ses, "VAR_Alm_SlowDrain"), `slow drain alarm at ${fmtTime(ses.plc.now)}`),
        chk(g(ses, "VAR_Tank_Step") === 999, "tank sequence aborted (not drying a full tank)"),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "hot-water-cold",
    title: "Hot water supply cold: fills, temperature warning during wash, cycle still completes",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.plant.faults.hotWaterCold = true;
      ses.press("VAR_HMI_Tank_Start");
      until(ses, () => g(ses, "VAR_Tank_Step") === 100 || g(ses, "VAR_Tank_Step") === 999, 60 * MIN, inv, 200);
      return { checks: [
        chk(ses.events.some((e) => e.kind === "warning" && /temperature/i.test(e.text)), "temperature out-of-band warning raised"),
        chk(g(ses, "VAR_Tank_Step") === 100, `cycle completed (step ${g(ses, "VAR_Tank_Step")}) - warning only, no trip`),
        chk(ses.plant.s.stack.amber || g(ses, "VAR_Waiting_Operator"), "amber stack light shows"),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "lt1-frozen",
    title: "LT1 freezes mid-fill: LSH1 stops the fill, operator drains in Manual, ACK recovers",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.press("VAR_HMI_Tank_Start");
      until(ses, () => ses.plant.s.levelPct > 30, 10 * MIN, inv);
      ses.plant.faults.lt1Stuck = true;
      const hasLsh = ses.plc.has("VAR_Alm_LSH1_High");
      until(ses, () => (hasLsh && g(ses, "VAR_Alm_LSH1_High")) || g(ses, "VAR_Alm_SlowFill") || g(ses, "VAR_Fault_Active"), 20 * MIN, inv, 100);
      ses.advance(5 * S);
      const lvlTrip = ses.plant.s.levelPct, spilled = ses.plant.s.spilledGal, why = activeAlarms(ses).join(", ");
      // operator: Manual, open the drain, wait, ACK
      ses.plc.set("VAR_HMI_Mode_Req", 1); ses.advance(200);
      ses.plc.set("VAR_HMI_Man_Drain", true);
      until(ses, () => ses.plant.s.levelPct < 50, 10 * MIN, inv);
      ses.plc.set("VAR_HMI_Man_Drain", false);
      ses.plant.faults.lt1Stuck = false;
      ses.advance(2 * S); ackOnce(ses); ackOnce(ses); ses.advance(2 * S);
      return { checks: [
        chk(hasLsh, "project has the LSH1 high-level switch", { finding: !hasLsh }),
        chk(hasLsh && g(ses, "VAR_Alm_LSH1_High") === false && ses.events.some((e) => /LSH1/.test(e.text)), `LSH1 alarm raised (fill stopped at ${lvlTrip.toFixed(1)} %, alarms then: ${why})`, { finding: !hasLsh }),
        chk(spilled < 0.01, spilled > 0.01 ? `FINDING: tank overflowed ${spilled.toFixed(1)} gal - overfill relies on LT1 only` : "no overflow", { finding: !hasLsh }),
        chk(ses.plant.s.levelPct < 50, `operator could drain in Manual while the alarm was latched (${ses.plant.s.levelPct.toFixed(1)} %)`),
        chk(g(ses, "VAR_Sys_OK"), `system OK again after ACK (${activeAlarms(ses).join(", ") || "no alarms"})`),
        ...inv.results(hasLsh ? [] : ["spill"]),
      ] };
    },
  },
  {
    id: "lsh1-wire-break",
    title: "LSH1 wire break: alarm at once, no filling (fail-safe switch)",
    async run(ses) {
      if (!ses.plc.has("VAR_Alm_LSH1_High")) return { checks: [chk(false, "project has no LSH1 switch", { finding: true })] };
      const inv = invariants(ses);
      startAuto(ses);
      ses.plant.faults.lsh1Fail = true;
      ses.advance(S);
      ses.press("VAR_HMI_Tank_Start");
      ses.advance(30 * S);
      return { checks: [
        chk(g(ses, "VAR_Alm_LSH1_High"), "LSH1 alarm on wire break"),
        chk(!ses.plc.G._IO_EM_DO_06 && !ses.plc.G._IO_EM_DO_07 && ses.plant.s.levelPct < 0.1, "no fill valve opened"),
        chk(g(ses, "VAR_Tank_Step") === 0 || g(ses, "VAR_Tank_Step") === 999, `tank cycle did not run (step ${g(ses, "VAR_Tank_Step")})`),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "manual-interlocks",
    title: "Manual mode: interlocks still apply (dry pump, centrifuge with lid open, fill above high level)",
    async run(ses) {
      ses.advance(2 * S);
      ses.plc.set("VAR_HMI_Mode_Req", 1); ses.advance(200);
      ses.plc.set("VAR_HMI_Man_Recirc_Run", true);
      ses.plc.set("VAR_HMI_Man_Cent_Run", true);
      ses.advance(2 * S);
      const k4 = ses.plc.G._IO_P3_DO_01, k5 = ses.plc.G._IO_P3_DO_02;
      ses.plc.set("VAR_HMI_Man_Recirc_Run", false); ses.plc.set("VAR_HMI_Man_Cent_Run", false);
      ses.plc.set("VAR_HMI_Man_TankLid_Close", true);
      until(ses, () => ses.plant.s.tankLid < 0.01, MIN);
      ses.plc.set("VAR_HMI_Man_TankLid_Close", false);
      ses.plc.set("VAR_HMI_Man_Fill_Cold", true); ses.plc.set("VAR_HMI_Man_Fill_Hot", true);
      until(ses, () => ses.plant.s.levelPct >= g(ses, "CFG_Tank_High_Level_Pct") + 2 || g(ses, "VAR_Alm_HighLevel"), 20 * MIN);
      ses.advance(5 * S);
      const lvl = ses.plant.s.levelPct;
      ses.advance(30 * S);
      return { checks: [
        chk(g(ses, "VAR_Mode") === 1, "Manual mode"),
        chk(!k4, "recirc pump refused with an empty tank (pump minimum level)"),
        chk(!k5, "centrifuge refused with the lid open / unlocked"),
        chk(!ses.plc.G._IO_EM_DO_06 && !ses.plc.G._IO_EM_DO_07, "manual fill valves closed at the high level"),
        chk(Math.abs(ses.plant.s.levelPct - lvl) < 0.2 && ses.plant.s.spilledGal === 0, `level held at ${lvl.toFixed(1)} %, no overflow`),
      ] };
    },
  },
  {
    id: "low-air-during-wash",
    title: "Air pressure lost while washing: alarm, pump stops, abort, ACK after air returns -> Idle",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.press("VAR_HMI_Tank_Start");
      const washing = until(ses, () => g(ses, "VAR_Tank_Step") === 30, 15 * MIN, inv, 100);
      ses.advance(10 * S);
      const pumpBefore = ses.plc.G._IO_P3_DO_01;
      ses.plant.faults.lowAir = true;
      ses.advance(S);
      const alarm = g(ses, "VAR_Alm_LowAir"), aborted = g(ses, "VAR_Tank_Step") === 999, pumpOff = !ses.plc.G._IO_P3_DO_01;
      ackOnce(ses);
      const stillLatched = g(ses, "VAR_Alm_LowAir");
      ses.plant.faults.lowAir = false; ses.advance(S);
      ackOnce(ses); ses.advance(S);
      return { checks: [
        chk(washing && pumpBefore, "washing with the recirc pump running"),
        chk(alarm && aborted, "low air alarm latched and tank sequence aborted"),
        chk(pumpOff, "K4 recirc run enable dropped"),
        chk(stillLatched, "ACK while the air is still low does not clear the alarm"),
        chk(!g(ses, "VAR_Alm_LowAir") && g(ses, "VAR_Tank_Step") === 0 && g(ses, "VAR_Sys_OK"), `alarm cleared, tank back to Idle after air returns + ACK (step ${g(ses, "VAR_Tank_Step")})`),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "recirc-vfd-fault",
    title: "VFD2 recirc drive faults mid-wash: alarm + horn, K4 drops, abort, ACK silences horn",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.press("VAR_HMI_Tank_Start");
      until(ses, () => g(ses, "VAR_Tank_Step") === 30, 15 * MIN, inv, 100);
      ses.advance(20 * S);
      ses.plant.faults.vfd2Fault = true;
      ses.advance(S);
      const alarm = g(ses, "VAR_Alm_VFD2_Fault"), horn = ses.plant.s.stack.horn, red = ses.plant.s.stack.red;
      const aborted = g(ses, "VAR_Tank_Step") === 999, k4 = ses.plc.G._IO_P3_DO_01, ao = Number(ses.plc.G._IO_X2_AO_01) || 0;
      ackOnce(ses);
      return { checks: [
        chk(alarm, "VFD2 fault alarm latched"),
        chk(horn && red, "horn sounds and red stack light on"),
        chk(aborted, "tank sequence aborted"),
        chk(!k4 && ao === 0, `K4 off and AO1 speed reference 0 (${ao})`),
        chk(!ses.plant.s.stack.horn && g(ses, "VAR_Alm_VFD2_Fault"), "ACK silences the horn; alarm stays while the drive is still faulted"),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "blower-vfd-fault",
    title: "VFD1 blower drive faults while drying: alarm, K3 drops, abort, tank lid stays closed",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.press("VAR_HMI_Tank_Start");
      const drying = until(ses, () => g(ses, "VAR_Tank_Step") === 50, 40 * MIN, inv, 200);
      ses.advance(30 * S);
      const blowerBefore = ses.plant.s.blower;
      ses.plant.faults.vfd1Fault = true;
      ses.advance(S);
      const k3 = ses.plc.G._IO_P3_DO_00;
      ses.advance(30 * S);
      return { checks: [
        chk(drying && blowerBefore > 50, `drying with the blower at ${blowerBefore.toFixed(0)} %`),
        chk(g(ses, "VAR_Alm_VFD1_Fault"), "VFD1 fault alarm latched"),
        chk(!k3, "K3 blower run enable dropped"),
        chk(g(ses, "VAR_Tank_Step") === 999, "tank sequence aborted"),
        chk(ses.plant.s.tankLid < 0.01, "tank lid stayed closed (no automatic open after an abort)"),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "cent-vfd-fault",
    title: "VFD3 centrifuge drive faults at speed: K5 drops, drum coasts, lid stays locked until standstill",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.press("VAR_HMI_Cent_Start");
      until(ses, () => g(ses, "VAR_Cent_Step") === 40, 5 * MIN, inv);
      ses.advance(10 * S);
      const speed = ses.plant.s.cent;
      ses.plant.faults.vfd3Fault = true;
      ses.advance(100);
      const k5Off = !ses.plc.G._IO_P3_DO_02, alarm = g(ses, "VAR_Alm_VFD3_Fault");
      let unlockedWhileTurning = false;
      until(ses, () => ses.plant.s.cent < 0.5, 10 * MIN, { check() { inv.check(); if (ses.plant.s.cent > 0.5 && !ses.plant.s.locked) unlockedWhileTurning = true; } });
      return { checks: [
        chk(speed > 90, `spinning at ${speed.toFixed(0)} % before the fault`),
        chk(alarm && k5Off, "VFD3 fault alarm and K5 run enable dropped"),
        chk(g(ses, "VAR_Cent_Step") === 999, "centrifuge sequence aborted"),
        chk(!unlockedWhileTurning, `lid stayed locked during the coast-down (standstill at ${fmtTime(ses.plc.now)})`),
        chk(!g(ses, "VAR_Alm_SpinNotLocked"), "no spinning-not-locked alarm"),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "cent-lock-no-engage",
    title: "SR3 lock won't engage: lock timeout, centrifuge never gets a run enable",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.plant.faults.lockNoEngage = true;
      ses.press("VAR_HMI_Cent_Start");
      let k5Ever = false;
      until(ses, () => g(ses, "VAR_Alm_CentLock_Timeout") || g(ses, "VAR_Cent_Step") >= 30, 2 * MIN, { check() { inv.check(); if (ses.plc.G._IO_P3_DO_02) k5Ever = true; } });
      ses.advance(5 * S);
      return { checks: [
        chk(g(ses, "VAR_Alm_CentLock_Timeout"), `lock timeout alarm (setpoint ${fmtTime(g(ses, "CFG_Cent_Lock_Timeout"))})`),
        chk(g(ses, "VAR_Cent_Step") === 999, `centrifuge sequence aborted (step ${g(ses, "VAR_Cent_Step")})`),
        chk(!k5Ever && ses.plant.s.cent === 0, "K5 never energized, drum never turned"),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "cent-lock-no-release",
    title: "SR3 lock won't release after a spin: unlock timeout, lid stays closed and locked",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.plant.faults.lockNoRelease = true;
      ses.press("VAR_HMI_Cent_Start");
      let sv2a = false;
      const watch = { check() { inv.check(); if (ses.plc.G._IO_EM_DO_02) sv2a = true; } };
      const reached = until(ses, () => g(ses, "VAR_Cent_Step") === 70, 10 * MIN, watch);
      until(ses, () => g(ses, "VAR_Alm_CentLock_Timeout"), MIN, watch);
      until(ses, () => false, 5 * S, watch);
      return { checks: [
        chk(reached, "spin finished, sequence reached Unlock at standstill"),
        chk(g(ses, "VAR_Alm_CentLock_Timeout"), "unlock timeout alarm"),
        chk(g(ses, "VAR_Cent_Step") === 999, "centrifuge sequence aborted"),
        chk(ses.plant.s.locked && ses.plant.s.centLid < 0.01, "lid still closed and locked"),
        chk(!sv2a, "SV2A open solenoid never driven against the lock"),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "cent-lid-stuck",
    title: "Centrifuge lid stuck open: travel timeout, close solenoid drops, no spin",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.plant.faults.centLidStuck = true;
      ses.press("VAR_HMI_Cent_Start");
      until(ses, () => g(ses, "VAR_Alm_CentLid_Timeout"), MIN, inv);
      const t = ses.plc.now;
      ses.advance(S);
      return { checks: [
        chk(g(ses, "VAR_Alm_CentLid_Timeout"), `centrifuge lid timeout alarm at ${fmtTime(t)} (setpoint ${fmtTime(g(ses, "CFG_Lid_Travel_Timeout"))})`),
        chk(g(ses, "VAR_Cent_Step") === 999, "centrifuge sequence aborted"),
        chk(!ses.plc.G._IO_EM_DO_03 && !ses.plc.G._IO_P3_DO_02, "SV2B close solenoid and K5 off"),
        chk(ses.plant.s.cent === 0, "drum never turned"),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "slow-fill",
    title: "Low water pressure: fill timeout raises slow-fill alarm, valves close, abort",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.plant.faults.slowFill = true;
      ses.press("VAR_HMI_Tank_Start");
      until(ses, () => g(ses, "VAR_Alm_SlowFill") || g(ses, "VAR_Tank_Step") >= 30, 30 * MIN, inv, 200);
      ses.advance(S);
      const lvl = ses.plant.s.levelPct;
      ses.advance(10 * S);
      return { checks: [
        chk(g(ses, "VAR_Alm_SlowFill"), `slow fill alarm at ${fmtTime(ses.plc.now)} (fill timeout ${fmtTime(g(ses, "CFG_Tank_Fill_Timeout"))}, level ${lvl.toFixed(1)} %)`),
        chk(lvl < g(ses, "CFG_Tank_Fill_Level_Pct"), "fill level not reached"),
        chk(g(ses, "VAR_Tank_Step") === 999, "tank sequence aborted"),
        chk(!ses.plc.G._IO_EM_DO_06 && !ses.plc.G._IO_EM_DO_07 && Math.abs(ses.plant.s.levelPct - lvl) < 0.1, "fill valves closed, no more water in"),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "lt1-wire-break",
    title: "LT1 wire break while filling: analog fault alarm, fill stops, no false high-level alarm",
    async run(ses) {
      const inv = invariants(ses);
      startAuto(ses);
      ses.press("VAR_HMI_Tank_Start");
      until(ses, () => ses.plant.s.levelPct > 30, 10 * MIN, inv);
      ses.plant.faults.lt1Fail = true;
      ses.advance(2 * S);
      const lvl = ses.plant.s.levelPct;
      ses.advance(20 * S);
      return { checks: [
        chk(g(ses, "AI_Tank_Level_Fault"), "LT1 fault detected (signal below 4 mA)"),
        chk(g(ses, "VAR_Alm_AI_Fault"), "analog fault alarm latched"),
        chk(g(ses, "VAR_Tank_Step") === 999, "tank sequence aborted"),
        chk(!ses.plc.G._IO_EM_DO_06 && !ses.plc.G._IO_EM_DO_07 && Math.abs(ses.plant.s.levelPct - lvl) < 0.1, `fill valves closed, level held at ${lvl.toFixed(1)} %`),
        chk(!g(ses, "VAR_Alm_HighLevel"), "no false high-level alarm from the broken signal"),
        ...inv.results(),
      ] };
    },
  },
];
