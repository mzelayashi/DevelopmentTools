# ZEO — Multi-Agent Engineering Handbook

Quick commands: `QUICK_REFERENCE.md` · plain-language owner guide: `OWNER_GUIDE.md` · settings: `zeo.config.json`.

Goal: stop relying on one long conversation. Every task runs in its **own branch, worktree and fresh Claude session**,
with a **specialist role**, a **handoff file** that carries state, and **isolated tests** — while the owner's main
checkout stays untouched and releases stay automated.

---

## 1. What is configured

| Capability          | Where                                        | Notes                                                                                              |
| ------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Root instructions   | `CLAUDE.md` (~100 lines)                     | every session; points to everything else (written by `zeo-onboarding`)                             |
| Scoped instructions | `<component>/CLAUDE.md` (optional)           | load **on demand** when an agent reads/edits files there                                           |
| Agents              | `.claude/agents/*.md`                        | `claude --agent <name>`, Agent tool `subagent_type`, or `pnpm zeo:agents run`                      |
| Settings            | `zeo.config.json`                            | the only place for project values (task prefix, roles, paths, caps, modes, integrations)           |
| Guard hook          | `.claude/hooks/guard-bash.mjs`               | hard-blocks history/work destruction, force-push, volume deletion, printing secrets, config extras |
| Orientation hook    | `.claude/hooks/session-context.mjs`          | workspace kind, branch, task; lead: recovery summary                                               |
| Finish gate         | `.claude/hooks/finish-gate.mjs`              | Stop hook in specialist agent files; active only in `zeo:agents` runs                              |
| Lead snapshot       | `.claude/hooks/lead-snapshot.mjs`            | Stop / PreCompact                                                                                  |
| Permission rules    | `.claude/settings.json`                      | **ask** before push, PR, merge, workflow runs, releases, deploys; **deny** force-push and secrets  |
| Worktree tooling    | `pnpm zeo:wt` (`scripts/dev/worktree.ps1`)   | sibling folder `<repo>-wt\<TASK>` (setting `worktrees.root`)                                       |
| Launcher / registry | `pnpm zeo:agents` (`scripts/dev/agents.mjs`) | detached runs, registry, status, doctor                                                            |
| Version switcher    | `pnpm zeo:try` (`scripts/dev/try.ps1`)       | owner only: run a pending PR / integration branch locally, then go back                            |

## 2. Roles

| Agent                           | Responsibility                                                               | Edits                                                        | Must not                                             |
| ------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------- |
| `lead-architect`                | goals → plans, contracts, ID reservations, task split, launches, integration | contracts, `docs/architecture`, `docs/project`, `docs/plans` | implement internals unasked; merge without the owner |
| specialists (`<role>-engineer`) | one component each (from `_specialist-template.md`)                          | the paths in the task's "Ownership"                          | change contracts without a plan; touch hosted data   |
| `specialist-template` (`dev`)   | generic specialist until onboarding defines real ones                        | the handoff's "Ownership"                                    | same                                                 |
| `qa-reviewer`                   | independent review + test runs                                               | nothing (read/run only)                                      | fix code itself                                      |
| `zeo-onboarding`                | interview → agents, config, CLAUDE.md, decisions, roadmap                    | those files (after the owner confirms)                       | secrets, push                                        |

Roles are **definitions, not running processes**. Each session (or subagent) loads one role with its own context
window. Specialists stay in their lane: a noticed improvement elsewhere becomes a note in the handoff, not an edit.

## 3. One task, one worktree

```powershell
# from the main checkout
pnpm zeo:wt new ZEO-101 api "zip radius search"
#  -> fetches origin, creates branch api/zeo-101-zip-radius-search from git.base (origin/main)
#  -> worktree <repo>-wt\ZEO-101, .env from the env template (local-only), docs/handoffs/ZEO-101.md + .status.json,
#     dependencies (worktrees.install)
cd ..\<repo>-wt\ZEO-101
claude --agent api-engineer "Read docs/handoffs/ZEO-101.md and continue."
```

| Action           | Command                                                                                                         |
| ---------------- | --------------------------------------------------------------------------------------------------------------- |
| Create           | `pnpm zeo:wt new <TASK> <role> "<title>"` (roles: keys of `agents.roles`, or `task` for no agent)               |
| Inspect all      | `pnpm zeo:wt list` (branch, head, uncommitted, unpushed, behind base)                                           |
| Inspect one      | `pnpm zeo:wt status <TASK>`                                                                                     |
| Update from base | inside the worktree: `git fetch origin` then `git merge origin/main` (or rebase before sharing)                 |
| Remove           | `pnpm zeo:wt remove <TASK>` — refuses with uncommitted files or commits no other branch holds; keeps the branch |

