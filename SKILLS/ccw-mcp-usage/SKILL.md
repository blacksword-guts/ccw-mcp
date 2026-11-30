---
name: ccw-mcp-usage
description: How to use the ccw-mcp MCP server to inspect, edit and monitor a Rockwell Connected Components Workbench (CCW) Micro800 + PanelView 800 solution. Use whenever a task involves CCW, Micro800/Micro850 ladder logic, PLC variables/tags, the FC_Washer/dryer project, or reading/writing live PLC values.
---

# Using ccw-mcp

The server lives in `ccw-mcp/` and is registered in `.mcp.json` as `ccw`. Every tool takes an optional
`solution` (path to a `.ccwsln` or its folder); the default comes from env `CCW_SOLUTION`.
Run `ccw_help` for the live list.

## Three tiers - pick the cheapest that answers the question

| Tier | Tools | Speed | Needs |
|---|---|---|---|
| Offline file readers | `ccw_solution_info`, `ccw_list_pous`, `ccw_read_pou`, `ccw_list_variables`, `ccw_get_variable`, `ccw_cross_reference`, `ccw_io_map`, `ccw_list_data_types`, `ccw_block_info`, `ccw_logical_values`, `ccw_datalog_config` | ms | nothing (works while CCW is open) |
| Automation Interface bridge | `ccw_get_config`, `ccw_set_config`, `ccw_create_variable`, `ccw_create_variables` (bulk - use it for more than two), `ccw_delete_variable`, `ccw_create_data_type`, `ccw_create_define`, `ccw_export_pou`, `ccw_write_pou`, `ccw_import_pou`, `ccw_delete_pou`, `ccw_hmi_info`, `ccw_hmi_write` | ~1-2 s per call once warm (first call after server start up to ~45 s); HMI reads cached | CCW installed; solution **closed** in CCW |
| Live controller (EtherNet/IP) | `ccw_plc_discover`, `ccw_plc_identity`, `ccw_plc_list_tags`, `ccw_plc_read`, `ccw_plc_write` | ms | PLC reachable on TCP 44818 |

## Typical workflows

**Understand logic:** `ccw_list_pous` -> `ccw_read_pou {pou}` (rungs as neutral text) ->
`ccw_cross_reference {name}` for every reader/writer of a tag. `ccw_get_variable` resolves I/O aliases
(e.g. `DO_Bay1_VFD_Run` -> `_IO_EM_DO_04`, `%QX0.0.4`).

**Add / change logic:**
1. `ccw_ccw_status` - make sure CCW does not have the solution open (bridge calls fail on the lock).
2. Read the existing POU (`ccw_read_pou format=raw` or `ccw_export_pou`).
3. `ccw_write_pou` with `language: "ST"` (plain IEC statements) or `"LD"` (`.stf` ladder text - see skill
   `ccw-ladder-format`), `variables` for locals/FB params, `replace: true` to overwrite.
4. Re-read with `ccw_read_pou` to confirm, then tell the user to open in CCW (`ccw_open_in_ccw`) and **Build**.
   Build/download/online are not available headlessly.
Every bridge write makes a backup first (see `ccw_list_backups`).

**Controller settings:** `ccw_get_config {section}` then `ccw_set_config {section, values}` with the
exact property names returned (e.g. `tcpip` -> `IpAddress`, `EnableDHCP`). Changes are to the project; the
user must download.

**Documentation / audit:** `ccw_export_vault {includeHmi: true}` writes `<Solution>_Vault/` - an Obsidian vault
with a page per POU (rungs with `[[links]]`), tag, I/O point, local and HMI tag. `Index.md` lists findings worth
raising with the user: unused tags, HMI tags no logic reads (e.g. a dead HMI button), tags written by several
POUs, HMI bindings to missing variables. Users add notes below the end marker on any page; regenerating keeps them.

