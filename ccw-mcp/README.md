# ccw-mcp (package)

The MCP server itself. Full documentation: [../README.md](../README.md).

```
src/index.mjs      MCP tool definitions (stdio transport)
src/solution.mjs   .ccwsln / .acfproj / Library.pvc parsing, solution auto-detect, file lookup
src/projectdb.mjs  PrjLibrary.accdb reader -> POUs, variables, I/O, types, block signatures
src/ladder.mjs     .stf ladder parser, neutral-text renderer, cross-reference
src/cip.mjs        EtherNet/IP + CIP client
src/bridge.mjs     runs bridge/CcwBridge.exe: solution staging, CCW lock check, backups
bridge/            CcwBridge.cs (.NET 4.8 x86 bridge over CCW's Automation Interface) + build.ps1
test/              ladder.test.mjs, cip.test.mjs (unit, no CCW needed), smoke.mjs (end-to-end)
```

| Script | |
|---|---|
| `npm test` | syntax check + unit tests |
| `npm run test:smoke [-- <sln>]` | end-to-end read tools against a solution |
| `npm run build:bridge` | compile the bridge (Windows + CCW) |
| `npm start` | run the server on stdio |