Rules: never two sessions in one worktree; never switch branches in a worktree another session uses; the main checkout
is the owner's. **How changes become visible:** only through commits (all worktrees share one object store) — other
sessions see your work after you commit; the product sees it after the release train ships it.

## 4. Isolated runtimes

Worktrees isolate files, not ports, containers or databases. If your app runs services on fixed ports or a shared
local database, give each worktree its own (port block derived from the task id, its own Compose project and volume,
test URLs pointing at it) and make your scripts **refuse** to touch the owner's stack from a worktree. Record the
owner's ports in `ownerStack.ports` (used by `zeo:try`). Production credentials are never copied into worktrees — only
the env template is.

## 5. Context discipline

- A fresh session starts with `CLAUDE.md` + SessionStart orientation. Start tasks with
  `claude --agent <role> "Read docs/handoffs/<TASK>.md and continue."`
- Search (`Grep`/`Glob`) for the symbol you need; do not read whole directories. Delegate broad research to a
  subagent and keep only its summary.
- Summarise test output (`node scripts/dev/trim-run.mjs -- <cmd>` keeps the full log in `.zeo/logs/`).
- One unrelated task = one new session. Durable knowledge goes to docs, not to conversation history.
- Efficiency never skips verification: security, ownership and test checks stay mandatory.

## 6. Handoffs and fresh-session continuation

Template: `docs/handoffs/TEMPLATE.md` (rendered per task by `zeo:wt new`). It records objective, role, branch/worktree,
base and current commit, ownership, decisions, contract changes, **required tests**, **tests run with real results**,
justified test changes, dependencies, remaining work, deployment status and the next action. Update it (and commit
it) before `/compact`, before ending a session, before reassigning, and after each milestone.

## 6a. Automatic recovery

| Piece               | Where                                                | Written by                                                   |
| ------------------- | ---------------------------------------------------- | ------------------------------------------------------------ |
| Task status file    | `docs/handoffs/<TASK>.status.json` (committed)       | the specialist at milestones; `zeo:wt new` creates it        |
| Runtime registry    | `<git-common-dir>/<runtime.dirName>/` (never in Git) | `zeo:agents run` (runs, logs, locks, gate) and hooks (lead)  |
| Aggregator / doctor | `pnpm zeo:agents status` · `doctor [--plan]`         | read-only; derives everything else from Git and the registry |

- **Launch:** `pnpm zeo:agents run ZEO-111 api "Read docs/handoffs/ZEO-111.md and continue."` (optional `--model`,
  `--max-budget-usd`, `--permission-mode default|acceptEdits|auto|plan`; `bypassPermissions` and `dontAsk` are
  refused, because a detached run must keep the permission rules). The run is **detached**: closing the lead's terminal
  does not stop it. A second launch for the same task is **refused** while the first is alive (atomic lock); a dead
  owner's lock is replaced automatically; the run record is written before the lock, so a launch in progress is never
  mistaken for a stale lock. Each run file has one writer: `runs/<runId>.json` (launcher) and `runs/<runId>.claude.json`
  (supervisor: claude pid, exit, result). A run is alive while the supervisor, claude or any process with its
  `--session-id` is alive; doctor proposes a relaunch only when all are gone.
