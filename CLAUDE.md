\# CLAUDE.md



\## Project Identity

FC\_Washer is a PLC project that ties in with an HMI in software called CCW. The purpose of this project is to make an MCP server so that Claude an interact with CCW (Connected Components Workbench)

- PLC project: `FC_Washer.ccwsln` = `Controller/` (Micro850 2080-L50E-24QWB, firmware 22, LD logic) + `PVc Project/` (PanelView 800 2711R-T10T). See `FC_Washer_README.md` for the machine (3-bay seed dryer). **These PLC/HMI files are local only - git-ignored, not in the repo.**
- MCP server: `ccw-mcp/` (Node.js, stdio) + `ccw-mcp/bridge/CcwBridge.exe` (.NET x86 bridge to CCW's Automation Interface). Registered in `.mcp.json` as server `ccw` (portable: relative path, no env); default solution = the single `.ccwsln` next to `ccw-mcp/` (override with `CCW_SOLUTION`).
- Repo: git, private GitHub, MIT. Tracked: `ccw-mcp/` (minus node_modules and the built exe/config), `SKILLS/`, docs (`README.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, `LICENSE`), `.mcp.json`, `.github/`.
- Skills: `SKILLS/` (see Links).



\## Key Commands

You make the commands. You are in charge of properly naming commands. Whenever you make a command, make a new entry under this header "## Key Commands" explain what the command is, how to use it, etc. Also provide a general help command.

**General help:** call MCP tool `ccw_help` - lists every tool, grouped by tier, plus what is impossible headlessly.

Setup / maintenance (run in `ccw-mcp/`):
| Command | What it does |
|---|---|
| `npm install` | install deps (`@modelcontextprotocol/sdk`, `mdb-reader`, `zod`) |
| `npm run build:bridge` | compile `bridge/CcwBridge.exe` with the Windows csc.exe against installed CCW; copies `CCW.Shell.exe.config` next to it. Rerun after editing `CcwBridge.cs` or upgrading CCW |
| `npm start` | run the MCP server on stdio (normally Claude Code starts it from `.mcp.json`) |
| `npm test` | syntax check + unit tests (`test/ladder.test.mjs`, `test/cip.test.mjs` mock PLC) - no CCW project needed; what CI runs |
| `npm run test:smoke` | end-to-end test of all read-only tools against `FC_Washer.ccwsln` (or `CCW_SOLUTION`) |
| `node test/smoke.mjs --bridge <copy>.ccwsln` | also exercises the write tools - **only on a copy** in a folder named like the solution |
| `bridge\CcwBridge.exe <cmd> <sln>` | raw bridge; JSON args on stdin, `@@CCWBRIDGE@@{...}` on stdout (cmds in SKILLS/ccw-project-internals) |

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
| `ccw_create_variables {variables:[{name,type,modifier,...}], pou}` | bulk create in one bridge call (~20 s for 100+ vars); returns `created` + per-item `errors` |
| `ccw_create_data_type {kind: struct\|array}` / `ccw_create_define` | user types / defines |
| `ccw_export_pou {pou, file}` | POU -> native XML |
| `ccw_write_pou {name, kind, language, body, variables, replace}` | create/replace POU from ST or LD text |
| `ccw_import_pou {file, replace}` / `ccw_delete_pou {pou}` | native XML import / delete |
| `ccw_hmi_info {raw}` | PanelView tags -> PLC addresses, flags missing PLC variables |
| `ccw_backup` / `ccw_list_backups` | snapshot / list snapshots (`%LOCALAPPDATA%\ccw-mcp\backups`) |
| `ccw_kb_ingest {path, title, kind}` | file or folder (PDF/MD/TXT/CSV/HTML) -> `Sources/<title>.md` in the vault; PDF = one `## Page N` per page; original copied to `Sources/_raw/<sha8>-name`; re-ingest keeps notes |
| `ccw_kb_search {query, scope, limit}` | BM25 over vault sections (scope all/sources/log/project); returns `cite` like `[[Manual#Page 59]]` + snippet - answer from snippets and cite |
| `ccw_kb_list` | knowledge-base documents |
| `ccw_log_add {title, kind, summary, details, related, author, status}` | logbook entry in `Log/` (kinds: diagnosis, change, commissioning, maintenance, incident, note); diagnosis/incident start `open` |
| `ccw_log_list {related, kind, status, since}` / `ccw_log_update {page, status, followUp}` | query entries / close or append follow-up |
| `ccw_export_vault {dir, includeHmi}` | Obsidian vault of linked Markdown (default `<solution dir>/<Name>_Vault`, git-ignored). Generated block per page between `ccw-mcp:generated` markers; text below the end marker = user notes, kept on regenerate. Pages without markers are never overwritten; removed items are reported as `stale`, never deleted. `Index.md` lists findings |
| `ccw_ccw_status` / `ccw_open_in_ccw` | CCW running / solution locked; open GUI (build, download, online) |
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
7. **Bridge calls are slow (~20 s for controller edits, ~35 s for `ccw_hmi_info`)** - each starts a new process that boots the CAM environment and opens the solution. Don't loop them; batch. MCP clients with a 60 s request timeout (the SDK default) can cut them off: raise it (Claude Code: env `MCP_TOOL_TIMEOUT` in ms; SDK: `callTool(..., {timeout})`).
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
