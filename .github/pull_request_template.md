## What and why

## Checklist
- [ ] `npm test` passes
- [ ] Read tools checked with `npm run test:smoke` (if touched)
- [ ] Edit tools checked with `node test/smoke.mjs --bridge <copy>` on a **copy** of a solution (if touched)
- [ ] Live writes still off by default, gated by the policy and logged (`node test/plcwrite.test.mjs`)
- [ ] Docs updated: `HELP` in `src/index.mjs`, `README.md`, `CLAUDE.md`, `SKILLS/`, `CHANGELOG.md`
- [ ] No PLC/HMI project files, `CcwBridge.exe` or `CcwBridge.exe.config` committed