- **Parallel cap:** at most `agents.maxParallel` live runs (other tasks); more is refused with exit 4 unless
  `--over-limit` (owner's OK).
- **Status file schema** (`validateStatus` in `scripts/dev/agents-lib.mjs`): `schema: 1`, `task`, `role`, `state`
  (`assigned · in_progress · blocked · ready_for_qa · qa_findings · ready_for_pr · done`), `milestones {done[],
remaining[]}`, `blockers[]`, `lastTest {cmd, result, commit?, at?} | null`, `qa {state: none · requested · findings ·
passed}`, `ownerDecisions [{question, status: "requested", ref?}]`, `next`, `updated`. There is **no approvals
  field**; such keys fail validation. Branch, ahead/behind, PR and CI are derived, never stored. A missing or
  malformed file is reported, never read as "done".
- **Liveness:** PID exists **and** its creation time matches (Windows), which catches PID reuse and reboots. If the
  check cannot decide, the run counts as alive: recovery fails safe and never starts a duplicate.
- **Hooks:** SessionStart prints the recovery summary to a lead and the task status + last run to a specialist;
  Stop/PreCompact write a mechanical lead snapshot. Crash recovery never depends on an end-of-session hook.
- **Cannot be guaranteed:** reasoning never written down; specialists started with a raw `claude -p` (not in the
  registry); a power loss in the middle of a file write. **A recovered session never treats anything as approved.**

## 6b. Validated status output, finish gate, trimmed output

| What                    | How it works                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Turn it off                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Validated status output | `zeo:agents run` passes `claude -p --json-schema <schema>` (generated from the same constants as `validateStatus`). The supervisor re-validates the final object (fallbacks: last ` ```json ` block of the answer, then a fresh status file), normalises known harmless aliases, and writes `status.json` **uncommitted** for the lead to commit. Invalid/absent → run shows `status-invalid`. Agent files with a `tools:` list must include `StructuredOutput`. | `--no-status-schema`                          |
| Finish gate             | Stop hook (specialist agent files). Only when `ZEO_AGENT_RUN=1`. Refuses to finish unless the handoff's "Tests run" table has a `PASS` row whose commit is HEAD (or only `docs/handoffs/` changed since) for each `checks.finishGateCommands` entry + every "Required tests" command, and no code is uncommitted. Max `ZEO_FINISH_GATE_MAX` (2) refusals per session, then it lets go and records `gaveUp`.                                                      | `--no-finish-gate`; remove the `hooks:` block |
| Trimmed output          | `node scripts/dev/trim-run.mjs -- <cmd>`: failure lines + last 40 lines + exit code + full-log path; exit code passed through.                                                                                                                                                                                                                                                                                                                                   | `--no-trim` / `ZEO_TRIM_OUTPUT=off`           |
| Test-tamper guard       | `node scripts/ci/test-tamper.mjs`: pre-existing test files (`checks.testPathPatterns`) modified/renamed/deleted must be listed in the handoff's "Test changes (justified)".                                                                                                                                                                                                                                                                                      | `ZEO_TEST_TAMPER=off`                         |
| ID collision check      | `node scripts/ci/check-ids.mjs`: duplicates in `checks.idSources` (files, markdown tables, JSON arrays, regex).                                                                                                                                                                                                                                                                                                                                                  | remove the source                             |

## 6c. Memory peaks: heavy-command queue and caps

Several agents running whole-repo checks at once can exhaust a workstation. Wrap every heavy command in
`scripts/dev/heavy-lock.mjs` (as `zeo:check` does). **Only in agent runs** (`ZEO_AGENT_RUN=1`): (1) one machine-wide
OS-released lock (named pipe / abstract socket — a crash frees it, no stale locks), so one heavy command runs at a
time; the waiter prints one line; wait log in `<registry>/locks/heavy-waits.jsonl`; (2) caps from `checks.heavyCaps`:
`VITEST_MAX_WORKERS`, `pnpm_config_workspace_concurrency`, `NODE_OPTIONS=--max-old-space-size` (explicit values win).
Owner shells and CI are unchanged. Switches: `--no-queue`, `--no-caps`, `ZEO_HEAVY_LOCK_WAIT_MIN` (0 = fail fast, exit
75). Plus: specialists run only their component's tests while working and the full check once at the end.

## 6e. Release train and delivery modes

**Release train (always on).** A task that is done (per the current mode) is merged into the wave integration branch
(merge, never rebase), not opened as a PR to main. The lead pushes that branch without a PR (no CI minutes). One PR to
main per batch: at the release cadence (`delivery.releaseCadence`, default weekly), when the owner says "ship it", or
when the lead recommends a separate PR for a risky or complex change. Reason: each PR merge costs a full PR CI + main
CI + release run; per-task merges multiply that cost by the number of tasks.

**Delivery modes.** The owner switches with "fast lane" or "careful"; the lead asks "what mode are we in?" if unsure
and records the current mode in `docs/project/LEAD_HANDOFF.md`.

|                      | Fast lane                                                                         | Careful                                                    |
| -------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Specialist           | builds; finish gate still requires own test evidence                              | same                                                       |
| Independent QA agent | **no** (except always-careful areas)                                              | yes, plus fix rounds and re-checks                         |
| Lead before the PR   | integrate + `pnpm zeo:check` only                                                 | integrate + full local verification (all suites, full e2e) |
| PR / CI / release    | one batch PR, CI mandatory, release pipeline only                                 | same                                                       |
| After release        | **lead verifies in production** with synthetic marked data; findings → next batch | owner checks in production                                 |

**Always careful** (independent QA even in the fast lane): `delivery.alwaysCareful` — by default database migrations,
privacy/personal data/authentication, payments, infrastructure. Tell the owner when a task is switched to careful for
that reason.

**Production data.** Only the lead, only in the fast lane, may act on hosted data — synthetic data marked with
`delivery.testDataMarker` (test accounts, titles), cleaned up afterwards, never real users' records or personal data,
no schema changes (migrations only), every write logged in `docs/progress-log.md`; database write tools still prompt.
Specialists, QA agents and headless runs never touch hosted data. Product-API verification needs dedicated test
accounts provided by the owner (never read credential files).

**Pre-launch test rule.** Before real customers: merge on QA/CI evidence without an owner local test; the owner checks
in production. Revisit when real customers or a staging environment exist.

## 6f. Operating lessons (v0.2)

Rules added after running a real wave with this template; each one fixed an actual failure.

1. **Keep contracts ahead of specialists.** Specialists idle while the lead writes contracts or fights CI. Draft the
   next train's contracts while the current train builds, so a free slot can always be filled at once.
2. **Integration-branch justifications.** `test-tamper` derives the handoff from the branch name: a branch
   `integration/wave-3` maps to `docs/handoffs/WAVE-3.md` (the part `wave-3` looks like a task id). At every merge
   into the integration branch the lead copies the task's "Test changes (justified)" lines there. Every handoff has
   **exactly one** such section (the template already contains it) — fill it, never append a second.
3. **Run the PR checks locally before any push:** formatter check on changed files, `node scripts/ci/check-ids.mjs`,
   `node scripts/ci/test-tamper.mjs --base origin/main` (set `GITHUB_HEAD_REF=<branch>` to mimic CI). Pushing to a
   branch **with an open PR** re-runs the whole CI and spends minutes; batch changes while a PR is open.
4. **A contract change includes the live verification suite.** A task that changes an API contract also updates the
   post-release live tests; otherwise the release deploys fine and then fails verification.
5. **Release part of a train early when it helps** (visible fixes before contract-heavy work); the owner still
   approves each PR to the main branch.
6. **CI jobs failing in 1–3 s with zero steps** are a billing block (included minutes used up and a budget, spending
   limit or missing payment method stopping paid minutes), not a code failure. Check billing before re-running.
   Note: for a repository owned by a personal account, that account's plan and budgets apply; for an organisation,
   the organisation's.
7. **Issue tracker:** tasks are sub-items of their story; stories carry the board status. If the board has a backlog
   switched on, new items stay off the board until a person moves them — the lead says so whenever it creates items.
8. **Paid evaluations** (live model runs, external APIs) need the owner's OK per run and a cost cap; keys stay in the
   owner's key file or secret manager and are loaded into the process, never printed or copied. Compare holdout
   results with the previous run and send regressions back before merging.
9. **Later-train worktrees start from the integration branch** (`pnpm zeo:wt new … -Base origin/integration/<wave>`)
   so they build on merged contracts and earlier tasks.
10. **Long lead sessions degrade.** Rules buried in a long context get missed even when they are in the summary. Hand
    over to a fresh lead session at train boundaries; everything durable is in Git, so nothing is lost. Point the new
    lead at the handoff on the integration branch when the main branch's copy is older.
11. **Secrets never go into chat.** Agents are blocked from the owner's secrets file (uploads too). Put keys in the
    secret manager and give the agent only the secret's name.

## 6g. Generated state, not remembered state (v0.3)

- **Claude Code auto-memory is shared by every worktree of the repository** (verified: specialist transcripts load the
  same `MEMORY.md`). Anything the lead writes there reaches every specialist and QA run.
- **The lead's current state is generated at session start** by the lead SessionStart hook from the repo and the agent
  registry: path of the live lead handoff (the integration worktree's copy when one exists), integration branch
  ahead/behind, running / queued / waiting tasks, cached PR/release status, newest decision id. Fail open; ≤ ~2 s.
- **Memory holds only fixed, role-neutral pointers and durable habits** — overwritten, never appended. Progress,
  history and decisions live in the repo (lead handoff, progress log, decision register). A drift check warns when a
  memory file grows past a size limit; it never edits memory.
- Why: an append-only "next lead" note grew for days, contradicted later decisions, and was loaded by every agent.

## 6h. Operating lessons (v0.3)

- **Combined-tree gates before every release PR:** full check, **production build**, **integration tests** and the
  **full browser suite** on the integration HEAD. Per-task tests miss interactions (seed data changed which form older
  e2e specs saw; a Windows-1252 byte passed on Windows and failed the Linux build; a 5 s test timeout appeared only on
  CI).
- **Full browser suite once per release** (at the lead gate); tasks and QA run targeted specs — the biggest local
  memory saving without weakening the release gate.
- **Pre-launch mode** (while there are no live customers): one QA pass per task, only real defects block, medium/low
  are fixed forward in the next train; irreversible changes (migrations, keep-forever data) keep an independent QA.
- **Admission control:** cap concurrent runs (3) and gate on memory; on Windows "available memory" excludes reclaimable
  cache — a 4 GB floor with a commit-headroom check worked where 6 GB blocked everything.
- **Sandbox hygiene:** stopped sandboxes keep their Docker networks; ~27 networks exhausted Docker's address pools. Gc
  must remove networks for finished tasks — and recognise tasks merged _through a QA branch_ (first-parent-only
  "merged" detection misses them).
- **Worktree count slows status:** ~90 worktrees made `status` take ~20 s. Remove merged, clean worktrees regularly
  (branches kept).
- **Self-healing waits:** keep a bounded wait (`wait --any --max-minutes 25`) armed and re-arm it when it ends or is
  stopped; an idle lead stalls the train for hours.
- **One approval = all founders** and **standing release approval** (gated by QA + combined gates + green CI) removed
  most waiting on the owner; writes to real production data still need a fresh OK.
- After `git merge … | tail`, always check `git diff --name-only --diff-filter=U` — a conflict was once committed
  with markers.

## 7. Contract governance

Internal changes are free; contracts (APIs, events, schemas/migrations, auth, env vars, infrastructure, shared UI)
change only under a lead-architect plan; additive first; breaking changes get a new version; migrations are
expand-only with centrally reserved numbers; components never write another component's data directly.

## 8. Cross-component features (lead)

1. _Workflow:_ actors, states, happy path, failures.
2. _Affected components_ and exactly which contracts change.
3. _Contracts first_ (one task, lead): payloads, endpoints, reserved migration numbers.
4. _Order:_ contracts → producers (parallel where independent) → consumers → UI → optional extras.
5. _Tasks:_ one per specialist, each with ownership, acceptance criteria, dependencies, required tests in its handoff.
6. _Acceptance:_ component tests, a cross-component end-to-end test in CI, production verification per mode.
7. _Integration:_ tasks merge into the integration branch in dependency order (after QA when careful); one batch PR.
8. Not everything parallelises: state the blocks explicitly in the plan.

## 9. PRs, integration and releases

- Agents commit locally; `git push` and `gh pr create` prompt for the owner's approval.
- **No agent merges to main or starts a release on its own** (`gh pr merge`, `gh workflow run`, `gh run rerun`
  prompt). Merging triggers the automated release; there is no other deploy path.
- CI (template: `templates/github-actions/ci.yml`): classify the change once, drafts run quick checks, superseded PR
  runs are cancelled, small checks share one job, `ci-summary` is the one required check.

## 10. Safety and resources

Restrictions (hooks, permission rules, script guards): no secrets in output; no destructive git; no force-push; no
branch deletion; never reset shared databases; no unapproved paid infrastructure; no manual deployments; read-only
references (`guard.readOnlyPaths`) stay untouched. Guardrails reduce accidents; they are **not** isolation.

| Item              | Rough cost                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------------- |
| Worktree on disk  | source + dependencies (pnpm hard-links from a shared store: small real extra disk)                  |
| Specialist run    | ~0.3–0.6 GB for Claude Code + whatever its tests start (often 1–3 GB at peak)                       |
| Heavy check burst | several cores for 30–90 s; queued one at a time in agent runs                                       |
| Claude usage      | each parallel session consumes its own tokens; 2–3 parallel builders + a reviewer is a good default |

## 11. Common failure scenarios

| Symptom                                                       | Cause / fix                                                                                                             |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `already has a live run … refusing to start a duplicate`      | expected; wait, or check `pnpm zeo:agents status`                                                                       |
| `… specialist run(s) are already live (agents.maxParallel …)` | wait for one to finish, or `--over-limit` with the owner's OK                                                           |
| run shows `crashed`                                           | `pnpm zeo:agents doctor --plan` → start a fresh specialist on the same handoff                                          |
| run shows `status-invalid`                                    | the final status object was missing/invalid; check the agent's `tools:` has `StructuredOutput`; fix status.json by hand |
| finish gate keeps refusing                                    | record `                                                                                                                | \`cmd\` | <sha> | PASS … | `rows for HEAD; commit; or mark the task`blocked` |
| `[zeo:queue] waiting for …`                                   | another agent's heavy command runs; it is released when that process exits                                              |
| `zeo:wt remove` refuses                                       | commit / merge into the integration branch / push first (it never discards work)                                        |
| Two branches added the same migration number                  | `check-ids` fails; the later one renumbers; the lead reserves numbers up front                                          |
| Agent edited files outside its ownership                      | revert those hunks before integration; record the idea in the handoff                                                   |
| A blocked command you believe is needed                       | ask the owner; do not work around the guard                                                                             |
