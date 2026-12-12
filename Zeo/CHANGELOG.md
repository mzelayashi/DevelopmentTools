# Changelog

## v0.1 — 2026-12-11

First release of the ZEO architecture template. Credits: extracted from the KeySmart project, 2026-12-11.

- `zeo.config.json`: one place for project settings (task prefix/pattern, roles, worktree root, runtime dir, max
  parallel specialists, branch patterns, checks, guard extras, owner stack, delivery mode, integrations).
- Launcher / registry / status (`pnpm zeo:agents`): detached background runs, duplicate guard, parallel cap,
  liveness by PID + creation time, doctor with recovery plan, validated status output, finish gate, grouped live view
  (RUNNING NOW / WAITING / FINISHED with the current action, `--watch`), heavy-command queue + worker caps, trimmed
  output.
- Worktrees (`pnpm zeo:wt`) and version picker (`pnpm zeo:try`, owner only) for Windows PowerShell.
- Agents: `lead-architect`, `qa-reviewer`, `_specialist-template` (generic `dev`), `zeo-onboarding` interviewer.
- Hooks: guard (with configurable forbidden patterns and read-only paths), finish gate, session context with recovery
  summary, lead snapshot. Settings with deny/ask rules.
- CI helpers: configurable `check-ids` and `test-tamper` with tests; `classify-changes.sh` and a GitHub Actions
  `ci.yml` as templates to adapt.
- Docs: README, handbook (incl. release train, delivery modes, pre-launch rule, hosted-data rule), quick reference,
  owner guide, handoff templates, onboarding templates.
