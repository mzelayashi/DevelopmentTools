# Changelog

## v0.3 — 2026-12-13

Lessons from shipping five release trains in two days with the template.

- Handbook §6g: **generated startup state** — the lead's current state is computed at session start from repo +
  registry; auto-memory (shared by all worktrees, so by every agent) holds only fixed pointers, overwritten not
  appended; drift check warns on growth.
- Handbook §6h: combined-tree release gates (build + integration + full e2e), full e2e once per release, pre-launch
  mode (one QA pass, fix forward; QA kept for irreversible changes), memory floor + commit headroom, sandbox network
  hygiene and QA-branch merge detection, worktree cleanup, self-healing waits, standing release approval, conflict check
  after merges.
- Lead agent: "state is generated, not remembered" rule. README: memory note corrected.

## v0.2 — 2026-12-12

Operating lessons from running the first full train with the template (handbook §6f).

- Handbook §6f: contracts ahead of specialists; integration-branch justification file (`WAVE-N.md`, one section per
  handoff); local PR checks before every push; open-PR pushes cost CI; contract changes include the live suite;
  early partial releases; billing-block signature; tracker backlog/sub-items; paid evaluations; later trains start
  from the integration branch; fresh lead at train boundaries; secrets never in chat.
- Lead agent: "Operating lessons" section. Quick reference: local guard commands, `WAVE-N.md`, `-Base`. Owner guide:
  CI billing failures, keys, changing leads.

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
