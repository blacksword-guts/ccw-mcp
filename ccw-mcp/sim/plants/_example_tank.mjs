// EXAMPLE plant model - a template, not registered (files starting with "_" are skipped).
// Copy to sim/plants/<your_machine>.mjs, rename the tags to your project's, then import it in
// sim/plants/index.mjs and add it to PLANTS. Walkthrough: docs/plant-models.md.
//
// Machine: one water tank. Fill valve V1 (DO0), drain pump P1 (DO1) with a running contact (DI1),
// high-level float switch LSH (DI0, 1 = OK, opens on high level or a broken wire), level transmitter LT1
// on a 4-20 mA input of expansion slot 1 (raw value = µA, 4000..20000), ACK pushbutton (DI2).
import { S, MIN, until, chk, activeAlarms, invariants } from "../scenarios.mjs";

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// ---------------------------------------------------------------- 1. meta: what the UI and the session show
export const meta = {
  id: "example_tank",
  title: "Example tank (fill valve, drain pump, LT1, LSH)",
  matches: /^ExampleTank$/i, // solution names this model is used for
  // sequence step variables: names per value; optional `et` = TIME variable with the step's elapsed time;
  // progress bar per step: { value, target } (variables) or { time } (TIME setpoint compared with `et`)
  steps: {
    VAR_Step: { label: "Tank", names: { 0: "Idle", 10: "Fill", 20: "Drain", 999: "Aborted - ACK" },
      progress: { 10: { value: "AI_Level_Pct", target: "CFG_Fill_Level_Pct" } } },
  },
  modes: null, // or { tag: "VAR_Mode", request: "VAR_HMI_Mode_Req", names: { 0: "Off", 1: "Manual", 2: "Auto" } }
  commands: [{ tag: "VAR_HMI_Start", label: "Start cycle" }, { tag: "VAR_HMI_Stop", label: "Stop" }], // one-shot BOOLs
  manual: [], // maintained BOOL toggles: [{ tag, label }]
  alarms: [{ tag: "VAR_Alm_HighLevel", text: "Tank high level (LSH)", warning: false }],
  setpoints: [{ tag: "CFG_Fill_Level_Pct", label: "Fill level", unit: "%" }], // unit "time" = TIME shown in s
  io: [
    { tag: "_IO_EM_DI_00", point: "DI0", label: "LSH high-level switch (1 = OK)", dir: "in", analog: false },
    { tag: "_IO_EM_DI_01", point: "DI1", label: "P1 running contact", dir: "in", analog: false },
    { tag: "_IO_EM_DI_02", point: "DI2", label: "ACK pushbutton", dir: "in", analog: false },
    { tag: "_IO_EM_DO_00", point: "DO0", label: "V1 fill valve", dir: "out", analog: false },
    { tag: "_IO_EM_DO_01", point: "DO1", label: "P1 drain pump", dir: "out", analog: false },
    { tag: "_IO_X1_AI_00", point: "IF4-0", label: "LT1 level 4-20 mA", dir: "in", analog: true, format: (v) => `${((Number(v) || 0) / 1000).toFixed(2)} mA` },
  ],
  faults: [ // ids are keys of plant.faults; step() reads them
    { id: "v1StuckOpen", label: "V1 stuck open", group: "Valves" },
    { id: "lt1Fail", label: "LT1 wire break (0 mA)", group: "Instruments" },
  ],
  trends: [{ tag: "AI_Level_Pct", label: "Level %", plant: "levelPct", max: 100 }], // plant: key of plant.s to plot instead
  buttons: [{ id: "ack", label: "ACK", style: "ack", title: "ACK pushbutton (DI2)", press: (p) => { p.ackUntil = p.now + 400; return "ACK pushbutton"; }, on: (p) => p.now < p.ackUntil }],
};

// ---------------------------------------------------------------- 2. plant: physics, by physical I/O point
export const defaults = { tankGal: 100, fillGpm: 20, pumpGpm: 30, lshPct: 95 };

/** Editable in the UI's Program check tab. */
export const config = [
  { key: "tankGal", label: "Tank volume (gal)" },
  { key: "fillGpm", label: "V1 flow (gpm)" },
  { key: "pumpGpm", label: "P1 flow (gpm)" },
];
export const assumptions = "Assumed: V1 is normally closed (spring return); P1 stops instantly; LSH float sits at 95 % of the LT1 span.";

