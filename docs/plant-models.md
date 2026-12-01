# Writing a plant model

The virtual staging simulator (`ccw-mcp/sim/`) runs your CCW program on a virtual Micro850. A **plant model**
is the other half: a small JavaScript module that plays the machine. Every scan it reads the PLC's physical
outputs (`_IO_EM_DO_00`, `_IO_X2_AO_01` ...), moves valves, motors and levels, and writes the physical inputs
(`_IO_EM_DI_03`, `_IO_X1_AI_00` ...) the way the real sensors would.

Without one, the simulator uses the **generic plant**: it lists your project's I/O points, `VAR_Alm_*` /
`VAR_Wrn_*` alarms and `CFG_*` setpoints, runs the program, and leaves every input alone. You drive inputs by
forcing them in the I/O tab. That is enough to check that the program compiles and runs; a plant model is what
lets you run whole cycles, inject faults and write commissioning tests.

A complete, tested example is in [`ccw-mcp/sim/plants/_example_tank.mjs`](../ccw-mcp/sim/plants/_example_tank.mjs)
(one tank, fill valve, drain pump, level transmitter, high-level switch). `test/plants.test.mjs` runs it against
a small ST program, so it stays working. Start by copying it.

## 1. Create and register the module

```powershell
cd ccw-mcp
Copy-Item sim\plants\_example_tank.mjs sim\plants\my_machine.mjs
```

Then register it in `sim/plants/index.mjs`:

```js
import * as generic from "./generic.mjs";
import * as myMachine from "./my_machine.mjs";

export const PLANTS = [myMachine];
```

A plant is chosen by matching `meta.matches` (a RegExp) against the solution name, e.g.
`matches: /^Line3_Palletizer$/i`. The first match wins; no match means the generic plant.
Files whose name starts with `_` are templates: they are not bundled by `npm run sim:export`.

Plant modules must run in Node **and** in the browser: no `fs`, no Node built-ins, and only
`import { ... } from "../scenarios.mjs"` (or other files under `sim/` / `src/` that are browser-safe).
Use `export const` / `export function` only - `sim:export` rewrites modules with a small wrapper that
supports `import { a, b } from`, `import * as x from`, `export const|let|function|class` and nothing else.

## 2. The module's exports