**Documentation website (shareable link):** 1) `ccw_generate_documentation {deploy:false}` refreshes the vault and
reports how many summaries are missing/stale. 2) `ccw_list_summaries` (40 per call, project overview last) -> write
1-2 plain sentences per item for a semi-technical reader (what it is / does on the machine; no rung-by-rung
retelling; say "unused" when it is) -> `ccw_set_summaries {summaries:[{page, summary}]}`; repeat until `total` is 0.
Use `ccw_read_pou` when the context is truncated. The `Index` overview can be a short paragraph. 3)
`ccw_generate_documentation` builds `<Solution>_Docs/` and deploys to Railway (CLI must be installed + `railway
login` done by the user once); give the user the returned `url`. Later runs redeploy to the same service/URL
(saved in `<vault>/.ccw-mcp/docs.json`); re-summarise only what `ccw_list_summaries` reports as stale.

**Knowledge questions** ("what does CIP error 0x0F mean?", "what's the purge time spec?"):
`ccw_kb_search {query}` first; answer only from the returned snippets and cite each claim with the hit's `cite`
(e.g. `[[RSLinx Classic Getting Results Guide#Page 59]]`). If nothing relevant comes back, say so, retry with
manual-style wording, and offer to ingest the right document with `ccw_kb_ingest {path, kind}`.

**Logbook:** after a diagnosis is confirmed, offer to record it - `ccw_log_add {kind:"diagnosis", title, summary,
details, related:[tags, POUs, HMI tags]}` (starts `open`). When fixed, `ccw_log_update {page, status:"resolved",
followUp}`. Edits made through the server are logged automatically as `change` entries. Check history with
`ccw_log_list {related}` before diagnosing a recurring fault. Run `ccw_export_vault` afterwards so related pages
show their Logbook section.

**HMI:** `ccw_hmi_info` lists every PanelView tag, its PLC address, and whether that PLC variable exists, plus every screen (user screens, Diagnostics, Alarm Banner) with its objects - CCW type (inferred from properties; some types come back as `A|B` groups), position and size, text, function key, states and tag bindings.

**Building HMI screens:** `ccw_hmi_write` creates HMI tags and screens in one call (~2 s). Workflow: (1) `ccw_hmi_info` to see existing screens, tags and screen numbers; (2) one external tag per PLC global the screen needs (`tags:[{name, address}]` - the data type comes from the PLC variable); (3) lay out objects on the 800x600 canvas (T10) with `type` = CCW device type, `left/top/width/height`, `props` by CCW display name (`Write Tag`, `Read Tag`, `Indicator Tag`, `Text`, `Font Size`, `Number of Decimal Places`, `Image Name` ...), colors `#RRGGBB`, `states` for button/indicator states and gauge needles; (4) run with `dryRun:true` first and fix `errors`/`warnings`; (5) write for real, check `adjusted`, then `ccw_open_in_ccw` and Build. `replace:true` rebuilds a screen by name; `deleteScreens` removes old ones. Multistate indicators/buttons: `stateCount` = values + 1 (the last state is the error / no-data state). Alarms: `alarms:[{trigger, message, kind}]` with `replaceAlarms:true` keeps the alarm list in sync; leave `ack` false when the PLC latches alarms until its own ACK (one acknowledge for the operator). For a full HMI, generate the input with a small script (shared frame, style helpers) and keep it with the design notes - see the Sanitizer_Centrifuge vault `Design/HMI/`. Design to ISA-101 when the KB has it (`ccw_kb_search` "color alarm background", "navigation", "buttons"). Images: only built-in symbols (`systemImages`) or ones already added in CCW.

**Visual editing:** for hands-on layout work, suggest the browser editor: `cd ccw-mcp; npm run hmi:edit -- <solution>` (http://localhost:5181). It loads/saves through the same bridge path (backup first), so screens made with `ccw_hmi_write` open in it and vice versa.
(`plcVariableExists: false` = broken HMI binding).

**Live values:** `ccw_plc_read {tags:[...], samples, intervalMs}`. Only *global* variables are
reachable. `ccw_plc_write` moves real equipment - ask the user for the exact tag and value first and pass
`confirm: true` only after they say yes, every time.

## Rules of thumb
- Prefer offline tools; they are instant and safe.
- Names are case-insensitive in CCW; the DB keeps the declared casing.
- `ccw_logical_values` is a stale snapshot from the last upload, not live data.
- Tag naming convention in this project: `PREFIX_Subsystem_Descriptor` with `DI_ DO_ AI_ AO_ VAR_ CFG_`.