export function createPlant(options = {}) {
  const cfg = { ...defaults, ...options };
  const plant = { cfg, faults: Object.fromEntries(meta.faults.map((f) => [f.id, false])), s: null, now: 0, ackUntil: -1 };
  plant.reset = () => { plant.s = { vol: 0, levelPct: 0, spilledGal: 0, v1: false, p1: false }; plant.now = 0; plant.ackUntil = -1; };
  plant.reset();

  /** One time slice: read the PLC outputs (last scan) from G, move the machine, write the PLC inputs into G. */
  plant.step = (G, dtMs) => {
    const s = plant.s, f = plant.faults, dt = dtMs / 1000;
    plant.now += dtMs;
    s.v1 = !!G._IO_EM_DO_00 || f.v1StuckOpen;
    s.p1 = !!G._IO_EM_DO_01;
    s.vol += (s.v1 ? cfg.fillGpm : 0) * dt / 60 - (s.p1 ? Math.min(s.vol, cfg.pumpGpm * dt / 60) : 0);
    if (s.vol > cfg.tankGal) { s.spilledGal += s.vol - cfg.tankGal; s.vol = cfg.tankGal; }
    s.vol = Math.max(0, s.vol);
    s.levelPct = (s.vol / cfg.tankGal) * 100;
    G._IO_EM_DI_00 = s.levelPct < cfg.lshPct; // fail-safe contact
    G._IO_EM_DI_01 = s.p1;
    G._IO_EM_DI_02 = plant.now < plant.ackUntil;
    G._IO_X1_AI_00 = f.lt1Fail ? 0 : Math.round((4 + 16 * clamp(s.levelPct, 0, 100) / 100) * 1000);
  };
  plant.view = () => ({ ...plant.s, faults: { ...plant.faults } });
  return plant;
}

// ---------------------------------------------------------------- 3. drawing (optional): SVG + per-frame update
export const drawing = {
  svg: `<svg viewBox="0 0 400 260">
    <rect class="vessel" x="140" y="30" width="120" height="200"/>
    <rect class="water" id="exWater" x="141" y="229" width="118" height="0"/>
    <text class="vesselTxt" id="exLevel" x="200" y="140">0 %</text>
    <path class="pipe" id="exFill" d="M40 50 H140"/><text class="lbl" x="40" y="40">V1 fill</text>
    <path class="pipe" id="exDrain" d="M260 220 H360"/><text class="lbl" x="300" y="210">P1 drain</text>
  </svg>`,
  render(ses, root, { realMs }) {
    const s = ses.plant.s, h = (s.levelPct / 100) * 198;
    const q = (id) => root.querySelector(`#${id}`);
    q("exWater").setAttribute("y", 229 - h); q("exWater").setAttribute("height", h);
    q("exLevel").textContent = `${s.levelPct.toFixed(1)} %`;
    q("exFill").classList.toggle("flow", s.v1);
    q("exDrain").classList.toggle("flow", s.p1 && s.vol > 0.05);
  },
};

// ---------------------------------------------------------------- 4. scenarios (optional): commissioning tests
const safety = (ses) => invariants(ses, {
  spill: (x) => x.plant.s.spilledGal > 0.01 && `tank overflowed (${x.plant.s.spilledGal.toFixed(1)} gal)`,
  pumpDry: (x) => x.plc.G._IO_EM_DO_01 && x.plant.s.vol <= 0 && x.plc.get("VAR_Step") !== 20 && "pump running dry outside the drain step",
});

export const scenarios = [
  {
    id: "tank-cycle",
    title: "Start: fill to the setpoint, then drain, no alarms",
    async run(ses) {
      const inv = safety(ses);
      ses.advance(S);
      ses.press("VAR_HMI_Start");
      const filled = until(ses, () => ses.plc.get("VAR_Step") === 20, 10 * MIN, inv);
      const peak = ses.plant.s.levelPct;
      const done = until(ses, () => ses.plc.get("VAR_Step") === 0, 10 * MIN, inv);
      return { checks: [
        chk(filled, `reached the drain step (level ${peak.toFixed(1)} %)`),
        chk(Math.abs(peak - ses.plc.get("CFG_Fill_Level_Pct")) < 3, "filled to within 3 % of the setpoint"),
        chk(done && ses.plant.s.vol < 0.5, "drained and back to Idle"),
        chk(activeAlarms(ses).length === 0, `no alarms (${activeAlarms(ses).join(", ") || "none"})`),
        ...inv.results(),
      ] };
    },
  },
  {
    id: "v1-stuck-open",
    title: "V1 stuck open: LSH trips the high-level alarm before the tank overflows",
    async run(ses) {
      const inv = safety(ses);
      ses.advance(S);
      ses.plant.faults.v1StuckOpen = true;
      const tripped = until(ses, () => ses.plc.get("VAR_Alm_HighLevel"), 10 * MIN, inv);
      until(ses, () => false, MIN, inv); // keep going: the pump must keep the level below the rim
      return { checks: [chk(tripped, "VAR_Alm_HighLevel set"), chk(ses.plc.get("VAR_Step") === 999, "sequence aborted"), ...inv.results()] };
    },
  },
];

/** Mutation tests for test/scenarios.test.mjs: [POU, exact text, replacement] that removes what the scenario checks. */
export const mutants = {
  "v1-stuck-open": ["Main", "VAR_Alm_HighLevel := VAR_Alm_HighLevel OR NOT _IO_EM_DI_00;", "VAR_Alm_HighLevel := FALSE;"],
};

// ---------------------------------------------------------------- 5. auto operator (optional)
/** Runs the machine unattended in the UI ("Auto operator"): start, wait for Idle, start again. */
export function createAutoOperator() {
  let cycles = 0, last = 0;
  return {
    get cycles() { return cycles; },
    step(ses) {
      const st = ses.plc.get("VAR_Step");
      if (ses.plc.get("VAR_Alm_HighLevel")) return; // a human has to look at alarms
      if (st === 0 && ses.plc.now - last > 5 * S) { ses.press("VAR_HMI_Start"); last = ses.plc.now; cycles++; }
    },
  };
}
