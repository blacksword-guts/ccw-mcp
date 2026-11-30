\# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.


\## Project Identity

FC\_Washer is a PLC project that ties in with an HMI in software called CCW. The purpose of this project is to make an MCP server so that Claude an interact with CCW (Connected Components Workbench)

- PLC project: `FC_Washer.ccwsln` = `Controller/` (Micro850 2080-L50E-24QWB, firmware 22, LD logic) + `PVc Project/` (PanelView 800 2711R-T10T). See `FC_Washer_README.md` for the machine (3-bay seed dryer). **These PLC/HMI files are local only - git-ignored, not in the repo.**
- MCP server: `ccw-mcp/` (Node.js, stdio) + `ccw-mcp/bridge/CcwBridge.exe` (.NET x86 bridge to CCW's Automation Interface). Registered in `.mcp.json` as server `ccw` (portable: relative path, no env); default solution = the single `.ccwsln` next to `ccw-mcp/` (override with `CCW_SOLUTION`).
- Repo: git, private GitHub, MIT. Tracked: `ccw-mcp/` (minus node_modules and the built exe/config), `SKILLS/`, docs (`README.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, `LICENSE`), `.mcp.json`, `.github/`.
- Skills: `SKILLS/` (see Links).



## Architecture

`ccw-mcp/src/index.mjs` registers every MCP tool (zod schemas + `HELP` text) and dispatches to plain ES modules. Two very different paths:

- **Offline read path (fast, no CCW needed):** `solution.mjs` finds/parses the `.ccwsln` -> `.acfproj` -> `PrjLibrary.accdb` and POU source files; `projectdb.mjs` reads the accdb (ISaGRAF 5 store) via `mdb-reader`; `ladder.mjs` parses `.stf` (QLD ladder text or ST) into rungs and name references. All `ccw_list_*`, `ccw_read_*`, cross-reference and I/O tools live here.
- **Bridge write path (Windows + CCW only):** `bridge.mjs` `runBridge()` checks the real CCW lock, stages a controller-only copy of the solution (gotcha 0/2) and sends the command to a long-lived `CcwBridge.exe serve` process (C# 5, x86, CCW Automation Interface): one for controller commands (opens + closes the staged solution per call, ~1 s warm), one for HMI (keeps its throwaway HMI copy open while the real HMI files are unchanged) and an on-demand HMI scratch process for dry runs / schema probes (they leave unsaved edits in memory, so that process exits to drop them and reopens in the background). Protocol: one JSON request per stdin line, one `@@CCWBRIDGE@@{id,...}` line back (one-shot: `CcwBridge.exe <cmd> <sln>`, JSON args on stdin). `hmiDump()` caches the PanelView tree in `%LOCALAPPDATA%\ccw-mcp\hmi-dump\` keyed by a fingerprint of the real HMI files; `runHmiWrite` patches it with `hmi-dump {parts}` (only the screens/tags/alarms the write touched). `prewarmBridge()` boots everything in the background at server start (MCP server, editor). Every project write in `index.mjs` is wrapped in `writeOp` = backup -> bridge call -> auto `change` log entry.
- **Live PLC:** `cip.mjs` is a self-contained EtherNet/IP/CIP client (symbolic Read/Write Tag, unconnected); no CCW involved.
- **Vault / KB / logbook:** `vault.mjs` builds the Obsidian vault from the offline model (`buildVault` -> `writePage`, generated-block markers); `kb.mjs` ingests documents into `Sources/` and does BM25 search over the vault; `logbook.mjs` writes `Log/` entries. All three operate on the `<Solution>_Vault/` folder.
- **HMI:** `hmi.mjs` turns the bridge `hmi-dump` property tree into platform, comms, tags and screens/objects (used by `ccw_hmi_info` and the vault export), and translates `ccw_hmi_write` input into bridge `hmi-apply` args (`toApplySpec`, `checkWriteSpec`). Writes go through `runHmiWrite` (bridge.mjs): `hmi-apply` edits + saves the throwaway HMI copy (gotcha 0), then the changed files (the `.cha`) are copied back into the real HMI folder, never `Library.pvc`. `hmi-schema {probeDevices}` (bridge only) lists every manager/object type with its writable properties.
- **Virtual staging (`sim/`):** `project.mjs` loads the solution into a plain bundle (globals + POU sources + locals/FB params); `st.mjs` parses/compiles ST to closures and reports likely build errors; `runtime.mjs` is the virtual PLC (library FBs, user FBs, ladder power-flow via `src/ladder.mjs`, 10 ms scans); `plants/*.mjs` model the machine by physical I/O point (`plants/index.mjs` picks one by solution name); `session.mjs` couples PLC + plant (events, trends, forces, auto operator); `scenarios.mjs` are commissioning tests; `hmi.mjs` = virtual PanelView (real screens from the HMI cache: tag database -> PLC, buttons, entry, navigation, alarms) + `checkPanel`; `server.mjs` + `ui/` = browser UI (PanelView drawn with `hmi-editor/render.mjs`); `run.mjs` = headless runner; `export.mjs` bundles the UI + project into one HTML file (tiny module wrapper, no bundler dependency). Everything except `project.mjs`/`server.mjs`/`run.mjs` also runs in the browser.
- **PanelView editor (`hmi-editor/`):** `server.mjs` (zero-dep, 127.0.0.1, POSTs same-origin JSON only, one bridge call at a time) loads via `hmi-dump`, caches the model per solution and the object schema (`hmi-schema {probeDevices}`) per CCW install in `%LOCALAPPDATA%\ccw-mcp\hmi-editor\`, serves CCW's built-in symbols from `CCW\PVcRuntime\Images`, and saves via backup -> `runHmiWrite("hmi-apply")` -> reload. `render.mjs` (shared with the simulator) = object -> HTML, live values optional; `cache.mjs` = model cache + `hmi-dump` load + built-in images, shared with `sim/`. `model.mjs` (Node + browser) = dump -> model (incl. PanelView alarms) (`resolveType` splits property-identical types by child count / default text / default name), schema reduction, model -> `hmi-apply` spec (writable props only, changed screens replaced whole, renamed screens delete the old name, tags upserted). `ui/` = canvas + palette + property/state panels + tags tab; drafts in localStorage.
- **Docs website:** the vault is the source of truth. `summaries.mjs` keeps AI summaries in each page's notes area (`> [!summary]` + `%% ccw-summary-of: <hash> %%`, hash of the generated block -> `stale` detection); `docsite.mjs` renders vault -> static site in `<Solution>_Docs/` (own tiny Markdown renderer, ladder strip, linked ST, `nav.js`/`search.js`, zero-dep `server.js`); `deploy.mjs` shells out to the Railway CLI. Intent: `docs/intent/generate-documentation.md`.

Unit tests (`test/*.test.mjs`) are plain Node scripts (no framework) and need no CCW or project; `cip.test.mjs` runs against an in-process mock PLC. `test/smoke.mjs` is the only end-to-end test and needs a real solution (+ CCW for `--bridge`). CI (`.github/workflows/ci.yml`) runs `npm test` on Ubuntu + Windows, Node 22/24.



\## Key Commands

You make the commands. You are in charge of properly naming commands. Whenever you make a command, make a new entry under this header "## Key Commands" explain what the command is, how to use it, etc. Also provide a general help command.

**General help:** call MCP tool `ccw_help` - lists every tool, grouped by tier, plus what is impossible headlessly.

Setup / maintenance (run in `ccw-mcp/`):
| Command | What it does |
|---|---|
| `npm install` | install deps (`@modelcontextprotocol/sdk`, `mdb-reader`, `pdfjs-dist` (pinned), `zod`) |
| `npm run build:bridge` | compile `bridge/CcwBridge.exe` with the Windows csc.exe against installed CCW; copies `CCW.Shell.exe.config` next to it. Rerun after editing `CcwBridge.cs` or upgrading CCW |
| `npm start` | run the MCP server on stdio (normally Claude Code starts it from `.mcp.json`) |
| `npm test` | `npm run check` (node --check on every `src/*.mjs` and `sim/*.mjs`) + unit tests `ladder`, `vault`, `kb`, `docsite`, `cip` (mock PLC), `sim` (ST/LD interpreter) - no CCW project needed; what CI runs. New `src/` or `sim/` module -> add it to the `check` script |
| `npm run sim -- <sln>` | virtual staging UI at http://localhost:5180 (opens the browser): runs the project on a virtual Micro850 against the plant model; speed 1-200x, the project's real PanelView screens live ("Read from CCW" once, ~15-30 s, instant while the HMI files are unchanged; solution closed in CCW; cache shared with the editor), quick controls, fault injection, I/O forcing, trends, scenarios, program check + panel check. `node sim/server.mjs <sln> --port N` without `--open` |
| `npm run sim:run -- <sln> [--scenario id,id] [--verbose] [--list] [--panel]` | PanelView check (cached screens vs PLC program; `--panel` = only that) + headless commissioning scenarios (20: full cycle, E-stop, vibration, stuck tank/centrifuge lid, field loss, low air, VFD1/2/3 faults, SR3 lock won't engage/release, slow fill, blocked drain, cold hot-water, LT1 frozen/wire break, LSH1 wire break, manual interlocks); `!!` = design finding, exit 1 on failure |
| `npm run sim:export -- <sln> [out.html]` | one self-contained HTML snapshot of the staging UI (project as JSON + interpreter + plant + UI + cached PanelView screens and their built-in images inlined, no local paths) to share or publish as a private Artifact; opens offline, never touches the project or a PLC. Default `<Name>_Staging.html` (git-ignored) |
| `npm run hmi:edit -- <sln>` | PanelView screen editor at http://localhost:5181 (opens the browser): load screens/tags from CCW, drag/resize/snap on the exact screen size, edit every property (schema from CCW), states, tag bindings, bulk-create HMI tags from PLC variables, Check (dry run) and Save to CCW (backup -> hmi-apply -> reload). `node hmi-editor/server.mjs <sln> --port N` without `--open`. Solution must be closed in CCW for load/save |
| `npm run test:scenarios -- <sln>` | scenario tests against a real Sanitizer/Centrifuge solution: each fault scenario must pass on the program AND fail on a mutant with its protection removed (proves the scenario catches the bug). Without a solution (`npm test`, CI) only the scenario list is checked. New fault scenario -> add its mutant to `MUTANTS` in `test/scenarios.test.mjs` |
| `node test/<name>.test.mjs` | run one unit test file (e.g. `node test/kb.test.mjs`) |
| `npm run test:smoke` | end-to-end test of all read-only tools against `FC_Washer.ccwsln` (or `CCW_SOLUTION`) |
| `node test/smoke.mjs --bridge <copy>.ccwsln` | also exercises the write tools - **only on a copy** in a folder named like the solution |
| `bridge\CcwBridge.exe <cmd> <sln>` | raw bridge; JSON args on stdin, `@@CCWBRIDGE@@{...}` on stdout (cmds in SKILLS/ccw-project-internals). `CcwBridge.exe serve` = long-lived mode, one JSON request per line (what `bridge.mjs` uses) |
| env `CCW_BRIDGE_*` | `CCW_BRIDGE_PREWARM=0` don't boot the bridge at server start; `CCW_BRIDGE_IDLE_MIN=60` stop an unused bridge process after N minutes; `CCW_BRIDGE_ONESHOT=1` old one-process-per-call mode (~20-45 s per call); `CCW_BRIDGE_TRACE=1` timing lines (`@@T ms label`) on the bridge's stderr |

MCP tools (all take optional `solution`, default env `CCW_SOLUTION`):
| Tool | Use |
|---|---|
| `ccw_help` | tool list + limits |
| `ccw_solution_info` | projects, controller, IP/connection path, HMI file |
| `ccw_list_pous` | programs/FBs, language, order |
| `ccw_read_pou {pou, format}` | `rungs` (neutral text, default) / `json` / `raw` .stf / `compiled` ST |
| `ccw_list_variables {scope,pou,kind,filter,limit}` | variables (kind: variable, io, fb_instance) |
| `ccw_get_variable {name}` | definition + all usages (accepts I/O aliases) |
| `ccw_cross_reference {name}` | every rung that reads/writes a name |
| `ccw_io_map {usedOnly}` | %IX/%QX/%IW/%QW points with alias + comment |
| `ccw_list_data_types {includeLibrary}` | user arrays/structs |
| `ccw_block_info {name}` | FB/function signature (TON, SCALER, user FBs); no name = list library blocks |
| `ccw_logical_values {filter}` | last uploaded values (stale snapshot) |
| `ccw_datalog_config` | datalog sets |
| `ccw_get_config {section}` / `ccw_set_config {section, values}` | controller settings via Automation Interface |
| `ccw_create_variable` / `ccw_delete_variable` | global (no pou) or POU-local variables |
| `ccw_create_variables {variables:[{name,type,modifier,...}], pou}` | bulk create in one bridge call (one open/save, ~1 s warm for 50 vars); returns `created` + per-item `errors` |
| `ccw_create_data_type {kind: struct\|array}` / `ccw_create_define` | user types / defines |
| `ccw_export_pou {pou, file}` | POU -> native XML |
| `ccw_write_pou {name, kind, language, body, variables, replace}` | create/replace POU from ST or LD text |
| `ccw_import_pou {file, replace}` / `ccw_delete_pou {pou}` | native XML import / delete |
| `ccw_hmi_write {tags, memory, screens:[{name,number,replace,props,objects:[{type,name,left,top,width,height,props,states,stateCount}]}], alarms:[{trigger,message,kind,ack}], replaceAlarms, deleteScreens, deleteTags, dryRun}` | create HMI external/memory tags, PanelView alarms (fault = red, warning = amber; `ack:false` default because the PLC latches) and screens with objects. `stateCount` (incl. the trailing error state) sizes multistate indicators/buttons. `type` = CCW EnumPanelDeviceType (MomentaryPushButton, NumericDisplay, BarGraph, AnalogGauge, MultistateIndicator, Image, Text, GotoScreen ...); `props` = CCW property display names (`Write Tag`, `Read Tag`, `Font Size` ...), colors `#RRGGBB`; `states` = per-child props (button/indicator states, gauge needles). Tag `dataType` defaults to the PLC variable's type. Result: `done`, `errors`, `adjusted` (values CCW changed), `warnings` (off-screen, unknown tags), `systemImages`. Backup first; solution closed in CCW; Build in CCW after |
| `ccw_hmi_info {raw}` | PanelView tags -> PLC addresses, flags missing PLC variables; `screens` = user screens + Diagnostics/Alarm Banner with objects (inferred type, position, text, function key, tag bindings); `screenTagsNotInHmi` = bindings to undefined HMI tags |
| `ccw_backup` / `ccw_list_backups` | snapshot / list snapshots (`%LOCALAPPDATA%\ccw-mcp\backups`) |
| `ccw_kb_ingest {path, title, kind}` | file or folder (PDF/MD/TXT/CSV/HTML) -> `Sources/<title>.md` in the vault; PDF = one `## Page N` per page; original copied to `Sources/_raw/<sha8>-name`; re-ingest keeps notes |
| `ccw_kb_search {query, scope, limit}` | BM25 over vault sections (scope all/sources/log/project); returns `cite` like `[[Manual#Page 59]]` + snippet - answer from snippets and cite |
| `ccw_kb_list` | knowledge-base documents |
| `ccw_log_add {title, kind, summary, details, related, author, status}` | logbook entry in `Log/` (kinds: diagnosis, change, commissioning, maintenance, incident, note); diagnosis/incident start `open` |
| `ccw_log_list {related, kind, status, since}` / `ccw_log_update {page, status, followUp}` | query entries / close or append follow-up |
| `ccw_export_vault {dir, includeHmi}` | Obsidian vault of linked Markdown (default `<solution dir>/<Name>_Vault`, git-ignored). Generated block per page between `ccw-mcp:generated` markers; text below the end marker = user notes, kept on regenerate. Pages without markers are never overwritten; removed items are reported as `stale`, never deleted. `Index.md` lists findings |
| `ccw_list_summaries {status, kinds, limit, maxChars}` | vault pages needing an AI summary (`todo` = missing + stale; locals only if in `kinds`; project `Index` last, with POU summaries as context) |
| `ccw_set_summaries {summaries:[{page, summary}]}` | save summaries into vault pages (kept on regenerate, editable in Obsidian) |
| `ccw_generate_documentation {out, refreshVault, deploy, railwayProject, railwayService, railwayEnvironment}` | refresh vault -> build static docs site (default `<solution dir>/<Name>_Docs`, git-ignored) -> `railway up` -> public URL. `deploy:false` = local build only (open `index.html` or `node server.js`). Deploy target + URL remembered in `<vault>/.ccw-mcp/docs.json` |
| `ccw_ccw_status` / `ccw_open_in_ccw` | CCW running / solution locked / bridge processes (`bridge`); open GUI (build, download, online) |
| `ccw_plc_discover` / `ccw_plc_identity` | find EtherNet/IP devices / identity of one |
| `ccw_plc_list_tags` / `ccw_plc_read {tags, samples, intervalMs}` | live global variables |
| `ccw_plc_write {tag, value, confirm:true}` | live write - only after explicit user approval of that exact write |



\## Conventions

Same logic as "## Key Commands"

- Tool names: `ccw_<verb>_<noun>`; live-controller tools are `ccw_plc_*`. Bridge command names are kebab-case verbs (`export-pou`).
- Prefer offline tools (instant, safe while CCW is open); use bridge tools only to change the project.
- Every project write goes through `writeOp` in `src/index.mjs` -> automatic backup first (opt out with `backup:false` only for scratch copies).
- Never write to the live PLC without the user approving that exact tag/value in chat; `ccw_plc_write` requires `confirm:true`.
- New logic: prefer ST via `ccw_write_pou`; LD is supported (.stf text) but must be built/checked in CCW.
- Test write features on a copy under `%TEMP%\<anything>\FC_Washer\FC_Washer.ccwsln`, never on the real project.
- C# bridge must stay C# 5 (no `?.`, `$""`, `nameof`) - it is compiled by the .NET Framework csc.exe.
- PLC tag naming in this project: `PREFIX_Subsystem_Descriptor` with `DI_ DO_ AI_ AO_ VAR_ CFG_`.
- After adding a tool: update `HELP` in `src/index.mjs`, the table above, the root `README.md` tool tables, `SKILLS/ccw-mcp-usage`, `test/smoke.mjs`, and `CHANGELOG.md` (see `CONTRIBUTING.md`).
- Vault: export owns `POUs/ Tags/ IO/ Locals/ HMI/` + root overview pages (generated block between markers); `Sources/` belongs to the KB (generated block, notes kept); `Log/` entries are records - written once by `addEntry`, only changed via `updateEntry`, never regenerated. All writes go through `writePage` (vault.mjs) except log entries.
- Every `writeOp` edit is auto-logged as a `change` entry when `<Solution>_Vault/` exists (`log:false` to skip). Log a diagnosis with `ccw_log_add` only after the user agrees to record it.
- Answer knowledge questions with `ccw_kb_search` and cite the returned `cite` links; say when the KB has nothing relevant instead of guessing.
- Never commit PLC/HMI project files, `CcwBridge.exe` or `CcwBridge.exe.config` (copy of Rockwell's config) - `.gitignore` covers them; check `git status` before committing.
- Commits: short imperative subject; end with the Co-Authored-By trailer.



\## Hard Stops

There are none.



\## Gotchas

You figure them out, once you figure them out. Write down under this header, what they are and how to fix them/go around them.

0. **DANGER - the Automation Interface rewrites the PanelView `.cha` on every open/close**, at the absolute folder stored in `PVc Project/Library.pvc` - which for this copy (and any copied solution) is the ORIGINAL `C:\PLC Projects\FC_Washer`. This happened once during development (2026-11-01: original `PV800_App1.cha` rewritten 12:13 and 12:25; controller DB untouched). Fix (in place): `src/bridge.mjs` never opens the real solution - controller commands get a staged controller-only `.ccwsln` + junction to `Controller/`; `hmi-dump` gets a throwaway copy with `Library.pvc` repointed; `CcwBridge.SaveAnd` saves only the Micro800 project. Never call the bridge exe directly on a real solution that contains an HMI project.
1. **Automation Interface needs CCW's runtime config.** Error "Mixed mode assembly is built against version 'v1.0.3705'" -> the host exe needs `useLegacyV2RuntimeActivationPolicy`; `build.ps1` copies `CCW.Shell.exe.config` to `CcwBridge.exe.config`. Must be x86.
2. **Solution folder must be named like the solution.** This repo is `MCP_CCW\FC_Washer.ccwsln`; the AI looks for `...\FC_Washer\UserAccess.CCW.tmp` and fails with "Solution is currently open by another process". Fix (automatic): the staged solution lives at `%LOCALAPPDATA%\ccw-mcp\stage\<hash>-controller\FC_Washer\` (see gotcha 0).
3. **Don't edit while CCW has the solution open.** Because the bridge opens a staged copy, the AI's own lock check can't see CCW; `runBridge` checks the real `UserAccess.CCW.tmp` lock instead. Close the solution in CCW first (`ccw_ccw_status`).
4. **Stock `XmlImportProgram` creates an empty POU** (it deserializes with `Recursive=false`). Use bridge `import-pou` (`ccw_write_pou`/`ccw_import_pou`), which reimplements it with `Recursive=true`.
5. **POU body comes from a sidecar `<xmlname>.stf`**, not from `<PouBody>` - `import-pou` writes the sidecar automatically ("Missing File : ...stf" message means it was absent).
6. **No public export API.** `export-pou` calls non-public `_cam5Resource.GetXmlDataImporter().Serialize`. May break on a CCW upgrade - rerun `npm run build:bridge` and `npm run test` after upgrading CCW.
7. **Where bridge time goes (measured 2026-11-30, CCW 22):** process start 0.2 s, AI factory 1 s, **first `OpenCcwSolution` in a process 12-45 s** (CAM/ISaGRAF boot), later opens ~1-1.5 s, controller Close 0.1-0.3 s; PanelView: open ~2-5 s, **Close ~9 s**, **`GetGraphicTerminalProjectData` ~15 s every call** (also on an open project; a live `GetProperty` walk is just as slow, ~2.5 ms per property, ~2-3 s per screen), `hmi-apply` + Save ~1.5-2 s. Fix (in place): long-lived `serve` processes + prewarm (controller calls ~1 s, HMI writes ~2 s), the PanelView tree cached on disk and patched per part (`IGraphicTerminalTypeBase.LoadData()` returns exactly that object's subtree of the full dump), dry runs on a scratch process. Still slow: the first call right after the server starts (prewarm still running), the first full HMI read after the HMI changed outside ccw-mcp (~15-30 s), the first dry run (~5 s, scratch process starting) and a dry run right after a save (~10 s, scratch recopies). MCP clients with a 60 s request timeout (the SDK default) can still cut off a cold call: raise it (Claude Code: env `MCP_TOOL_TIMEOUT` in ms; SDK: `callTool(..., {timeout})`).
8. **FB parameters/locals are not in the `Symbols` table** - they are in `Functions and FB Parameters`. Program locals are in `Symbols` (RefScope 2).
9. **HMI `Library.pvc` holds an absolute path** (`C:\PLC Projects\FC_Washer\PVc Project`). In this copy it still points at the original `C:\PLC Projects\FC_Washer` solution, so `ccw_hmi_info` reads the original's `.cha`. `ccw_solution_info` reports `recordedDirMatches:false` when this happens. Fix by re-saving the HMI project from CCW at the new location.
10. **Controller is offline / link-local.** Project IP is `169.254.145.220` (DHCP on). Live tools time out unless the PC has a 169.254.x.x address on the same network. Only global variables are readable over CIP.
11. **No headless build/download/online/force.** CCW's API has none; use `ccw_open_in_ccw`. Imported LD gets its `.AcfMlge` layout regenerated by CCW - always Build in CCW after a write.
12. `LogicalValues.csv` is a snapshot from the last upload, not live data.
13. Project files mix casing (`Main.stf` vs `MAIN.txt`) - always look files up case-insensitively (`findPouFile`).
14. **The `ccw` MCP server can disconnect mid-session** (its tools vanish). Workaround: a Node script that imports `ccw-mcp/src/*.mjs` directly - `backupSolution(parseSolution(resolveSolution(sln)), reason)` then `runBridge("<cmd>", sln, args)` (keeps the staging + CCW lock check from gotcha 0/3); read back with `openDb(controllerProject(sol).dbPath)`. Never call `CcwBridge.exe` directly instead.
15. **pdf.js v6: `destroy()` is on the loading task, not the document** (`getDocument(...).destroy()`); calling `doc.destroy()` throws. `pdfjs-dist` is pinned to an exact version (6.4.299) - bump deliberately and rerun `npm test` (the KB test builds a real PDF).
16. **Scanned PDFs have no text layer.** `ccw_kb_ingest` then writes a warning callout on the source page; OCR the file first (no OCR built in).
17. **Zod strips unknown tool arguments.** A new per-call option (e.g. `log`) must be declared on every tool's schema or the handler never sees it.
18. **Vaults made before the HMI cache** (`<vault>/.ccw-mcp/hmi-tags.json`) report all HMI pages as `stale` on a plain export. Run `ccw_export_vault {includeHmi:true}` once; later exports reuse the cache.
19. **KB search is keyword-based (BM25), not semantic.** Rephrase with the words a manual would use (e.g. "privilege violation" rather than "access denied") if the first query misses.
20. **The Automation Interface cannot set a global's initial value or comment, and ignores the `CreateVariable` modifier.** The bridge now applies the modifier (`Retain`) on the returned object. For defaults, load them in logic on the first scan (`IF NOT CFG_Defaults_Loaded THEN ... END_IF` in the *first* program, retained `CFG_` tags); put descriptions in the vault (notes area of each Tag page). POU locals / FB parameters *do* keep initial values and comments (they go through the XML import).
21. **`ccw_write_pou {replace:true}` moves the POU to the end of the program order = scan order.** After replacing a program, re-import the ones that must run after it (e.g. an `IO_Outputs` program), then check `ccw_list_pous` `order`.
22. **Plug-in / expansion modules cannot be added headlessly** (the AI only exposes module counts). Write logic against named raw tags (`AI_..._Raw`) mapped in one I/O program with the `_IO_Px_...` lines commented out, and add the modules in CCW. The raw tags double as simulation inputs.
23. **Driving the server when its tools are gone (better than gotcha 14):** spawn it with the SDK client - `StdioClientTransport({command:"node", args:["ccw-mcp/src/index.mjs"], env:{CCW_SOLUTION}})` + `callTool(..., undefined, {timeout: 900000})` - so every tool keeps its backup / logging / staging behaviour. Use forward slashes in paths written through bash heredocs (backslashes get eaten).
24. **No headless build, so verify ST offline:** a small ST interpreter that resolves every name and type class catches most build errors and lets you run the commissioning tests scan by scan. A working one lives in the Claude_Project_Test vault (`Design/Simulation/`). Simulate at a realistic scan time (10 ms), or pulse-based timing looks wrong.
25. **Railway deploy needs the CLI and a one-time login by the user** (`npm i -g @railway/cli`, `railway login` opens a browser - Claude can't do it). The first deploy runs `railway up --new` from the docs folder (links it), then saves project/service/environment ids in `<vault>/.ccw-mcp/docs.json`; later deploys pass those ids, so the same URL is reused even if the folder moves. Never pass a path to `railway up` - `railway up .` in a linked folder fails with "prefix not found"; the command runs with cwd = docs folder. `--no-gitignore` is passed because the repo's `.gitignore` ignores `*_Docs/` and the CLI would otherwise upload nothing. The site is public (anyone with the link) and shows the controller IP, I/O map and logic.
26. **Summaries go stale on purpose:** any change to a page's generated block (logic, comments, usage) marks its summary `stale`; adding log entries does not. Summaries in the published site are still shown - re-check them with `ccw_list_summaries {status:"stale"}`.
27. **Windows Smart App Control blocks the unsigned `CcwBridge.exe`.** Every bridge tool then fails with `spawn UNKNOWN`; Code Integrity log (`Microsoft-Windows-CodeIntegrity/Operational`, events 3033/3077) shows "did not meet the Enterprise signing level". Only the user can turn SAC off (Windows Security -> App & browser control); don't try to work around it. Offline read tools keep working.
28. **The simulator is not CCW's compiler.** `sim/st.mjs` catches unknown names, type-class mismatches (REAL vs INT vs BOOL vs TIME) and parse errors, but CCW may still reject things it accepts (and integer literals assigned to REAL are only warnings). Always Build in CCW. Plant models live in `sim/plants/` and encode assumptions (valve types, SR1 reset on ACK, STO coast, power-to-unlock lock): edit them in the UI's Program check tab or the plant file when the real machine differs.
29. **The browser throttles animation frames when the tab/pane is hidden**, so the UI simulation crawls in the background. Use `npm run sim:run` for long unattended runs.
30. **The HMI property tree has no object-type field.** `GetGraphicTerminalProjectData()` returns plain `{props, children}` nodes, so `src/hmi.mjs` infers the CCW type from a property only that type has (`UNIQUE_PROP`, derived from `hmi-schema {probeDevices:true}`). Some types store identical properties and come back as groups (`MaintainedPushButton|MultistatePushButton`, the action buttons NextScreen/Login/Recipe*, Line/Polyline/FreeForm, Polygon/Rectangle/Ellipse). Screens are found by `Name` + `Screen Number`/`Focus Cursor Color`. Bound tags appear as `...Tag` properties (also on children: gauge needles, trend pens) or embedded in text as `/*S:0 TagName ...*/`.
31. **HMI writes work headlessly (CCW 22, verified 2026-11-25):** `IGraphicTerminalScreenManager.CreateScreen`, `IGraphicTerminalScreen.CreatePanelDevice(EnumPanelDeviceType)`, `CreateExternalTag`/`CreateMemoryTag` and `IGraphicTerminalTypeBase.SetProperty(displayName, value)` persist after `CcwGraphicTerminalProject.Save()` (not on the interface, called by reflection) - a fresh bridge session reads them back, and CCW opens and builds the result clean (screen with buttons, numeric display, bar graph, built-in image and external tags). 56 of 60 device types can be created on a user screen; `Ack`, `Clear`, `Close`, `OK` throw NullReferenceException there (they belong to the Alarm Banner / Diagnostics screens). Save only ever runs on the throwaway copy (gotcha 0). Still Build in CCW after a write.
32. **HMI property quirks:** tag `Data Type` is a plain Int32 VARIANT code (BOOL 11, INT 2, DINT 3, REAL 4, STRING 8, SINT 16, USINT 17, UINT 18, UDINT 19) - the bridge accepts `MvVT_*` names, `ccw_hmi_write` takes IEC names. Colors are Windows COLORREF `0x00BBGGRR` (`ccw_hmi_write` converts `#RRGGBB`). An AnalogGauge has no `Read Tag`: it is on its needle child -> `states:[{"Read Tag": ...}]`. A momentary button has 3 states (off, on, error). CCW clamps an object into the screen when Left/Top is set, using the size it has at that moment (default 100x100) - so `SetGtProps` sets Width/Height before Left/Top (otherwise Top 551 + height 44 became Top 500). `hmi-apply` still reads each property back and lists any change in `adjusted`.
33. **No headless custom-image import.** Images live inside the encrypted `.cha`; the API only exposes the name lists (`AppImageList`, `SystemImageList`, read-only). `Image Name` accepts the ~580 built-in symbols (`VesselLarge.bmp`, `TurbineLarge.bmp`, valves, pumps, arrows ...; listed as `systemImages` in every `ccw_hmi_write` result) or images already added to the app in CCW. Add custom PNGs in CCW once, then reference them by name.
34. **Node 24 `fs.readdirSync(dir, {recursive:true})` throws ENOTDIR on Windows for some folders (e.g. `PVc Project`).** Use a manual walk (`listFiles` in bridge.mjs).
35. **The editor saves a screen by replacing it whole** (`hmi-apply` screens with `replace:true`): clear the screen in place and recreate every object (see 39). Objects whose exact type can't be identified from the dump (renamed shapes, action buttons with custom text - marked `?` in the editor) are recreated as the best guess. `hmi-apply` upserts tags by `Tag Name` and supports `deleteTags` / `deleteScreens`. Enum properties are stored as numeric strings in the dump and sent as names by the editor - `ConvertGt` accepts both.
37. **PanelView enum numbers are not 0..n-1:** `BACKCOLOR = 2`, `BORDER_LINE = 4` (`EnumPatternStyle`, `EnumBorderStyle`); the dump stores numbers, so map by value, never by position. `hmi-schema` reports enums as `enum Name {A=0,B=4}`; `model.mjs parsePropType/enumName` use it. Send enum values by NAME. Monochrome built-in symbols take `Image Foreground/Background Color`, so they can be tinted to the screen palette.
38. **CCW's PanelView designer can crash natively when the solution closes** (`AccessViolationException` in `AxDTBridge.Shutdown`, intermittent, seen after a large `hmi-apply` dry run). The bridge now writes its result line first and closes the solution afterwards in a `HandleProcessCorruptedStateExceptions` method, so the work (and any Save) is already done and reported.
39. **Never delete + recreate a populated PanelView screen.** After `DeleteScreen` on a screen that had objects, the next `CreateScreen` takes over the freed Screen Number, and every `CreatePanelDevice` on it throws NullReferenceException (setting the number later doesn't help). An empty screen or a new number works. The old `replace:true` did exactly that, so every editor save of a non-empty screen wrote it back empty (found 2026-11-27: the Sanitizer Overview was wiped twice). Fix (in place): `hmi-apply` replace clears the existing screen with `DeletePanelDevice` (looked up by reflection) and reuses it. The editor passes `abortOnErrors`, so any bridge error means nothing is saved. `deleteScreens` followed by a new screen still hits this, so don't use that pattern to rebuild a screen.
36. **Rendering in the editor is an approximation.** Fill-style patterns, fonts and some objects (trends, alarm lists, recipe tables) are drawn as simple placeholders; positions, sizes and colors are exact. CCW's built-in symbols are the real BMPs; custom app images only show a placeholder (their data is inside the encrypted `.cha`).
40. **PanelView object names must be unique across the whole application, not per screen.** The Automation Interface accepts duplicates and saves them; only CCW's Validate/Build rejects them (error 4002 "X is a duplicate object name on Screen Y"). Give every object a screen prefix (`OV_HdrTitle`, `TK_HdrTitle`, `Rectangle_TK_HdrBar`). `checkWriteSpec` now reports duplicates among the screens in one `ccw_hmi_write` as `warnings` (names on untouched screens are not checked). The editor's `uniqueName` already checks all screens.
41. **`CreateState` appends new states AFTER the error state**; CCW moves the error state back to the end only on save/reload. The bridge used to apply `states` in enumeration order, so any multistate object grown past CCW's default 5 states got state 5 written onto the error state and the "error" props onto a value state with Value 0 (CCW validation 4053 "does not have unique state values"; found 2026-11-30 on the step indicators). Fixed in `hmi-apply`: the error state is remembered before growing and always gets the last `states` entry. `checkWriteSpec` also flags duplicate state values. After a write, validate in CCW (copy the Validation Results rows with Ctrl+A / Ctrl+C to read them in full).
42. **Virtual PanelView approximations** (`sim/hmi.mjs`): momentary buttons stay on for at least 250 simulated ms (a click is shorter than a scan at high speed, and a real terminal holds the tag through its update rate); tags are read every scan, not at the 500 ms update rate; function keys, security, recipes and trends are not modelled; numeric "fixed decimal point" is shown as a plain decimal value. Bit alarms on BOOL triggers are exact, on integer triggers approximate. HMI models cached before 2026-11-30 have no alarm list - the banner then falls back to the plant model's PLC alarm tags (press Read from CCW to fix).
43. **A long-lived bridge must never keep unsaved edits in memory.** `hmi-apply {dryRun}` and `hmi-schema {probeDevices}` change the open PanelView project without saving; a later save in the same process would write them. The `serve` loop keeps a solution open only after `hmi-dump`, `warm` or an `hmi-apply` that saved, and otherwise closes it - or, with `discard:"exit"` (all HMI requests), kills itself, because PanelView `Close()` takes ~9 s and leaves `UserAccess.CCW.tmp` behind (bridge.mjs removes stale locks in its own stages). The bridge child processes are `unref`'d (a CLI script still exits) and quit on stdin EOF, so they die with the Node process; anything Node awaits on them needs a ref'd timer (`within()`), or Node exits mid-call with "unsettled top-level await".



\## Links

Feel free to entry this header with links that are helpful for this project. You are in charge of this.

- Server code: `ccw-mcp/README.md`, entry `ccw-mcp/src/index.mjs`, bridge `ccw-mcp/bridge/CcwBridge.cs`
- Skills: `SKILLS/ccw-mcp-usage/SKILL.md` (how to use the tools), `SKILLS/ccw-ladder-format/SKILL.md` (.stf ladder syntax), `SKILLS/ccw-project-internals/SKILL.md` (file formats, accdb tables, Automation Interface, quirks), `SKILLS/micro800-cip/SKILL.md` (live EtherNet/IP + safety)
- CCW install: `C:\Program Files (x86)\Rockwell Automation\CCW` (Automation Interface DLLs in `AutomationInterface\` and `PackagesToLoad\`)
- Original solution this copy came from: `C:\PLC Projects\FC_Washer`
- MCP spec: https://modelcontextprotocol.io
- Rockwell Micro800 programming manual (ladder instruction reference): https://literature.rockwellautomation.com/idc/groups/literature/documents/rm/2080-rm001_-en-e.pdf
- EtherNet/IP / CIP background (ODVA): https://www.odva.org/technology-standards/key-technologies/ethernet-ip/



\## Sub-Agents

Feel free to spin up any sub-agents and delegate specific, measurable, achievable, relevant and time-bound GOALS to them.
