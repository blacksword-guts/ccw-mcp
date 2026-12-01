# Contributing

## Setup
```powershell
cd ccw-mcp
npm install
npm run build:bridge   # needs CCW installed; rerun after editing bridge/CcwBridge.cs or upgrading CCW
npm test
```

## Ground rules
- **Never test edit tools on a real project.** Copy the solution to e.g. `%TEMP%\t\FC_Washer\FC_Washer.ccwsln`
  (folder named like the solution) and run `node test/smoke.mjs --bridge <copy>`.
- Never call `CcwBridge.exe` directly on a real solution that contains a PanelView project — go through
  `runBridge` in `src/bridge.mjs`, which stages a safe copy.
- `bridge/CcwBridge.cs` is compiled by the .NET Framework `csc.exe`: **C# 5 only** (no `?.`, `$""`, `nameof`).
- Live-controller writes stay off by default and only read their settings from the real environment, never `.env` (`src/config.mjs`); every attempt is logged before the write (`src/plclog.mjs`). `test/plcwrite.test.mjs` covers this.
- Don't commit PLC/HMI project files, `CcwBridge.exe`, or `CcwBridge.exe.config` (a copy of Rockwell's file).

## Adding a tool
1. Register it in `ccw-mcp/src/index.mjs` with `tool(name, description, zodShape, handler)`; name it
   `ccw_<verb>_<noun>` (`ccw_plc_*` for live tools). Route project writes through `writeOp` (auto-backup).
2. Add it to `HELP` in `index.mjs`, the tool tables in `README.md` and `CLAUDE.md`, and
   `SKILLS/ccw-mcp-usage/SKILL.md`.
3. Cover it in `test/smoke.mjs` (and a unit test if it has parsing logic).
4. Note any new CCW quirk under *Gotchas* in `CLAUDE.md` and in `SKILLS/ccw-project-internals`.
5. Add a line to `CHANGELOG.md`.

## Commits
Short imperative subject (`Add ccw_plc_watch tool`), body explaining why when it isn't obvious.
