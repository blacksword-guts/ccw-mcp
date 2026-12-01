---
name: micro800-cip
description: Talking to a live Allen-Bradley Micro800 (Micro820/850/870) over EtherNet/IP CIP - what is reachable, data-type codes, error meanings, and the safety rules for writing tags. Use when reading/writing live PLC values with ccw_plc_* tools or debugging connectivity.
---

# Micro800 over EtherNet/IP

## What works
- TCP 44818, RegisterSession, then **unconnected** SendRRData straight to the Message Router (no
  Unconnected-Send/backplane route - Micro800 has no slots).
- Read Tag `0x4C` / Write Tag `0x4D` with ANSI symbolic paths (`0x91`), members (`Struct.Field`) and array
  indices (`Arr[3]`).
- Only **global** variables are reachable. Program/FB locals are not - make a global (or HMI tag) if you need it live.
- Symbol class `0x6B` Get Instance Attribute List (`0x55`) enumerates globals (`ccw_plc_list_tags`).
- UDP ListIdentity (`0x63`) broadcast finds controllers, PanelViews and drives (`ccw_plc_discover`).

## Type codes
BOOL C1, SINT C2, INT C3, DINT C4, LINT C5, USINT C6, UINT C7, UDINT C8, ULINT C9, REAL CA, LREAL CB,
BYTE D1, WORD D2, DWORD D3, LWORD D4, TIME DB (ms as DINT), STRING DA (1-byte length + chars), struct 02A0.

## Errors
0x04/0x05 tag not found or not global - 0x08 service unsupported - 0x0C/0x10 controller mode/state conflict -
0x0F privilege (controller locked / password) - 0x13/0x15 data size mismatch (wrong type on write).
Connection timeout: usually wrong subnet. Check the controller IP with `ccw_solution_info`; if it is link-local
(169.254.x.x, DHCP enabled with no server), the PC needs a 169.254.x.x address on the same cable/switch.

## Safety rules (non-negotiable)
- Writing changes a running machine (VFDs, burner, dampers in this project). Before `ccw_plc_write`, state the
  tag, current value, new value and the physical effect, and get an explicit yes from the user, one approval
  per write. Pass that as `reason`.
- `ccw_plc_write` is only registered when the user set `CCW_PLC_WRITE` in their MCP client's config (never
  `.env`). In gated mode only allowlisted tags/value ranges on the pinned controller go through; a refusal is
  final - report it, don't probe other tags or values. Every attempt is logged to
  `%LOCALAPPDATA%\ccw-mcp\plc-writes.jsonl`. If the result says the value did not hold, the program overwrites
  the tag every scan - don't write it again.
- Never write safety-related tags (E-stop, safety relay status, burner permissives) - safety is hardwired in
  this design and must stay that way.
- Prefer HMI/`VAR_HMI_*` command tags over overwriting outputs; outputs are rewritten every scan anyway.
- Program-mode/run-mode changes, downloads and forces are done in CCW, not through this server.
