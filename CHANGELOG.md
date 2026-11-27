# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [SemVer](https://semver.org/).

## [Unreleased]
### Added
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
