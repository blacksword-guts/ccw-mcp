# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [SemVer](https://semver.org/).

## [Unreleased]
### Added
- Optional `ccw-mcp/.env` (git-ignored, template `.env.example`) for local settings such as `CCW_SOLUTION` and
  `CCW_BRIDGE_*`; real environment variables take priority. Live-write settings are never read from it.
- Live write log: every `ccw_plc_write` attempt - written, failed, refused or not approved - is appended to
  `%LOCALAPPDATA%\ccw-mcp\plc-writes.jsonl` (a line before the write and one after; no log, no write) and
  recorded as a `plc-write` logbook entry when the vault exists. The result reports `holds: false` when the
  value read back differs (the program overwrote it). `ccw_change_report` lists the live writes in the change
  window and flags them.
- `ccw_diff`: compare two states of a project offline - the current project, any ccw-mcp backup (`latest`,
  `latest~N`, a name or prefix, or "the state before the first change since <date>") or a copy. LD rungs are
  aligned and shown before/after with the contacts, coils and blocks that were removed and added; ST changes as
  line hunks; plus POU locals, global variables, I/O aliases/comments, data types, defines, program scan order,
  controller settings files and whether the PanelView application changed. Markdown, full JSON or counts.
- `ccw_change_report`: drafts a Management of Change (MOC) record as printable Markdown - description from the
  diff, reason (your text plus related logbook entries), impact (every tag in the changed logic and where else it
  is read or written), automatic risk flags for the reviewer (physical outputs written, safety/interlock names,
  I/O, setpoints and timers, retain, types, removed items, scan order, HMI, controller settings), evidence
  ccw-mcp ran on the changed project (offline lint, simulator scenarios, optionally CCW's real build), field-test
  steps, documents to update, the rollback backup and blank review, approval and close-out tables. Marked DRAFT;
  output is git-ignored.
- `ccw_export_io_checkout`: electrical I/O checkout sheet for commissioning (CSV + printable Markdown). One row per
  wired I/O point: terminal (embedded `I-00`/`O-00`, plug-in/expansion module + channel, or the labels from a
  wiring-list CSV / `terminals` overrides), wire, IEC address, the PLC tag it is mapped to (I/O alias or the ST/LD
  copy line in the I/O program; analog inputs also show the scaled tag), description, the PanelView objects that
  show or write that tag, a test action with the expected result, and blank Result/Initials/Date columns.
  Spares and module status words are left out unless `includeSpares`. Output files are git-ignored.
### Changed
- Virtual staging works for any project: without a matching plant model it uses the new **generic plant**
  (`sim/plants/generic.mjs`), which reads the I/O points, `VAR_Alm_*`/`VAR_Wrn_*` alarms and `CFG_*` setpoints from
  the project and leaves inputs to forcing. Two common scenarios run for every project (`program-check`,
  `runs-clean`); machine scenarios, mutants, the process drawing, panel buttons and plant settings now come from
  the plant module (`scenarios`, `mutants`, `drawing`, `meta.buttons`, `config`, `assumptions`), and the UI
  hides what a plant doesn't provide. `sim:export` bundles every plant in `sim/plants/`.
- `SECURITY.md`: vulnerabilities are reported through GitHub private vulnerability reporting, not public issues.
### Removed
- The Sanitizer and Centrifuge plant model and its 20 machine-specific scenarios and mutants.
### Security
- **Breaking:** live PLC writes are off by default and `ccw_plc_write` is no longer registered unless the user
  enables it with `CCW_PLC_WRITE` in the MCP client's own config (never `.env`, which the agent can edit).
  `CCW_PLC_WRITE=1` = gated: only tags and value ranges in `CCW_PLC_WRITE_TAGS` / a `CCW_PLC_WRITE_POLICY` JSON
  file, only on the pinned controller (`CCW_PLC_WRITE_IP`, default the project's IP; optional
  `CCW_PLC_WRITE_SERIAL`), and an approval dialog for the user where the client supports MCP elicitation.
  `CCW_PLC_WRITE=unrestricted` skips the allowlist for users who accept the risk; it is still logged. Any
  configuration error turns writes off. The `confirm` argument (set by the agent itself, so no real check) is
  replaced by a required `reason`.
- `.claude/settings.json` keeps `ccw_plc_write` on "ask" in Claude Code; the README tells users never to
  auto-approve it.
- `ccw_generate_documentation` no longer publishes by default: it builds the site locally unless called with
  `deploy:true`. A deployed site always requires HTTP Basic auth - a password is generated on the first deploy,
  set as Railway variables `DOCS_USER`/`DOCS_PASSWORD`, remembered in `<vault>/.ccw-mcp/docs.json` and returned as
  `login` (`authUser`, `rotatePassword` to change it). The generated `server.js` fails closed: without
  `DOCS_PASSWORD` it listens on 127.0.0.1 only, so a deploy that lost its password is unreachable rather than
  public. Pages also send `x-robots-tag: noindex` and `cache-control: private` when protected. Sites deployed
  with an earlier version are still public until you redeploy (or delete the Railway service).
### Added
- [Writing a plant model](docs/plant-models.md) and a tested template plant (`sim/plants/_example_tank.mjs`,
  `test/plants.test.mjs`).
- Compile & verify loop. `ccw_build` compiles the Micro800 project with CCW's real compiler without anyone
  pressing Build: the bridge (`build`) starts CCW minimized on a throwaway controller-only copy (or attaches to a
  CCW that has the solution open), calls `BuildProject` through CCW.Shell's Visual Studio automation object and
  reads the Output window / Error List with UI Automation, then quits without saving (~25 s). Errors come back
  as data (`pou`, `line`, `stfLine`, `code`, `msg`, `source`). The PanelView project is not built.
- `ccw_lint`: offline pre-flight linter (< 1 s, CCW may stay open) that reports every error CCW's build would,
  not just the first per POU: CCW's exact ST typing (no implicit INT/DINT/REAL conversion, integer literals in
  REAL expressions, literal ranges), library calls checked against CCW's own signatures from the project
  database (LIMIT/MIN/MAX/SEL are DINT-only, ABS/TRUNC REAL-only), names (128-char limit, IEC keywords and
  library block names such as BLINK are reserved, duplicates), unknown types, initial values, data types,
  structure members read but never written, and with `includeHmi` PanelView objects outside the terminal's
  screen, duplicate object names (4002), duplicate state values (4053), unknown tags and HMI tags pointing at
  missing PLC variables. Rules calibrated against real CCW 22 builds; zero false errors on FC_Washer.
