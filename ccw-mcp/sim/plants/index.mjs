// Plant models available to the simulator. A plant is picked by matching `meta.matches` against the
// solution name; projects that match none get the generic plant (I/O from the project, inputs forced by hand).
// To add a machine: write sim/plants/<id>.mjs (see docs/plant-models.md), import it here and add it to PLANTS.
import * as generic from "./generic.mjs";

export const PLANTS = [];

const META_DEFAULTS = { steps: {}, modes: null, commands: [], manual: [], alarms: [], setpoints: [], io: [], faults: [], trends: [] };

/** A plant module with every optional meta field filled in (`describe(bundle)` wins over static `meta`). */
export function resolvePlant(mod, bundle) {
  const meta = { ...META_DEFAULTS, ...mod.meta, ...(mod.describe ? mod.describe(bundle) : {}) };
  return { ...mod, meta, scenarios: mod.scenarios ?? [] };
}

export function pickPlant(bundle, plants = PLANTS) {
  return resolvePlant(plants.find((p) => p.meta.matches.test(bundle.name)) ?? generic, bundle);
}
