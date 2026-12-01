<div align="center">

# ccw-mcp

**Let Claude work on your Allen-Bradley Micro800 + PanelView 800 projects.**

Read and explain ladder logic, edit programs and tags, build HMI screens, simulate the machine,
generate documentation and watch live tags, all from a chat.
The first [MCP](https://modelcontextprotocol.io) server for Rockwell **Connected Components Workbench (CCW)**.

[![CI](https://github.com/blacksword-guts/ccw-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/blacksword-guts/ccw-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 22+](https://img.shields.io/badge/node-22%2B-339933?logo=node.js&logoColor=white)
![CCW 22](https://img.shields.io/badge/CCW-22-red)
![Platform: Windows](https://img.shields.io/badge/platform-Windows-0078D6)

</div>

<!-- DEMO: replace with a 20-30 s GIF, e.g. docs/media/demo.gif
<p align="center"><img src="docs/media/demo.gif" alt="Claude explaining a ladder rung, then building a PanelView screen" width="800"></p>
-->

> Independent project. Not affiliated with or endorsed by Rockwell Automation. "Connected Components
> Workbench", "Micro800", "PanelView" and "Allen-Bradley" are trademarks of Rockwell Automation, Inc.
> You need your own licensed CCW installation; this repo ships none of Rockwell's files.

## What you can ask

> *"Explain the Main program rung by rung."*
> *"Why can't bay 2 start? Trace every interlock on `DO_Bay2_Fan`."*
> *"Add a retained REAL `CFG_Max_Temp` and use it in the high-temperature alarm."*
> *"Build a PanelView overview screen with a start/stop button and a temperature gauge for each bay."*
> *"Run the E-stop and stuck-lid scenarios against the new logic."*
> *"Write up today's fix in the logbook and publish the docs site."*

## Highlights

| | |
|---|---|
| **Read any project, instantly** | Ladder rungs as readable text, every variable, cross-references, I/O map, data types, FB signatures. Parsed straight from the project files, so it works while CCW is open. |
| **Edit through CCW's own API** | Create/replace programs from Structured Text or ladder, variables (bulk), data types, defines, controller settings. Every change is backed up and logged first. |
| **Compile & verify without clicking Build** | `ccw_lint` checks the whole project offline in milliseconds against CCW's own rules (exact ST types, library signatures, name limits, PanelView layout) and reports every error at once; `ccw_build` runs CCW's real compiler on a throwaway copy and returns its errors as data, so Claude fixes its own mistakes before you open CCW. Writes are linted first and refused when CCW would reject them. |
| **Build PanelView screens headlessly** | `ccw_hmi_write` creates HMI tags, alarms, screens and objects (buttons, displays, gauges, multistate indicators, built-in symbols). The output opens and builds clean in CCW. |
| **Virtual staging** | Runs your ST and ladder on a virtual Micro850 (10 ms scans) against a plant model, with your real PanelView screens live on top: fault injection, forcing, trends, scripted commissioning tests. |
| **Documentation that writes itself** | An Obsidian vault of every POU, tag and I/O point, AI summaries, and a static docs website you can deploy in one call. |
| **Knowledge base + logbook** | Ingest manuals and specs, get answers cited to the page, and keep a linked record of diagnoses and changes. |
| **Live controller** | Built-in EtherNet/IP client: discover, read and sample tags; writes are off unless you enable them, gated and logged. |

<!-- GALLERY: add screenshots to docs/media/ and uncomment
| Virtual staging | PanelView editor |
|---|---|
| <img src="docs/media/sim.png" width="400"> | <img src="docs/media/hmi-editor.png" width="400"> |
| **Docs website** | **Obsidian graph** |
| <img src="docs/media/docsite.png" width="400"> | <img src="docs/media/vault-graph.png" width="400"> |
-->

## Safe by design

- **Offline by default.** Reading tools never touch the controller or your project files.
- **Backups before every edit**, to `%LOCALAPPDATA%\ccw-mcp\backups`, plus an automatic logbook entry.
- **Your real solution is never opened by the API.** Edits run on a staged copy (CCW's API rewrites PanelView files on open).
- **Live writes are off unless you turn them on** in your MCP client's config (never in `.env`): an allowlist of tags and value ranges on one pinned controller, an approval dialog where the client supports it, and a log of every attempt.

More in [Safety](#safety) and [SECURITY.md](SECURITY.md).

---

## Features in detail

| Area | What you can do | How it works | Speed |
|---|---|---|---|
| **Read the project** | list programs/FBs, read ladder rungs as text, list variables, cross-reference any tag, I/O map, data types, block signatures, datalog sets | parses the project database (`PrjLibrary.accdb`) and POU source (`.stf`) directly | milliseconds; works while CCW is open |
| **Edit the project** | create/delete variables (one or many per call), data types, defines; create/replace/delete POUs from Structured Text or ladder text; export POUs to XML; change controller settings (IP, serial, startup…) | .NET bridge over CCW's own Automation Interface | ~1–2 s per call once warm (the bridge boots in the background when the server starts); automatic backup first |
| **HMI** | list every PanelView tag and the PLC address it reads, screens and their objects; create tags, alarms and screens with objects | Automation Interface, on a throwaway copy | reads instant while unchanged (cached), writes ~2 s |
| **Virtual staging** | run the program on a virtual Micro850 against a plant model, in the browser or headless; share a one-file HTML snapshot | own ST/ladder interpreter + plant models | real time to 200× |
| **Documentation** | generate an [Obsidian](https://obsidian.md) vault: every POU, tag, I/O point and HMI tag as a linked page, with your own notes kept across regenerations; AI summaries; static docs website (local, or Railway behind a login) | builds Markdown from the readers above | ~1 s (~25 s with HMI) |
| **Knowledge base** | ingest PDF manuals, specs, sign-off sheets and notes into the vault; ask questions and get answers cited to the exact page (`[[Manual#Page 212]]`) | PDF text extraction (pdf.js) + local BM25 search; documents that mention project tags link to them | ~0.5 s for a 65-page PDF |
| **Logbook** | record diagnoses, changes, commissioning steps and maintenance as notes linked to the tags/POUs involved; every edit made through the server is logged automatically | Markdown notes in `Log/`, back-linked from every related page | instant |
| **Live controller** | discover devices, controller identity, list/read global tags (with sampling), write a tag (off unless you enable it; allowlist + log) | built-in EtherNet/IP + CIP client | milliseconds |

Not possible through CCW's API: **download/upload, going online, forcing** (building is done by driving the CCW GUI - `ccw_build`). `ccw_open_in_ccw`
launches CCW on the solution for those steps.

## Requirements

- Windows 10/11 with **CCW 22** installed (default `C:\Program Files (x86)\Rockwell Automation\CCW`)
- **Node.js 22+**
- .NET Framework 4.8 (ships with Windows) — only needed for the edit/HMI tools
- For live tools: network access to the controller on TCP/UDP 44818

The read-only and live tools also run on Linux/macOS (they don't need CCW); the edit tools need Windows + CCW.

If every edit tool fails with `spawn UNKNOWN`, Windows **Smart App Control** is blocking the unsigned bridge
you compiled (`CcwBridge.exe`); turn it off under Windows Security → App & browser control, or use the read-only tools.

## Quick start

```powershell
git clone https://github.com/blacksword-guts/ccw-mcp.git MCP_CCW
cd MCP_CCW\ccw-mcp
npm install
npm run build:bridge     # compiles bridge\CcwBridge.exe against your installed CCW
npm test                 # unit tests (no CCW project needed)
```

Put your CCW solution next to `ccw-mcp/` (the repo root ignores `*.ccwsln`, `Controller/`, `PVc Project/`),
or point the server at it with `CCW_SOLUTION`.

### Use it from Claude Code
The repo ships a `.mcp.json`, so opening the folder in Claude Code offers the `ccw` server automatically:

```json
{ "mcpServers": { "ccw": { "command": "node", "args": ["ccw-mcp/src/index.mjs"] } } }
```

Then just ask, e.g. *"Explain the Main program rung by rung"*, *"Where is G_SYSTEM_MODE written?"*,
*"Add a global REAL CFG_Max_Temp with initial value 180"*.

Edit calls take ~1–2 s once the bridge is warm. The very first one after the server starts can take up to ~45 s
while CCW boots in the background; if your client cuts it off, raise its tool timeout
(Claude Code: `MCP_TOOL_TIMEOUT=600000`).

### Other MCP clients
```json
{
  "mcpServers": {
    "ccw": {
      "command": "node",
      "args": ["C:\\path\\to\\MCP_CCW\\ccw-mcp\\src\\index.mjs"],
      "env": { "CCW_SOLUTION": "C:\\path\\to\\MySolution.ccwsln" }
    }
  }
}
```

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `CCW_SOLUTION` | the single `.ccwsln` in the working directory or next to `ccw-mcp/` | default solution for every tool (each tool also takes a `solution` argument) |
| `CCW_INSTALL_DIR` | `C:\Program Files (x86)\Rockwell Automation\CCW` | CCW install location |
| `CCW_MCP_DATA_DIR` | `%LOCALAPPDATA%\ccw-mcp` | backups, staged solutions, scratch files, the live write log |
| `CCW_MCP_ENV_FILE` | `ccw-mcp/.env` | `.env` file to load (empty = none) |

### `.env` (local convenience settings)

Copy `ccw-mcp/.env.example` to `ccw-mcp/.env` for settings like `CCW_SOLUTION` or `CCW_BRIDGE_*`. Real
environment variables take priority, and `.env` is git-ignored. **Live-write settings (`CCW_PLC_WRITE*`) are
ignored in `.env`:** the AI agent works in this folder and could otherwise switch on its own write access with
a one-line edit.

### Live PLC writes

Off by default: `ccw_plc_write` isn't even offered to the agent. Turn it on in **your MCP client's own config**,
outside the project folder:

| Variable | Purpose |
|---|---|
| `CCW_PLC_WRITE` | unset / `0` = off; `1` = gated (the settings below); `unrestricted` = any tag, any value, any controller (still logged) |
| `CCW_PLC_WRITE_TAGS` | gated allowlist, e.g. `CFG_Temp_Setpoint:0..90,VAR_Reset_Alarms:true,Mode:1\|2,CFG_*` (`min..max` range, `a\|b` allowed values, `*` wildcard; a bare name allows any value) |
| `CCW_PLC_WRITE_IP` | the only controller writes may go to (default: the project's controller IP) |
| `CCW_PLC_WRITE_SERIAL` | also require this controller serial number (as `ccw_plc_identity` reports it) |
| `CCW_PLC_WRITE_POLICY` | path to a JSON policy file for longer lists: `{"ip": "...", "serial": "...", "tags": {"Name": {"min": 0, "max": 90}, "Other": {"values": [true]}, "Any": {}}}`; `CCW_PLC_WRITE_TAGS` entries override it |

Claude Code: a local-scope server entry is stored in your user profile (never committed) and takes priority
over the shared `.mcp.json` entry:

```powershell
claude mcp add ccw --scope local -e CCW_PLC_WRITE=1 -e CCW_PLC_WRITE_IP=192.168.1.10 -e "CCW_PLC_WRITE_TAGS=CFG_Temp_Setpoint:0..90,VAR_Reset_Alarms:true" -- node C:\path\to\ccw-mcp\src\index.mjs
```

Claude Desktop: the `env` block of the `ccw` entry in `%APPDATA%\Claude\claude_desktop_config.json`.

What happens on a write:
- Gated mode refuses tags outside the allowlist, values out of range, other controllers and a wrong serial.
  A configuration mistake turns writes **off**; it never widens them. The server's startup line on stderr
  says which mode is active.
- In gated mode, if your client supports MCP elicitation, the server also asks **you** to approve each write
  in a dialog. The AI can't answer it.
- Every attempt (written, failed, refused, not approved) is appended to `%LOCALAPPDATA%\ccw-mcp\plc-writes.jsonl`
  before and after the write, with a logbook entry when the vault exists. `ccw_change_report` lists the live
  writes in the change window. A write whose value doesn't hold (the program overwrote it) is flagged.

> [!WARNING]
> **Never auto-approve `ccw_plc_write` in your AI client.** Keep it on "ask". This repo's
> `.claude/settings.json` does that for Claude Code (`"permissions": {"ask": ["mcp__ccw__ccw_plc_write"]}`);
> don't add the tool to an allow list. Config files on your PC can still be edited by an agent with
> unrestricted shell access, so the allowlist limits what a write can do; your approval of each call is the
> real check.


## Tools

Run `ccw_help` for the live list.

<details>
<summary><b>Project — read (offline)</b></summary>

| Tool | Description |
|---|---|
| `ccw_solution_info` | projects, controller catalog/firmware, connection path/IP, HMI file |
| `ccw_list_pous` | programs / function blocks / functions with language and order |
| `ccw_read_pou` | `rungs` (neutral ladder text), `json`, `raw` `.stf`, or `compiled` ST |
| `ccw_list_variables` | filter by scope, POU, kind (variable / io / fb_instance), regex |
| `ccw_get_variable` | one variable (or I/O alias) plus every usage |
| `ccw_cross_reference` | every rung/line that reads or writes a name |
| `ccw_io_map` | `%IX/%QX/%IW/%QW` points with alias and comment |
| `ccw_export_io_checkout` | commissioning checklist (CSV + Markdown): terminal → address → PLC tag → HMI objects, test step, sign-off columns |
| `ccw_list_data_types` | user arrays/structures (optionally library types) |
| `ccw_block_info` | parameters of TON, SCALER, user FBs…; no name lists library blocks |
| `ccw_logical_values` | values captured at the last upload (not live) |
| `ccw_datalog_config` | datalog sets |
</details>

<details>
<summary><b>Project — edit (Automation Interface, backs up first)</b></summary>

| Tool | Description |
|---|---|
| `ccw_get_config` / `ccw_set_config` | controller settings: general, tcpip, ethernet, startup, serial, usb, memoryCard, modbusTcpServer, … |
| `ccw_create_variable` / `ccw_delete_variable` | global or POU-local variables |
| `ccw_create_variables` | many variables in one bridge call (one open/save) |
| `ccw_create_data_type` / `ccw_create_define` | structures, arrays, defines |
| `ccw_export_pou` / `ccw_import_pou` | POU ⇄ CCW native XML |
| `ccw_write_pou` | create or replace a POU from ST or ladder (`.stf`) text; linted first - CCW build errors stop the write (`force` overrides) |
| `ccw_delete_pou` | remove a POU |
| `ccw_hmi_info` | PanelView tags → PLC addresses, missing-variable check, screens with their objects (CCW type, position, text, function key, states, tag bindings) |
| `ccw_hmi_write` | Create PanelView tags (linked to PLC variables), PanelView alarms and screens with objects - buttons, displays, bar graphs, gauges, multistate indicators (any number of states), built-in images, text, shapes; delete screens/tags. Backup first, `dryRun` to check; reports values CCW adjusted. Build in CCW afterwards |
| `ccw_backup` / `ccw_list_backups` | snapshot / list snapshots |
</details>

<details>
<summary><b>Change review — diff and Management of Change (offline)</b></summary>

| Tool | Description |
|---|---|
| `ccw_diff` | compare two project states (`current`, `latest`/`latest~N` backup, a backup name, a date, or any copy): POUs with LD rungs before/after (aligned rung by rung, contacts/coils/blocks removed and added) and ST line hunks, POU locals, global variables, I/O aliases/comments, data types, defines, scan order, controller settings files, and whether the PanelView app changed |
| `ccw_change_report` | Management of Change (MOC) draft as printable Markdown: what changed (from the diff), why (your reason + related logbook entries), impact (every tag in the changed logic and where else it is used), automatic risk flags for the reviewer (outputs, safety/interlock names, I/O, setpoints, retain, types, removed items, scan order, HMI), evidence ccw-mcp actually ran (lint, simulator scenarios, optional CCW build), field-test steps, documents to update, rollback backup, and blank approval/close-out tables. Marked DRAFT; git-ignored |
</details>

<details>
<summary><b>Documentation — Obsidian vault</b></summary>

| Tool | Description |
|---|---|
| `ccw_export_vault` | writes the project as linked Markdown: one page per POU, tag, I/O point, local and HMI tag, plus Index / Programs / Tags / IO Map pages and findings (unused tags, HMI buttons no logic reads, tags written by several POUs, broken HMI bindings). Re-running keeps your notes on each page. |
| `ccw_kb_ingest` | add a file or folder (PDF, Markdown, text, CSV, HTML) as `Sources/<title>.md`; PDFs get one section per page; the original is kept untouched |
| `ccw_kb_search` | BM25 search over sources, logbook and project pages; returns ranked snippets with `[[Page#Section]]` citations |
| `ccw_kb_list` | documents in the knowledge base |
| `ccw_log_add` | logbook entry: diagnosis, change, commissioning, maintenance, incident or note, linked to related tags/POUs |
| `ccw_log_list` / `ccw_log_update` | filter entries (related item, kind, status, date); close an entry or append a follow-up |
| `ccw_list_summaries` | vault pages missing a 1-2 sentence AI summary (or whose logic changed since), with compact context to write it from |
| `ccw_set_summaries` | save summaries into the vault pages (notes area, so they survive regeneration and can be edited in Obsidian) |
| `ccw_generate_documentation` | refresh the vault, build a static docs website from it (overview + findings, a page per program, FB, tag, I/O point, data type and HMI tag with its summary on top and full detail below, sidebar, search, readable ladder/ST) ; builds locally by default, `deploy:true` publishes it to Railway behind HTTP Basic auth and returns the URL + login |

Vault layout:
```
<Solution>_Vault/
  Index.md  Programs.md  Tags.md  IO Map.md  HMI Tags.md  Log.md     generated overviews + findings
  POUs/ Tags/ IO/ Locals/ HMI/                                         generated from the project
  Sources/   (+ Sources/_raw/ untouched originals)                     knowledge base
  Log/       YYYY-MM-DD HHMM <title>.md                                logbook records (never regenerated)
```
</details>

<details>
<summary><b>CCW application & live controller</b></summary>

| Tool | Description |
|---|---|
| `ccw_lint` | offline pre-flight check (< 1 s): every error CCW's build would report - exact INT/DINT/REAL typing, library call signatures (LIMIT/MIN/MAX are DINT-only), reserved names (incl. library blocks like BLINK), 128-char names, init values, struct members never written, and with `includeHmi` PanelView objects off-screen / duplicate names (4002) / duplicate state values (4053) / unknown tags |
| `ccw_build` | compile the controller with CCW's real compiler: starts CCW minimized on a throwaway copy, builds, returns `succeeded` + messages with POU, line and source line, quits without saving (~25 s). Builds in your CCW window instead when you have the solution open |
| `ccw_ccw_status` | is CCW running, is the solution locked |
| `ccw_open_in_ccw` | launch CCW on the solution |
| `ccw_plc_discover` | EtherNet/IP ListIdentity broadcast on all adapters |
| `ccw_plc_identity` | vendor, product, firmware, serial |
| `ccw_plc_list_tags` | global variables exposed over CIP |
| `ccw_plc_read` | read tags, optionally sampled at an interval |
| `ccw_plc_write` | write a tag — only offered when you enable live writes; allowlist, `reason` required, every attempt logged |
</details>

## Safety

- **Live writes move real equipment.** They are off unless you enable them in your MCP client's config, limited
  to your allowlist, and every attempt is logged ([Live PLC writes](#live-plc-writes)). Never auto-approve
  `ccw_plc_write` in your AI client. See [SECURITY.md](SECURITY.md).
- **Project edits are backed up** to `%LOCALAPPDATA%\ccw-mcp\backups\<solution>\` before every change.
- **Close the solution in CCW before editing.** The server checks CCW's lock and refuses otherwise.
- The bridge never opens your real solution: controller edits use a staged controller-only solution, HMI
  reads use a throwaway copy (CCW's API rewrites PanelView files on open — see
  [docs](SKILLS/ccw-project-internals/SKILL.md)).

## Virtual staging (simulator)

Test a program before the panel is built or wired. `ccw-mcp/sim/` reads the CCW project from disk, compiles
every POU (ST and ladder) into a virtual Micro850 that scans every 10 ms, and couples it to a plant model wired
by physical I/O point. The browser UI shows the process live, acts as the operator panel, injects faults, forces
I/O and runs commissioning scenarios. It does not replace a CCW Build.

Any project runs out of the box on the **generic plant**: the simulator lists the project's I/O points,
`VAR_Alm_*`/`VAR_Wrn_*` alarms and `CFG_*` setpoints, runs the program, and you drive the inputs by forcing them.
To simulate a real machine (process drawing, faults, full-cycle and fault scenarios with mutation tests), write a
plant model for it: see [Writing a plant model](docs/plant-models.md) and the tested example
`ccw-mcp/sim/plants/_example_tank.mjs`.

The **PanelView** panel shows the project's real HMI screens, live: press the actual buttons, type setpoints on
the keypad (min/max enforced), follow Goto buttons, watch indicators, bar graphs and the alarm banner/list react to
the virtual PLC. Values go through the HMI tag database (external tag Address -> PLC variable, memory tags local).
Press **Read from CCW** once (bridge, ~15–30 s, instant while the HMI is unchanged; solution closed in CCW); the screens are cached
(`%LOCALAPPDATA%\ccw-mcp\hmi-editor\`). A panel check lists bindings to missing tags, HMI addresses that aren't PLC globals, data-type
mismatches, buttons writing tags no program uses, duplicate state values and Goto targets that don't exist.

```powershell
cd ccw-mcp
npm run sim -- C:\path\to\Solution.ccwsln          # opens http://localhost:5180
npm run sim:run -- C:\path\to\Solution.ccwsln      # headless scenarios + PanelView check, exit code 1 on failure
npm run sim:run -- C:\path\to\Solution.ccwsln --panel   # only the PanelView check
npm run sim:run -- C:\path\to\Solution.ccwsln --list    # the scenarios for this project's plant
npm run test:scenarios -- C:\path\to\Solution.ccwsln     # scenarios pass, and each plant mutant makes its scenario fail
npm run sim:export -- C:\path\to\Solution.ccwsln   # one shareable HTML file incl. the PanelView screens
```

## Architecture

```
MCP client ──stdio──► ccw-mcp/src/index.mjs
                       ├─ solution.mjs   .ccwsln / .acfproj / Library.pvc
                       ├─ projectdb.mjs  PrjLibrary.accdb (ISaGRAF 5 DB) via mdb-reader
                       ├─ ladder.mjs     .stf ladder parser + cross-reference
                       ├─ cip.mjs        EtherNet/IP + CIP client ──TCP 44818──► Micro800
                       └─ bridge.mjs ──► bridge/CcwBridge.exe (.NET 4.8, x86)
                                           └─ RA.CCW.AutomationInterface (installed with CCW)
```

## Repository layout

```
ccw-mcp/        the MCP server (src/, bridge/, test/), the virtual staging simulator (sim/) and the PanelView editor (hmi-editor/)
SKILLS/         Claude skills: tool usage, ladder format, CCW internals, Micro800 CIP
CLAUDE.md       working notes for Claude Code: commands, conventions, gotchas
```

## Development

```powershell
cd ccw-mcp
npm test                                          # syntax check + unit tests
npm run test:smoke                                # all read tools against your solution
node test/smoke.mjs --bridge C:\tmp\X\X.ccwsln    # also the edit tools - ONLY on a copy, in a folder named like the solution
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Hard-won quirks of CCW's API are documented in
[SKILLS/ccw-project-internals](SKILLS/ccw-project-internals/SKILL.md) and the *Gotchas* section of
[CLAUDE.md](CLAUDE.md).

## License

[MIT](LICENSE)