| Export | Required | What it is |
|---|---|---|
| `meta` | yes | what the UI and the session show (below) |
| `createPlant(cfg)` | yes | returns the plant object (physics) |
| `defaults` | no | default `cfg` values, merged under the ones passed to `createPlant` |
| `config` | no | `[{ key, label, options? }]` - `cfg` fields editable in the Program check tab (`options: [[value, text]]` makes a select) |
| `assumptions` | no | one paragraph shown under them: what the model assumes about the machine |
| `drawing` | no | `{ svg, render(ses, root, { speed, realMs }) }` - the process view |
| `scenarios` | no | commissioning tests for this machine (section 5) |
| `mutants` | no | mutation tests for those scenarios (section 6) |
| `createAutoOperator()` | no | scripted operator for unattended runs (the UI's "Auto operator" toggle) |
| `describe(bundle)` | no | returns meta fields computed from the project (the generic plant uses this) - merged over `meta` |

### `meta`

Every field except `id`, `title` and `matches` is optional; missing ones are filled with empty lists by
`resolvePlant()` and the matching parts of the UI are hidden.

| Field | Shape | Used for |
|---|---|---|
| `id` | `"my_machine"` | scenario test output, `plant.meta.id` |
| `title` | text | header of the UI, `sim:run` output |
| `matches` | RegExp | which solutions use this plant |
| `io` | `[{ tag, point, label, dir: "in"\|"out", analog, format?(v) }]` | I/O tab (with force); `format` turns a raw analog value into text, e.g. µA -> mA |
| `alarms` | `[{ tag, text, warning }]` | event log, alarm tab, banner, fallback for the virtual PanelView alarm banner |
| `setpoints` | `[{ tag, label, unit }]` | Setpoints tab; `unit: "time"` = TIME variable edited in seconds |
| `steps` | `{ VAR_Step: { label, names: { 0: "Idle", 10: "Fill" }, et?, progress? } }` | sequence cards + step changes in the event log; `et` = TIME variable with the step's elapsed time; `progress[step] = { value, target }` or `{ time }` |
| `modes` | `{ tag, request, names }` or `null` | mode buttons (they write `request`, show `tag`) |
| `commands` | `[{ tag, label }]` | one-shot HMI buttons (`ses.press(tag)` sets the BOOL; your program clears it) |
| `manual` | `[{ tag, label }]` | maintained BOOL toggles (Manual controls) |
| `faults` | `[{ id, label, group }]` | Inject faults panel; sets `plant.faults[id]` |
| `trends` | `[{ tag, label, max, plant? }]` | Trend tab, sampled once a second, scaled 0..`max`; `plant: "levelPct"` plots `plant.s.levelPct` instead of the tag |
| `buttons` | `[{ id, label, title?, style?, press(plant), on?(plant) }]` | panel pushbuttons wired to physical inputs (ACK, E-stop); `press` may return the log text; `style: "ack"` or `"estop"` |

Every tag in `io`, `alarms`, `setpoints`, `steps`, `modes`, `commands` and `manual` is checked against the
project; missing ones are listed in the Program check tab and fail the common `program-check` scenario.

### The plant object

`createPlant(cfg)` returns an object with:

| Member | What it does |
|---|---|
| `cfg` | the merged settings (the UI edits it live) |
| `faults` | `{ [faultId]: boolean }`, one key per `meta.faults` entry |
| `s` | the machine state you choose (levels, positions, speeds ...); the UI's drawing and trends read it |
| `now` | simulated ms since reset - advance it in `step` |
| `reset()` | back to the power-up state; also called by Cold start / Power cycle |
| `step(G, dtMs)` | **the model**: read outputs from `G`, integrate `dtMs`, write inputs into `G` |
| `view()` | a plain snapshot of `s` (optional, for debugging) |

`G` is the PLC's global variable table, keyed by the names in your project (`G._IO_EM_DO_00`). The session
calls `plant.step(G, scanMs)` **before** each PLC scan, so the plant sees the outputs of the previous scan,
exactly like real I/O. Forced points are applied after `step`, so a force always wins.

Rules that keep models honest:

- **Wire by physical point**, not by the program's alias tags (`DI_Air_Pressure_OK`). Then the project's own
  input/output mapping is tested too, and a wrong `%IX` assignment shows up.
- **Raw values like the hardware delivers them.** A 4-20 mA input on a 2085-IF4 is `4000..20000` (µA);
  write `0` for a wire break, not `4000`. Fail-safe contacts (E-stop, high-level float, vibration) are
  `true` when healthy.
- **Write the physics, not the program.** The plant should not know the sequence; it only knows that an open
  valve fills the tank. If the plant needs a step number, the model is doing the PLC's job.
- **Every fault is one flag the physics reads** (`if (f.drainBlocked) flow *= 0.04`). Faults should be things
  that happen on site: stuck valves, broken wires, tripped drives, low air.
- **Put assumptions in `cfg` and `assumptions`** (valve types, travel times, whether a relay resets on ACK),
  so whoever commissions the real machine can check them against the drawings.

## 3. The drawing (optional)

`drawing.svg` is inserted into the process panel once; `drawing.render(ses, root, { speed, realMs })` is
called every animation frame. Query your elements inside `root` and update attributes and classes from
`ses.plant.s` (the machine) and `ses.plc.G` (what the PLC sees). `realMs` is the real time since the last
frame (0 when paused) - use it for animations such as rotating impellers.

`sim/ui/style.css` has a small set of process classes you can use in the SVG: `vessel`, `water`, `vesselTxt`,
`vesselSub`, `pipe` (+`flow`), `duct` (+`flow`), `valve` (+`open`), `sensor` (+`on`, `bad`), `sol` (+`on`),
`xmtr` (+`bad`), `machine` (+`run`, `bad`), `lid` (+`moving`), `lbl`, `tag`, `mono`, `hiline`, `spline`.

Without a `drawing` the process panel is hidden.

## 4. Try it

```powershell
npm run sim -- C:\path\to\My_Machine.ccwsln         # browser UI; header shows "plant model: <title>"
npm run sim:run -- C:\path\to\My_Machine.ccwsln     # headless: program check + scenarios
```

The Program check tab lists tags the model expects but the project lacks. Run at 20-60× to see a whole
cycle quickly; use `npm run sim:run` for long runs (browsers throttle hidden tabs).

## 5. Scenarios

A scenario is `{ id, title, async run(ses) }` returning `{ checks: [{ ok, text, finding? }] }`. Each runs on
a fresh session (`sim:run`, the Scenarios tab, `test/scenarios.test.mjs`); the two common scenarios
(`program-check`, `runs-clean`) run first for every plant. Helpers from `sim/scenarios.mjs`:

| Helper | Use |
|---|---|
| `S`, `MIN` | 1000 and 60000 ms |
| `until(ses, cond, maxMs, inv?)` | advance until `cond()` is true or time runs out; returns `cond()`; calls `inv.check()` every 50 ms |
| `chk(ok, text, { finding })` | one result line; `finding: true` = known design limit, shown as `!!`, not a failure |
| `activeAlarms(ses)` | texts of the `meta.alarms` that are on |
| `invariants(ses, rules)` | safety rules checked during the whole run: `{ key: (ses) => "message" \| falsy }`; `inv.results()` adds the checks |

Useful session calls: `ses.advance(ms)`, `ses.press(tag)`, `ses.plc.get(tag)`, `ses.plc.set(tag, v)`,
`ses.force(tag, v)` (`null` removes), `ses.plant.faults.x = true`, `ses.reset("cold" | "power")`, `ses.events`.

Good scenarios mirror the commissioning sheet: one normal cycle, then one per fault (inject it, check that the
right alarm comes up, the outputs go safe and the safety invariants held). Write invariants about the
**machine** (`plant.s`) and the **physical outputs** (`G._IO_...`), not program variables - "the pump never runs
with the lid open" is what matters, whichever rung enforces it.

## 6. Mutation tests

A fault scenario that passes proves little until you have seen it fail. `mutants` maps a scenario id to
`[POU, exact text, replacement]` - an edit that removes the protection the scenario checks:

```js
export const mutants = {
  "v1-stuck-open": ["Main", "VAR_Alm_HighLevel := VAR_Alm_HighLevel OR NOT _IO_EM_DI_00;", "VAR_Alm_HighLevel := FALSE;"],
};
```

`npm run test:scenarios -- C:\path\to\My_Machine.ccwsln` runs every scenario on the real program (must
pass), then each mutant on a patched copy (its scenario must fail). Mutants quote the program text, so update
them when the program changes. Without a solution (`npm test`, CI) only the lists are checked.

## 7. Auto operator (optional)

`createAutoOperator()` returns `{ step(ses), cycles }`; the session calls `step` before every scan while the
UI's "Auto operator" box is ticked. Script what an operator does - start, wait, ACK, unload - and stop when an
alarm needs a human. It is also handy inside a "full cycle" scenario: `ses.autoOperator = createAutoOperator()`.

## Checklist

- [ ] `meta.matches` matches your solution name, the module is in `PLANTS`
- [ ] every `_IO_` point the program uses is in `meta.io` and handled in `step`
- [ ] Program check tab: no missing tags; `npm run sim:run` passes `program-check` and `runs-clean`
- [ ] one normal-cycle scenario, one scenario per safety-relevant fault, invariants about the machine
- [ ] a mutant for each fault scenario; `npm run test:scenarios -- <sln>` passes
- [ ] `assumptions` says what was guessed; check it against the electrical drawings
- [ ] `npm test` passes (syntax check of `sim/plants/*.mjs` is in the `check` script - add your file there)
