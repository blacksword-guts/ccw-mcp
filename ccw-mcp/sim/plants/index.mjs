// Plant models available to the simulator. A plant is picked by matching the solution name;
// for now there is one: the Sanitizer and Centrifuge panel.
import * as sanitizer from "./sanitizer_centrifuge.mjs";

export const PLANTS = [sanitizer];

export function pickPlant(bundle) {
  return PLANTS.find((p) => p.meta.matches.test(bundle.name)) ?? PLANTS[0];
}