- Pre-flight gate: `ccw_write_pou`, `ccw_create_variable(s)` and `ccw_create_data_type` lint first and refuse
  to write (before any bridge call or backup) when CCW would reject the result; `force:true` writes anyway,
  `preflight:false` skips the check. Warnings are returned as `preflight`.
- Simulator: integer bit access (`Mask.3`) and, for the linter, user structure members.

### Changed
- Bridge calls are ~10-30x faster: ~1 s for controller reads and edits (was ~20 s), ~2 s for `ccw_hmi_write`
  (was ~35 s), `ccw_hmi_info` instant while the HMI is unchanged (was ~35 s). `CcwBridge.exe serve` runs as a
  long-lived process per kind (controller, HMI, HMI scratch for dry runs), booted in the background when the MCP
  server or the screen editor starts; the PanelView tree is cached in `%LOCALAPPDATA%\ccw-mcp\hmi-dump\` and only
  the screens/tags/alarms a write touched are re-read. `ccw_ccw_status` shows the bridge processes. The old
  behaviour stays available with `CCW_BRIDGE_ONESHOT=1`; also `CCW_BRIDGE_PREWARM=0`, `CCW_BRIDGE_IDLE_MIN`,
  `CCW_BRIDGE_TRACE=1`.

### Fixed
- `ccw_plc_write` no longer turns bad input into 0 on the live controller. Values were converted with
  `Number(v)`, so `"abc"` or `""` wrote 0, `12.7` into an INT wrote 12, any BOOL string other than
  true/1/on wrote FALSE, and out-of-range USINT/STRING lengths wrapped. `src/cip.mjs` now parses each type
  strictly (`encodeValue`): integers must be whole and in range (decimal or `16#`/`8#`/`2#`), REAL/LREAL
  must be finite numbers, BOOL accepts only true/false, 1/0, on/off, TIME only ms or `T#1h2m3s4ms`, STRING
  only Latin-1 up to 255 chars. Anything else throws before a Write Tag request is sent; the result's
  `written` is the parsed value.
