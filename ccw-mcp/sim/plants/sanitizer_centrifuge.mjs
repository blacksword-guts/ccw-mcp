// Plant model: Sanitizer and Centrifuge panel (Micro850 2080-L50E-48QWB, OB4 slot 2, OW4I slot 3,
// 2085-IF4 expansion 1, 2085-OF4 expansion 2). Wired by PHYSICAL I/O point, exactly like the panel
// drawings, so the project's own Inputs/Outputs mapping is exercised too.
//
// What is simulated: water in/out of the tank (hot/cold mixing, drain), LT1/TT1 4-20 mA, both
// pneumatic lids, the recirc pump, the drying blower, the centrifuge drive, the SR3 guard lock with
// the SSM standstill contact, SR1 E-stop relay + STO, field supply, air, vibration, stack light.
// Not simulated (operator work): chemicals, loading/unloading parts and drums.

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export const meta = {
  id: "sanitizer_centrifuge",
  title: "Sanitizer and Centrifuge Panel",
  matches: /sanitizer|centrifuge/i,
  steps: {
    VAR_Tank_Step: {
      label: "Tank", et: "VAR_Tank_Step_ET",
      names: { 0: "Idle", 10: "Close lid", 20: "Fill", 30: "Wash", 40: "Drain", 50: "Dry", 60: "Open lid", 100: "Done - unload, ACK", 999: "Aborted - ACK" },
      progress: { 20: { value: "AI_Tank_Level_Pct", target: "CFG_Tank_Fill_Level_Pct" }, 30: { time: "CFG_Tank_Wash_Time" }, 50: { time: "CFG_Tank_Dry_Time" } },
    },
    VAR_Cent_Step: {
      label: "Centrifuge", et: "VAR_Cent_Step_ET",
      names: { 0: "Idle", 10: "Close lid", 20: "Wait lock", 30: "Spin up", 40: "Spin", 50: "Spin down", 60: "Wait standstill", 70: "Unlock", 80: "Open lid", 100: "Done - unload, ACK", 999: "Aborted - ACK" },
      progress: { 30: { time: "CFG_Cent_Ramp_Time" }, 40: { time: "CFG_Cent_Spin_Time" }, 50: { time: "CFG_Cent_Ramp_Time" }, 60: { time: "CFG_Cent_Standstill_Delay" } },
    },
  },
  modes: { tag: "VAR_Mode", request: "VAR_HMI_Mode_Req", names: { 0: "Off", 1: "Manual", 2: "Auto" } },
  commands: [
    { tag: "VAR_HMI_Tank_Start", label: "Start tank cycle" },
    { tag: "VAR_HMI_Cent_Start", label: "Start centrifuge" },
    { tag: "VAR_HMI_Stop", label: "Stop (abort)" },
  ],
  manual: [
    { tag: "VAR_HMI_Man_TankLid_Open", label: "Tank lid open" }, { tag: "VAR_HMI_Man_TankLid_Close", label: "Tank lid close" },
    { tag: "VAR_HMI_Man_Fill_Cold", label: "V1 cold fill" }, { tag: "VAR_HMI_Man_Fill_Hot", label: "V2 hot fill" },
    { tag: "VAR_HMI_Man_Drain", label: "V3 drain" }, { tag: "VAR_HMI_Man_Recirc_Run", label: "Recirc pump" },
    { tag: "VAR_HMI_Man_Blower_Run", label: "Blower" }, { tag: "VAR_HMI_Man_CentLid_Open", label: "Cent lid open" },
    { tag: "VAR_HMI_Man_CentLid_Close", label: "Cent lid close" }, { tag: "VAR_HMI_Man_Cent_Unlock", label: "Cent unlock" },
    { tag: "VAR_HMI_Man_Cent_Run", label: "Centrifuge run" },
  ],
  alarms: [
    ["VAR_Alm_EStop", "E-stop tripped"], ["VAR_Alm_FieldSupply", "Field supply lost"], ["VAR_Alm_LowAir", "Low air pressure"],
    ["VAR_Alm_VFD1_Fault", "VFD1 blower fault"], ["VAR_Alm_VFD2_Fault", "VFD2 recirc fault"], ["VAR_Alm_VFD3_Fault", "VFD3 centrifuge fault"],
    ["VAR_Alm_Vibration", "Centrifuge vibration"], ["VAR_Alm_TankLid_Timeout", "Tank lid travel timeout"],
    ["VAR_Alm_CentLid_Timeout", "Centrifuge lid travel timeout"], ["VAR_Alm_CentLock_Timeout", "Centrifuge lid lock/unlock timeout"],
    ["VAR_Alm_SpinNotLocked", "Spinning while lid not locked"], ["VAR_Alm_SlowFill", "Slow fill"], ["VAR_Alm_SlowDrain", "Slow drain"],
    ["VAR_Alm_HighLevel", "Tank high level"], ["VAR_Alm_AI_Fault", "Analog signal fault (LT1/TT1)"], ["VAR_Alm_LSH1_High", "LSH1 high-level switch tripped"], ["VAR_Wrn_TankTemp", "Tank temperature out of band (warning)"],
  ].map(([tag, text]) => ({ tag, text, warning: tag.startsWith("VAR_Wrn") })),
  setpoints: [
    ["CFG_Tank_Fill_Level_Pct", "Fill level", "%"], ["CFG_Tank_High_Level_Pct", "High level alarm", "%"], ["CFG_Tank_Empty_Level_Pct", "Empty level", "%"],
    ["CFG_Tank_Fill_Temp_F", "Fill temperature", "°F"], ["CFG_Tank_Temp_Deadband_F", "Mix deadband", "°F"], ["CFG_Tank_Temp_Band_F", "Temp warning band", "°F"],
    ["CFG_Tank_Wash_Time", "Wash time", "time"], ["CFG_Tank_Drain_Extra_Time", "Extra drain time", "time"], ["CFG_Tank_Dry_Time", "Dry time", "time"],
    ["CFG_Tank_Fill_Timeout", "Fill timeout", "time"], ["CFG_Tank_Drain_Timeout", "Drain timeout", "time"],
    ["CFG_Recirc_Speed_Pct", "Recirc speed", "%"], ["CFG_Blower_Speed_Pct", "Blower speed", "%"],
    ["CFG_Cent_Spin_Speed_Pct", "Spin speed", "%"], ["CFG_Cent_Spin_Time", "Spin time", "time"], ["CFG_Cent_Ramp_Time", "Spin ramp", "time"],
    ["CFG_Cent_Lock_Timeout", "Lock timeout", "time"], ["CFG_Cent_Standstill_Delay", "Standstill delay", "time"], ["CFG_Lid_Travel_Timeout", "Lid travel timeout", "time"],
  ].map(([tag, label, unit]) => ({ tag, label, unit })),
  io: [
    ["_IO_EM_DI_00", "DI0", "SR1 E-stop tripped (1 = tripped)"], ["_IO_EM_DI_01", "DI1", "ACK pushbutton"],
    ["_IO_EM_DI_02", "DI2", "SR3 centrifuge lid NOT locked"], ["_IO_EM_DI_03", "DI3", "Vibration switch OK (0 = trip)"],
    ["_IO_EM_DI_04", "DI4", "PX4 centrifuge lid open"], ["_IO_EM_DI_05", "DI5", "PX1 tank lid closed"], ["_IO_EM_DI_06", "DI6", "PX2 tank lid open"],
    ["_IO_EM_DI_07", "DI7", "VFD1 blower healthy"], ["_IO_EM_DI_08", "DI8", "VFD2 recirc healthy"], ["_IO_EM_DI_09", "DI9", "VFD3 centrifuge healthy"],
    ["_IO_EM_DI_10", "DI10", "Centrifuge speed above zero"], ["_IO_EM_DI_11", "DI11", "Field supply live"], ["_IO_EM_DI_12", "DI12", "Air pressure OK"],
    ["_IO_EM_DI_13", "DI13", "spare (reserved: centrifuge lid closed)"], ["_IO_EM_DI_14", "DI14", "LSH1 tank high-level switch (1 = OK)"],
    ["_IO_EM_DO_00", "DO0", "SV1A tank lid open"], ["_IO_EM_DO_01", "DO1", "SV1B tank lid close"], ["_IO_EM_DO_02", "DO2", "SV2A centrifuge lid open"],
    ["_IO_EM_DO_03", "DO3", "SV2B centrifuge lid close"], ["_IO_EM_DO_06", "DO6", "V1 domestic water fill"], ["_IO_EM_DO_07", "DO7", "V2 hot water fill"],
    ["_IO_EM_DO_08", "DO8", "V3 tank drain"], ["_IO_EM_DO_09", "DO9", "S3 lid unlock request (via SSM)"],
    ["_IO_P2_DO_00", "OB4-0", "Stack red"], ["_IO_P2_DO_01", "OB4-1", "Stack amber"], ["_IO_P2_DO_02", "OB4-2", "Stack green"], ["_IO_P2_DO_03", "OB4-3", "Horn"],
    ["_IO_P3_DO_00", "OW4I-0", "K3 blower run enable"], ["_IO_P3_DO_01", "OW4I-1", "K4 recirc run enable"], ["_IO_P3_DO_02", "OW4I-2", "K5 centrifuge run enable"],
    ["_IO_X1_AI_00", "IF4-0", "LT1 tank level 4-20 mA"], ["_IO_X1_AI_01", "IF4-1", "TT1 tank temperature 4-20 mA"],
    ["_IO_X2_AO_00", "OF4-0", "VFD1 blower speed 0-10 V"], ["_IO_X2_AO_01", "OF4-1", "VFD2 recirc speed 0-10 V"], ["_IO_X2_AO_02", "OF4-2", "VFD3 centrifuge speed 0-10 V"],
  ].map(([tag, point, label]) => ({ tag, point, label, dir: /_(DI|AI)_/.test(tag) ? "in" : "out", analog: /_(AI|AO)_/.test(tag) })),
  faults: [
    { id: "fieldLoss", label: "Field supply lost", group: "Power / air" },
    { id: "lowAir", label: "Low air pressure", group: "Power / air" },
    { id: "vfd1Fault", label: "VFD1 blower fault", group: "Drives" },
    { id: "vfd2Fault", label: "VFD2 recirc fault", group: "Drives" },
    { id: "vfd3Fault", label: "VFD3 centrifuge fault", group: "Drives" },
    { id: "imbalance", label: "Unbalanced load (vibration above 30 %)", group: "Centrifuge" },
    { id: "lockNoEngage", label: "SR3 lock won't engage", group: "Centrifuge" },
    { id: "lockNoRelease", label: "SR3 lock won't release", group: "Centrifuge" },
    { id: "centLidStuck", label: "Centrifuge lid stuck", group: "Centrifuge" },
    { id: "tankLidStuck", label: "Tank lid stuck", group: "Tank" },
    { id: "slowFill", label: "Low water pressure (slow fill)", group: "Tank" },
    { id: "hotWaterCold", label: "Hot water supply cold (60 °F)", group: "Tank" },
    { id: "drainBlocked", label: "Drain blocked", group: "Tank" },
    { id: "lt1Fail", label: "LT1 wire break (0 mA)", group: "Instruments" },
    { id: "lt1Stuck", label: "LT1 frozen at current reading", group: "Instruments" },
    { id: "tt1Fail", label: "TT1 wire break (0 mA)", group: "Instruments" },
    { id: "lsh1Fail", label: "LSH1 wire break", group: "Instruments" },
    { id: "lsh1Stuck", label: "LSH1 stuck OK (never trips)", group: "Instruments" },
  ],
  trends: [
    { tag: "AI_Tank_Level_Pct", label: "Level %", plant: "levelPct", max: 100 },
    { tag: "AI_Tank_Temp_F", label: "Temp °F", plant: "tempF", max: 200 },
    { tag: "AO_Cent_Speed_Pct", label: "Cent ref %", plant: "centSpeed", max: 100 },
  ],
};

