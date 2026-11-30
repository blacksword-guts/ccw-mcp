# Intent: `ccw_generate_documentation`

Confirmed 2026-11-02.

- **Outcome:** a `ccw_generate_documentation` MCP tool. It reads the project's Obsidian vault, builds a static, NestJS-style docs site (sidebar, search, linked pages, readable ladder/ST), deploys it to Railway with the Railway CLI, and returns the URL.
- **User:** the user's boss and other technical / semi-technical readers. One link, nothing to install.
- **Content:** three layers:
  - a project overview at the top;
  - a 1-2 sentence AI summary on every program, FB, tag, I/O point, data type and HMI tag;
  - full detail below each summary.
- **Source of truth:** the vault. Claude writes summaries into vault pages so they survive regeneration; the user edits them in Obsidian. The tool flags only new/changed items for fresh summaries.
- **Why:** the Obsidian vault is hard to share and hard to read for non-programmers.
- **Success:** one command updates the boss's link with the current project. Generation is near-instant; only the Railway push takes real time.
- **Constraint:** Node.js, no new npm dependencies. Plain HTML/CSS + a small inline search script. Needs the Railway CLI logged in and a Railway service set up once.
- **Out of scope:**
  - user accounts / roles (a deploy has one shared HTTP Basic auth login; local build is the default);
  - a running server, and therefore HTMX;
  - calling the Claude API from the tool;
  - in-browser editing;
  - publishing `Sources/` (ingested manuals) or `Log/` entries.
