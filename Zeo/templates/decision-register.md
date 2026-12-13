# Decision register

Every decision the owner confirms is recorded here (an ADR in `docs/architecture/adr/` when there are trade-offs).
IDs: `P-` process, `D-` product/architecture. The lead reserves new IDs before parallel work; `check-ids` fails on
duplicates. Never edit a decision silently: supersede it with a new row that names the old one.

## Process decisions (ZEO defaults — keep, amend or supersede)

| ID  | Decision | Source | Date |
| --- | -------- | ------ | ---- |
| P-1 | **One task = one branch = one worktree = one fresh session.** Specialists work in their own git worktree (outside the repository), with a handoff file (`docs/handoffs/<TASK>.md`) and a validated `status.json` that carry state between sessions. | ZEO template | {{DATE}} |
| P-2 | **Background specialists are launched only by the lead via `pnpm zeo:agents run`** (detached, recorded, one live run per task, at most `agents.maxParallel` at once). Recovery (`status`, `doctor --plan`) never implies approval. | ZEO template | {{DATE}} |
| P-3 | **Release train.** Finished tasks are merged into the wave integration branch (merge, never rebase), not opened as PRs to main. The lead may push that branch without a PR (no CI minutes). One PR to main per batch: at the release cadence ({{CADENCE}}), when the owner says "ship it", or when the lead recommends a separate PR for a risky or complex change. Releases only through the pipeline. | ZEO template | {{DATE}} |
| P-4 | **Delivery modes "fast lane" and "careful"**, switched by the owner in plain words and recorded in `docs/project/LEAD_HANDOFF.md`. Fast lane: no separate QA agent (the finish gate still requires the specialist's own test evidence), the lead integrates with `pnpm zeo:check` only, one batch PR, CI mandatory, then the lead verifies in production with marked synthetic data. Careful: independent QA with fix rounds, full local verification before the PR, the owner checks in production. Default: {{DEFAULT_MODE}}. | ZEO template | {{DATE}} |
| P-5 | **Always careful** (independent QA even in the fast lane): {{ALWAYS_CAREFUL_AREAS}}. The lead switches such a task to careful and tells the owner. | ZEO template | {{DATE}} |
| P-6 | **Pre-launch test rule.** While there are no real customers, batch PRs merge on QA/CI evidence without a hands-on local test by the owner; the owner checks in production after the release. Revisit when real customers arrive (then: "careful" + "test locally first"). | ZEO template | {{DATE}} |
| P-7 | **Hosted data.** Only the owner acts on production data — except, in the fast lane only, the lead may verify a release with clearly marked synthetic data (`{{TEST_DATA_MARKER}}`), cleaned up afterwards, never real users' records or personal data, no schema changes outside migrations, every write logged in `docs/progress-log.md`. Specialists, QA agents and headless runs never touch hosted data. | ZEO template | {{DATE}} |
| P-8 | **Approvals.** Push, PR creation, merge, workflow runs, releases, deploys and new paid infrastructure need the owner's explicit OK in the current session. No force-push, no branch deletion, no discarding others' work. Secrets are never read, printed or committed. | ZEO template | {{DATE}} |
| P-9 | **Reserved IDs.** The lead reserves migration numbers and decision IDs before parallel work; `node scripts/ci/check-ids.mjs` fails on duplicates. | ZEO template | {{DATE}} |

## Product and architecture decisions

| ID  | Decision | Source | Date |
| --- | -------- | ------ | ---- |
| D-1 | {{e.g. Stack: ...}} | owner, onboarding | {{DATE}} |