export const defaults = {
  tankGal: 80, lsh1Pct: 95 /* LSH1 float switch height, % of LT1 span */, coldGpm: 10, hotGpm: 10, drainGpmFull: 24,
  coldF: 55, hotF: 150, ambientF: 70,
  tankLidTravelS: 6, centLidTravelS: 4,
  lidValve: "detented", // "detented" (5/2 double solenoid: lid keeps moving when the coil drops) or "blocked" (closed-center 5/3)
  centAccelS: 10, centDecelS: 20, centCoastTauS: 25,
  pumpAccelS: 3, blowerAccelS: 5,
};

export function createPlant(options = {}) {
  const cfg = { ...defaults, ...options };
  const plant = {
    cfg,
    faults: Object.fromEntries(meta.faults.map((f) => [f.id, false])),
    s: null,
    estopPressed: false,
    ackUntil: -1,
    now: 0,
  };
  plant.reset = () => {
    plant.s = {
      vol: 0, tempF: cfg.ambientF, wet: 0,
      tankLid: 1, tankLidValve: null, // start with the lid open (unloaded)
      centLid: 1, centLidValve: null, locked: false,
      blower: 0, recirc: 0, cent: 0,
      sr1Tripped: false, lt1Frozen: null,
      v1: false, v2: false, v3: false, unlockCoil: false,
      stack: { red: false, amber: false, green: false, horn: false },
      spilledGal: 0,
    };
    plant.estopPressed = false; plant.ackUntil = -1; plant.now = 0;
  };
  plant.reset();

  plant.pressAck = (ms = 300) => { plant.ackUntil = plant.now + ms; };
  plant.setEstop = (pressed) => { plant.estopPressed = !!pressed; };

  /** One time slice: read the PLC's outputs (last scan), move the machine, write the PLC's inputs. */
  plant.step = (G, dtMs) => {
    const s = plant.s, f = plant.faults, dt = dtMs / 1000;
    plant.now += dtMs;
    const fieldLive = !f.fieldLoss;
    const airOk = !f.lowAir;
    const ackPb = plant.now < plant.ackUntil;

    // --- SR1 safety relay (ASSUMPTION: manual monitored reset on the ACK button after the E-stop is released)
    if (plant.estopPressed) s.sr1Tripped = true;
    else if (s.sr1Tripped && ackPb) s.sr1Tripped = false;
    const sto = s.sr1Tripped;

    // --- outputs from the PLC (24 V field supply powers solenoids and valve coils)
    const out = (k) => !!G[k];
    const sv1a = fieldLive && out("_IO_EM_DO_00"), sv1b = fieldLive && out("_IO_EM_DO_01");
    const sv2a = fieldLive && out("_IO_EM_DO_02"), sv2b = fieldLive && out("_IO_EM_DO_03");
    s.v1 = fieldLive && out("_IO_EM_DO_06"); s.v2 = fieldLive && out("_IO_EM_DO_07"); s.v3 = fieldLive && out("_IO_EM_DO_08");
    const k3 = out("_IO_P3_DO_00"), k4 = out("_IO_P3_DO_01"), k5 = out("_IO_P3_DO_02");
    const ao = (k) => clamp((Number(G[k]) || 0) / 100, 0, 100); // 0..10000 -> 0..100 %
    s.stack = { red: out("_IO_P2_DO_00"), amber: out("_IO_P2_DO_01"), green: out("_IO_P2_DO_02"), horn: out("_IO_P2_DO_03") };

    // --- tank water
    const cap = cfg.tankGal;
    const flowFactor = f.slowFill ? 0.12 : 1;
    const qc = s.v1 ? cfg.coldGpm * flowFactor * dt / 60 : 0;
    const hotF = f.hotWaterCold ? 60 : cfg.hotF;
    const qh = s.v2 ? cfg.hotGpm * flowFactor * dt / 60 : 0;
    const qd = s.v3 ? Math.min(s.vol, cfg.drainGpmFull * Math.sqrt(s.vol / cap) * (f.drainBlocked ? 0.04 : 1) * dt / 60 + (s.vol < 0.3 ? s.vol : 0)) : 0;
    const vin = s.vol + qc + qh;
    if (vin > 0.001) s.tempF = (s.vol * s.tempF + qc * cfg.coldF + qh * hotF) / vin;
    s.vol = vin - qd;
    if (s.vol > cap) { s.spilledGal += s.vol - cap; s.vol = cap; }
    if (s.vol < 1e-4) s.vol = 0;
    const tau = s.vol > 1 ? 4 * 3600 : 120; // slow heat loss when full; an empty tank goes to ambient
    s.tempF += (cfg.ambientF - s.tempF) * Math.min(1, dt / tau);
    if (s.vol > 1) s.wet = 1;
    else s.wet = Math.max(0, s.wet - (s.blower / 100) * dt / 240 - dt / 3600);

    // --- lids (double-acting cylinders)
    const lid = (pos, valve, a, b, travel, stuck, canOpen) => {
      if (a && !b) valve = "open"; else if (b && !a) valve = "close";
      else if (!a && !b && cfg.lidValve === "blocked") valve = null;
      if (airOk && !stuck && valve) {
        if (valve === "open" && canOpen) pos = Math.min(1, pos + dt / travel);
        if (valve === "close") pos = Math.max(0, pos - dt / travel);
      }
      return [pos, valve];
    };
    [s.tankLid, s.tankLidValve] = lid(s.tankLid, s.tankLidValve, sv1a, sv1b, cfg.tankLidTravelS, f.tankLidStuck, true);

    // --- SR3 guard lock, power-to-unlock, unlock coil wired through the SSM standstill contact
    const standstill = s.cent < 0.5;
    s.unlockCoil = fieldLive && out("_IO_EM_DO_09") && standstill && !f.lockNoRelease;
    if (s.unlockCoil || s.centLid > 0.01) s.locked = false;
    else if (!f.lockNoEngage) s.locked = true;
    [s.centLid, s.centLidValve] = lid(s.centLid, s.centLidValve, sv2a, sv2b, cfg.centLidTravelS, f.centLidStuck, !s.locked);

    // --- drives
    const drive = (speed, run, ref, healthy, accelS, decelS, coastTau) => {
      if (sto || !healthy) return speed * Math.exp(-dt / coastTau);
      const target = run ? ref : 0;
      if (speed < target) return Math.min(target, speed + 100 * dt / accelS);
      return Math.max(target, speed - 100 * dt / decelS);
    };
    s.blower = drive(s.blower, k3, ao("_IO_X2_AO_00"), !f.vfd1Fault, cfg.blowerAccelS, cfg.blowerAccelS, 4);
    s.recirc = drive(s.recirc, k4, ao("_IO_X2_AO_01"), !f.vfd2Fault, cfg.pumpAccelS, cfg.pumpAccelS, 2);
    s.cent = drive(s.cent, k5, ao("_IO_X2_AO_02"), !f.vfd3Fault, cfg.centAccelS, cfg.centDecelS, cfg.centCoastTauS);
    if (s.cent < 0.05) s.cent = 0;

    // --- inputs to the PLC
    const levelPct = (s.vol / cap) * 100;
    const mA = (pct) => 4 + 16 * clamp(pct, -3, 106) / 100;
    if (f.lt1Stuck) { if (s.lt1Frozen == null) s.lt1Frozen = levelPct; } else s.lt1Frozen = null;
    const lt = f.lt1Fail ? 0 : Math.round(mA(s.lt1Frozen ?? levelPct) * 1000);
    const water = s.vol > 2 ? s.tempF : cfg.ambientF + (s.tempF - cfg.ambientF) * (s.vol / 2);
    const tt = f.tt1Fail ? 0 : Math.round(mA(((water - 32) / 180) * 100) * 1000);

    G._IO_EM_DI_00 = s.sr1Tripped;
    G._IO_EM_DI_01 = ackPb;
    G._IO_EM_DI_02 = !s.locked;
    G._IO_EM_DI_03 = !(f.imbalance && s.cent > 30);
    G._IO_EM_DI_04 = s.centLid > 0.99;
    G._IO_EM_DI_05 = s.tankLid < 0.01;
    G._IO_EM_DI_06 = s.tankLid > 0.99;
    G._IO_EM_DI_07 = !f.vfd1Fault;
    G._IO_EM_DI_08 = !f.vfd2Fault;
    G._IO_EM_DI_09 = !f.vfd3Fault;
    G._IO_EM_DI_10 = s.cent > 0.5;
    G._IO_EM_DI_11 = fieldLive;
    G._IO_EM_DI_12 = airOk;
    G._IO_EM_DI_14 = f.lsh1Stuck ? true : !f.lsh1Fail && levelPct < cfg.lsh1Pct; // fail-safe: opens on high level or wire break
    G._IO_X1_AI_00 = lt;
    G._IO_X1_AI_01 = tt;

    s.levelPct = levelPct;
  };

  /** Values the UI draws. */
  plant.view = () => ({ ...plant.s, faults: { ...plant.faults }, estopPressed: plant.estopPressed, ack: plant.now < plant.ackUntil });
  return plant;
}