- PanelView editor / `hmi-apply`: saving a screen that already had objects wiped it. Every object failed with
  `NullReferenceException` and the empty screen was still saved. Replacing a screen now clears its objects in
  place instead of deleting and recreating it, and the editor saves nothing when CCW reports any error
  (`abortOnErrors`). It then keeps your unsaved edits and says "Not saved" instead of "Saved to CCW".
- `hmi-apply` / `ccw_hmi_write`: multistate indicators and buttons with more than CCW's default 5 states got their
  states shifted (the 5th value landed on the error state, the error props on a value state with a duplicate 0),
  which CCW validation rejects (4053). The error state now always gets the last `states` entry.
- `ccw_hmi_write` warnings now flag object names used on more than one screen in the write (CCW validation 4002:
  names must be unique across the application) and duplicate multistate values (4053).

### Removed
- `npm run hmi:edit` (the PanelView screen editor launcher). Use `ccw_hmi_write` to build screens. The editor's
  shared modules (`hmi-editor/cache.mjs`, `model.mjs`, `render.mjs`) stay: the simulator, `sim:export` and
  `ccw_lint {includeHmi}` use them.

### Added
- Virtual staging: 9 more commissioning scenarios (20 in total): low air during wash, VFD1 blower / VFD2 recirc /
  VFD3 centrifuge drive faults, SR3 lock won't engage, SR3 lock won't release, centrifuge lid stuck, slow fill and
  LT1 wire break. `test/scenarios.test.mjs` (`npm run test:scenarios -- <sln>`) runs them against the program and
  against a mutant with the protection removed, which each scenario must catch.
- Virtual staging: a **PanelView** panel that runs the project's real HMI screens against the virtual PLC
  (`sim/hmi.mjs`): momentary (with a minimum hold time), maintained and multistate buttons, numeric/string entry
  with min/max, Goto/Next/Prev screen, visibility tags, multistate indicators (unmatched value -> error state),
  numeric displays, bar graphs, gauges, embedded text variables, alarm banner and alarm list. "Read from CCW"
  refreshes the screens (cache shared with the screen editor, stale warning when the `.cha` changed). Panel check
  (also in `npm run sim:run`, `--panel` for only that): missing tags, addresses that aren't PLC globals, type
  mismatches, buttons writing unused tags, duplicate state values, Goto to missing screens. `sim:export`
  snapshots include the screens and the built-in images they use.
- The screen editor and the simulator share one renderer (`hmi-editor/render.mjs`) and HMI cache
  (`hmi-editor/cache.mjs`); the HMI model now also keeps the PanelView alarm definitions.
- `ccw_hmi_write`: PanelView alarms (`alarms`, `replaceAlarms`), `deleteScreens` / `deleteTags`, and `stateCount` for
  multistate indicators/buttons. Bridge `hmi-schema` reports real enum values and alarm / memory-tag properties.
- PanelView screen editor (`ccw-mcp/hmi-editor/`, `npm run hmi:edit`): browser canvas at the panel's exact
  size with drag, resize, grid snap, align/distribute, copy/paste, undo/redo; property panel generated from CCW's
  own object schema (enums, colors, tag pickers, states); HMI tag management incl. bulk creation from PLC
  variables; Check (dry run) and Save to CCW with backup and read-back; drafts survive a refresh; previews of
  CCW's built-in symbols. Bridge `hmi-apply` now upserts tags and supports `deleteTags` / `deleteScreens`.
- `ccw_hmi_write`: creates PanelView 800 tags (external tags linked to PLC variables, memory tags) and screens
  with objects (push buttons, numeric/string displays, bar graphs, gauges, multistate indicators, built-in
  images, text, shapes ...) through the Automation Interface. Edits and saves a throwaway HMI copy, then copies
  the new `.cha` into the project; backup first, `dryRun`, reports values CCW adjusted. Bridge commands
  `hmi-apply` and `hmi-schema` (property lists of every panel device type).
- `ccw_hmi_info` reports CCW object types (from properties only that type has), states, and tags bound on
  child objects (gauge needles, trend pens).
- `ccw_hmi_info` now returns `screens`: each PanelView screen (user screens by number, plus the Diagnostics
  and Alarm Banner system screens) with its objects - inferred type, position/size, text, function key and tag
  bindings (tag properties and tags embedded in text) - and `screenTagsNotInHmi` for bindings to undefined HMI
  tags. Parsing moved to `src/hmi.mjs` with unit tests.
