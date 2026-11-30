// Default plant: no machine model. Used for every project that no registered plant model matches.
//
// The meta (I/O list, alarms, setpoints) is read from the project itself:
//   - every embedded/plug-in/expansion I/O global (`_IO_EM_DI_00`, `_IO_P2_DO_01`, `_IO_X1_AI_00` ...)
//   - alarms: globals named VAR_Alm_* (alarm) / VAR_Wrn_* (warning)
//   - setpoints: globals named CFG_* (TIME -> seconds in the UI)
// The plant itself does nothing: physical inputs keep whatever value they have, so drive them by forcing
// them in the I/O tab (or with ses.force() in a scenario). See docs/plant-models.md to write a real one.

export const meta = {
  id: "generic",
  title: "Generic (no plant model - force inputs in the I/O tab)",
  matches: /(?!)/, // never matched by name; index.mjs falls back to it
};

const IO_RE = /^_IO_(EM|P\d+|X\d+)_(DI|DO|AI|AO)_(\d+)$/i;

/** Meta for one project: I/O points, alarms and setpoints found by name. */
export function describe(bundle) {
  const globals = bundle.globals ?? [];
  const io = globals.filter((g) => IO_RE.test(g.name)).map((g) => {
    const [, slot, kind, n] = g.name.match(IO_RE);
    const where = /^EM$/i.test(slot) ? "" : `${slot.toUpperCase()}-`;
    return {
      tag: g.name,
      point: `${where}${kind.toUpperCase()}${Number(n)}`,
      label: g.alias || g.comment || "",
      dir: /^(DI|AI)$/i.test(kind) ? "in" : "out",
      analog: /^A/i.test(kind),
    };
  }).sort((a, b) => (a.dir === b.dir ? a.tag.localeCompare(b.tag) : a.dir === "in" ? -1 : 1));
  const alarms = globals.filter((g) => /^VAR_(Alm|Wrn)_/i.test(g.name) && /BOOL/i.test(g.type))
    .map((g) => ({ tag: g.name, text: g.comment || g.name.replace(/^VAR_(Alm|Wrn)_/i, "").replace(/_/g, " "), warning: /^VAR_Wrn_/i.test(g.name) }));
  const setpoints = globals.filter((g) => /^CFG_/i.test(g.name) && /^(TIME|REAL|LREAL|U?[SDL]?INT)$/i.test(g.type))
    .map((g) => ({ tag: g.name, label: g.comment || g.name.replace(/^CFG_/i, "").replace(/_/g, " "), unit: /^TIME$/i.test(g.type) ? "time" : "" }));
  return { ...meta, io, alarms, setpoints };
}

export function createPlant(options = {}) {
  const plant = {
    cfg: { ...options },
    faults: {},
    s: {},
    now: 0,
    reset() { plant.s = {}; plant.now = 0; },
    step(G, dtMs) { plant.now += dtMs; },
    view: () => ({}),
  };
  return plant;
}
