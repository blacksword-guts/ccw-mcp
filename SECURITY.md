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

## Reporting a vulnerability
**Do not open a public issue for a security problem.** Report it privately through GitHub:
[Security → Report a vulnerability](https://github.com/blacksword-guts/ccw-mcp/security/advisories/new).
Only the maintainers see the report.

Report anything that could let an agent, a document or a remote party:
- write to a controller or change a project without the confirmation and backup described above;
- touch the real solution instead of the staged copy (see gotcha 0 in `CLAUDE.md`);
- run code or read files outside the solution (for example through crafted project files, PDFs or vault pages);
- expose a docs site, the simulator or the editor beyond `127.0.0.1` without authentication.

Please include the ccw-mcp version or commit, CCW version, the tool call or file that triggers it, and what
happened. Expect an acknowledgement within 7 days. Fixes are released as a patch version and credited in
`CHANGELOG.md` unless you prefer otherwise.

Plain bugs and unsafe-but-not-exploitable behaviour (a wrong lint verdict, a scenario that misses a fault) can
go in a normal [issue](https://github.com/blacksword-guts/ccw-mcp/issues).

## Supported versions
Only the latest release and `main` receive security fixes.