- Virtual staging simulator (`ccw-mcp/sim/`, `npm run sim`, `npm run sim:run`): reads a CCW project, compiles
  its ST and ladder POUs (IEC ST parser, library FBs TON/TOF/TP/RTO/R_TRIG/F_TRIG/SR/RS/CTU/CTD, user FBs) into a
  virtual Micro850, and runs it against a plant model wired by physical I/O. Browser UI with a live process
  graphic, operator panel, fault injection, I/O forcing, trends, variables, setpoint editing and an offline
  program check (unknown names, type mismatches). Headless commissioning scenarios with safety invariants.
  First plant model: Sanitizer and Centrifuge panel. `npm run sim:export` writes a single self-contained HTML
  snapshot to share (no server or CCW needed to view).
- `ccw_export_vault`: exports the controller project as an Obsidian vault of linked Markdown (POUs with
  linked rungs, tags, I/O, locals, HMI tags, maps of content, findings). Regeneration keeps user notes,
  never overwrites hand-written pages, and reports stale pages instead of deleting them.
- Knowledge base: `ccw_kb_ingest` (PDF text per page via pdf.js, Markdown, text, CSV, HTML; originals kept),
  `ccw_kb_search` (local BM25 with `[[Page#Section]]` citations), `ccw_kb_list`. Documents that mention project
  tags/POUs link to them.
- Logbook: `ccw_log_add`, `ccw_log_list`, `ccw_log_update`; generated `Log.md` index and a Logbook section on
  every related page. Every project edit made through the server is logged automatically (`log: false` to skip).
- `ccw_export_vault` caches the last HMI read so plain exports keep HMI pages.
- Documentation website: `ccw_generate_documentation` builds a static, dependency-free docs site from the vault
  (overview with project summary and findings, section listings, a page per program/FB/tag/I/O point/data
  type/HMI tag with readable ladder and linked ST, sidebar, search) and deploys it to Railway via the Railway
  CLI, returning the URL. `ccw_list_summaries` / `ccw_set_summaries` manage the 1-2 sentence AI summaries,
  stored in the vault (kept on regenerate, flagged stale when the item changes).
- Vault: user data types get pages (`DataTypes/`, `Data Types.md`).
- `ccw_create_variables` (bridge `create-variables`): create many variables with one open/save of the solution
  (~20 s total instead of ~20 s per variable); per-item errors are reported, the rest are still created.

### Fixed
- HMI objects near the screen edge were moved by CCW (it clamps using the default 100x100 size while Left/Top is set):
  the bridge now sets size before position.
- Bridge: result is written before the solution closes, so an intermittent native crash in CCW's PanelView designer
  on shutdown no longer loses the result.
- PanelView editor: enum properties mapped by their real values (e.g. `BORDER_LINE = 4`).
- `ccw_create_variable`: `modifier` (e.g. `Retain`) was silently ignored by the Automation Interface; the bridge
  now sets it on the created variable.
- FB-instance parameters/locals of user function blocks (e.g. an `R_TRIG` inside an FB) were shown with a wrong
  data type (`DINT`) because POU ids overlap data-type ids in the project database.

### Changed
- Minimum Node.js is now 22 (Node 20 is end-of-life); CI tests Node 22 and 24 using `actions/checkout@v7` and `actions/setup-node@v7`.

## [0.1.0] - 2026-11-01
### Added
- MCP server `ccw-mcp` with 32 tools in four groups: offline project reading, project editing through the
  CCW Automation Interface, PanelView HMI inspection, and live EtherNet/IP tag access.
- `.stf` ladder parser with neutral-text rendering and cross-referencing.
- Reader for the ISaGRAF project database (`PrjLibrary.accdb`): POUs, variables, I/O map, data types, block signatures.
- `CcwBridge.exe` (.NET 4.8, x86) with `export-pou` / `import-pou`, working around CCW's empty-POU import bug.
- EtherNet/IP + CIP client: discovery, identity, list/read/write tags (writes require `confirm: true`).
- Automatic backup before every project edit; refusal while CCW has the solution open.
- Skills for Claude: tool usage, ladder format, CCW internals, Micro800 CIP.

### Fixed
- The bridge no longer opens the real solution: CCW's API rewrote the PanelView `.cha` at the absolute path in
  `Library.pvc`. Controller edits now use a staged controller-only solution; HMI reads use a throwaway copy.
