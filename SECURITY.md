# Safety & security

This software can change PLC programs and write values to a running controller. A wrong write can start
motors, open valves or disable a process. Treat it like any engineering tool with write access to a machine.

## Rules built into the server
- `ccw_plc_write` refuses unless called with `confirm: true`. Agents are instructed to show the tag, current
  value, new value and physical effect, and to get explicit human approval for **each** write.
- Only global variables are reachable over CIP; there is no program download, mode change or forcing.
- Every project edit makes a full backup first (`%LOCALAPPDATA%\ccw-mcp\backups`).
- Project edits are refused while the solution is open in CCW.

## Operator responsibilities
- Never rely on this tool for safety functions. E-stops, safety relays and burner/fuel permissives must stay
  hardwired and outside software control.
- Review and **build in CCW** every change made through the server before downloading it.
- Test edits on a copy or a simulator first; commission changes under your site's normal procedures.
- Keep controllers on an isolated control network; EtherNet/IP has no authentication.

## Reporting a problem
This is a private repository. Report bugs or unsafe behaviour to the repository owner by opening an issue
(or privately, for anything that could be exploited).