/**
 * Scripted operator for unattended runs: puts the panel in Auto, runs a tank cycle, "moves the parts"
 * (waits `handlingS`), ACKs, runs the centrifuge, ACKs, repeats. Never ACKs an active alarm.
 */
export function createAutoOperator({ handlingS = 20 } = {}) {
  let waitUntil = null, phase = "start", cycles = 0;
  const op = {
    get cycles() { return cycles; }, get phase() { return phase; },
    step(session) {
      const { plc, plant } = session;
      const g = (t) => plc.get(t);
      const t = plant.now;
      if (g("VAR_Fault_Active") || g("DI_Safety_EStop_Tripped")) return; // a human has to look at alarms
      if (g("VAR_Mode") !== 2) { plc.set("VAR_HMI_Mode_Req", 2); return; }
      const ts = g("VAR_Tank_Step"), cs = g("VAR_Cent_Step");
      const wait = (s) => { if (waitUntil == null) { waitUntil = t + s * 1000; return true; } if (t < waitUntil) return true; waitUntil = null; return false; };
      switch (phase) {
        case "start":
          if (ts === 0 && cs === 0) { plc.set("VAR_HMI_Tank_Start", true); phase = "tank"; session.log("info", "Operator: start tank cycle"); }
          else if (ts === 999 || cs === 999 || ts === 100 || cs === 100) { if (!wait(3)) { plant.pressAck(); session.log("info", "Operator: ACK"); } }
          break;
        case "tank":
          if (ts === 100 && !wait(handlingS)) { plant.pressAck(); phase = "cent"; session.log("info", "Operator: parts moved to the centrifuge, ACK"); }
          if (ts === 999) phase = "start";
          break;
        case "cent":
          if (ts === 0 && cs === 0) { plc.set("VAR_HMI_Cent_Start", true); phase = "spin"; session.log("info", "Operator: start centrifuge"); }
          break;
        case "spin":
          if (cs === 100 && !wait(handlingS)) { plant.pressAck(); phase = "start"; cycles++; session.log("info", `Operator: centrifuge unloaded, ACK (cycle ${cycles} complete)`); }
          if (cs === 999) phase = "start";
          break;
      }
    },
  };
  return op;
}
