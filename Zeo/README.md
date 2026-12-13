# ZEO — a multi-agent development architecture for Claude Code

ZEO is a ready-to-use project skeleton for building software with **several Claude Code agents working in parallel**,
safely, on one repository, with one human **owner** in charge. A **lead** agent plans and coordinates; **specialist**
agents build in their own isolated git worktrees in the background; an independent **QA** agent reviews; finished
work rides a **release train** to one pull request per batch.

It is project-agnostic: every project-specific value lives in `zeo.config.json`, and an interviewer agent
(`zeo-onboarding`) writes your specialists, `CLAUDE.md`, decision register and roadmap for you.

```
                               owner (you)  ── "status" · "fast lane" · "careful" · "ship it"
                                   │
                                   ▼
                         ┌───────────────────┐   plans, contracts, task split, ID reservations,
                         │  lead-architect   │   launches + recovers specialists, integrates
                         └─────────┬─────────┘
            pnpm zeo:agents run    │  (detached background runs, ≤ agents.maxParallel at once)
          ┌────────────────────────┼────────────────────────┐
          ▼                        ▼                        ▼
  <repo>-wt/ZEO-101         <repo>-wt/ZEO-102         <repo>-wt/ZEO-103      one task = one branch =
  api-engineer              web-engineer              dev                    one worktree = one session
  handoff + status.json     handoff + status.json     handoff + status.json  (+ finish gate: PASS evidence)
          │                        │                        │
          └──────────────┬─────────┴──────────┬─────────────┘
                         ▼                    ▼
                  qa-reviewer (careful mode / always-careful areas): independent review + test runs
                         │
                         ▼
          integration branch  (integration/wave-N: merge, never rebase; pushed without a PR = no CI cost)
                         │   "ship it" / weekly
                         ▼
          ONE pull request → CI (classified, drafts quick, superseded runs cancelled, ci-summary) → merge
                         │
                         ▼
          release pipeline (never manual) → verification in production (owner, or lead with [ZEO-TEST] data)
```

## Why it works this way

- **Fresh context per task.** Long conversations degrade. Each task gets its own branch, worktree and session; state
  travels in files (`docs/handoffs/<TASK>.md` + a validated `<TASK>.status.json`), not in chat history.
- **Background, detached runs.** `pnpm zeo:agents run` starts the specialist outside the lead's process tree
  (Windows: WMI `Win32_Process.Create`; macOS/Linux: detached + unref). You can close the lead's terminal; the
  specialists keep running. Every run is recorded (`<git-common-dir>/zeo-runtime/`), liveness is checked by PID **and**
  process creation time (no false "alive" after PID reuse), a second launch for the same task is refused, and
  `doctor --plan` proposes recovery for crashed runs. Nothing in this machinery calls an AI model.
- **Evidence, not claims.** A background specialist cannot finish until its handoff shows `PASS` for the configured
  check (`pnpm zeo:check`) and every "Required test" **at the current commit** (finish gate, max 2 refusals — no
  loops). Its final answer must be a schema-valid status object, re-validated by the supervisor.
- **Cheap CI.** The release train batches finished tasks; CI runs once per batch, not once per task.
- **Memory-safe parallelism.** Heavy commands from agent runs queue machine-wide (one at a time), run with worker and
  heap caps, and at most `agents.maxParallel` specialists run at once.

## Delivery modes and the release train

| Owner says      | What happens                                                                                                                                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **"fast lane"** | Specialists build without separate QA agents (the finish gate still demands their test evidence); the lead integrates with one quick check; one batch PR → CI → release; the lead verifies in production with marked synthetic data. |
| **"careful"**   | Every task gets an independent QA review and fix rounds; the lead runs full local verification on the integration branch before the PR; the owner checks in production.                                                              |
| **"ship it"**   | The lead opens the batch PR now instead of waiting for the cadence.                                                                                                                                                                  |

Always careful, even in the fast lane: the areas in `delivery.alwaysCareful` (default: migrations, personal
data/auth, payments, infrastructure). Details: `docs/HANDBOOK.md` §6e, plain-language: `docs/OWNER_GUIDE.md`.

## Guardrails (defence in depth, not isolation)

| Layer            | Where                                   | What                                                                                                                                                                                                  |
| ---------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Permission rules | `.claude/settings.json`                 | **deny** force-push and reading secrets (`.env*`, keys, cloud credentials); **ask** before push, PR, merge, workflow runs, releases, deploys, infra changes                                           |
| Guard hook       | `.claude/hooks/guard-bash.mjs`          | blocks `reset --hard`, `clean -f`, `checkout -- .`, stash drop, branch deletion, force-push, Docker volume removal, printing `.env`/keys; plus your `guard.forbiddenPatterns` / `guard.readOnlyPaths` |
| Finish gate      | `.claude/hooks/finish-gate.mjs`         | background specialists need PASS evidence at HEAD                                                                                                                                                     |
| Session context  | `.claude/hooks/session-context.mjs`     | every session learns where it is; a lead gets the recovery summary; "recovery never implies approval"                                                                                                 |
| Lead snapshot    | `.claude/hooks/lead-snapshot.mjs`       | Stop/PreCompact: what the lead was doing (mechanical, local)                                                                                                                                          |
| Script guards    | `worktree.ps1`, `try.ps1`, `agents.mjs` | never delete branches or unsaved work; `try` refuses under agents; launcher refuses `bypassPermissions`                                                                                               |
| CI helpers       | `scripts/ci/`                           | `check-ids` (duplicate IDs), `test-tamper` (weakened tests must be justified)                                                                                                                         |

## Quick start

Requirements: Git, Node.js ≥ 22, pnpm, Claude Code (`claude`), PowerShell (Windows PowerShell 5.1 or `pwsh`) for
`zeo:wt` / `zeo:try`. Windows is the primary, tested platform; macOS/Linux work for the Node parts (best effort).

```bash
git clone <this template> my-project && cd my-project     # or copy the files into an existing repository
pnpm install                                               # no dependencies yet; sets up pnpm
pnpm test:zeo                                              # the tooling tests (should be all green)
claude --agent zeo-onboarding                              # interview → writes your agents, CLAUDE.md, decisions, roadmap
claude --agent lead-architect                              # from now on: talk to the lead
```

Then, typically, the lead does:

```bash
pnpm zeo:wt new ZEO-101 api "orders endpoint"                                       # worktree + branch + handoff
pnpm zeo:agents run ZEO-101 api "Read docs/handoffs/ZEO-101.md and continue."        # background specialist
pnpm zeo:agents status --watch                                                       # live view
```

## What gets generated (by `zeo-onboarding`)

| File                                     | From                                                                 |
| ---------------------------------------- | -------------------------------------------------------------------- |
| `.claude/agents/<role>-engineer.md`      | `.claude/agents/_specialist-template.md`                             |
| `zeo.config.json` (values)               | the interview                                                        |
| `CLAUDE.md`                              | `templates/CLAUDE.template.md`                                       |
| `docs/architecture/decision-register.md` | `templates/decision-register.md` (process decisions P-1…P-9 + yours) |
| `docs/product/roadmap.md`                | `templates/roadmap.md`                                               |
| `docs/project/LEAD_HANDOFF.md`           | `templates/LEAD_HANDOFF.md`                                          |
| `.github/workflows/ci.yml` (optional)    | `templates/github-actions/ci.yml`                                    |

Everything stays editable. Re-run `claude --agent zeo-onboarding` to add or rename roles.

## Customising agents

- **Add a specialist:** copy `.claude/agents/_specialist-template.md` to `.claude/agents/<name>.md`, fill the
  placeholders, and add `"<role>": "<name>"` to `agents.roles` in `zeo.config.json`. Keep `StructuredOutput` in
  `tools:` (without it the validated status output silently disappears — a test guards this) and keep the
  finish-gate `hooks:` block.
- **Rename a role:** change the key in `agents.roles` (branch names use the key) and/or the agent's `name:`.
- **Models:** `model:` in the agent file; `--model` / `--routine` per run (`agents.routine` sets the routine model and
  budget).

## Commands

| Command                                                            | What                                                                                                                                                                                                   |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm zeo:wt new <TASK> <role> "<title>"`                          | worktree + branch + handoff + status file                                                                                                                                                              |
| `pnpm zeo:wt list` · `status <TASK>` · `remove <TASK>`             | inspect / remove (refuses with uncommitted or unsaved commits)                                                                                                                                         |
| `pnpm zeo:agents run <TASK> <role> "<prompt>"`                     | background specialist (`--routine`, `--model`, `--max-budget-usd`, `--permission-mode`, `--dry-run`, `--over-limit`, `--no-finish-gate`, `--no-status-schema`, `--no-trim`, `--no-queue`, `--no-caps`) |
| `pnpm zeo:agents status [--watch [s]] [--remote] [--all] [--json]` | RUNNING NOW / WAITING / FINISHED                                                                                                                                                                       |
| `pnpm zeo:agents doctor [--plan]`                                  | inconsistencies + proposed recovery (never acts)                                                                                                                                                       |
| `pnpm zeo:try [TASK\|main] [-DryRun] [-SelfTest]`                  | owner: switch the main checkout to a pending version and back                                                                                                                                          |
| `pnpm zeo:check`                                                   | the one check (queued + capped inside agent runs) — point `check:run` at your real checks                                                                                                              |
| `pnpm zeo:ids` · `pnpm zeo:tamper`                                 | ID collision check · test-tamper check                                                                                                                                                                 |
| `pnpm zeo:config [key.path]`                                       | print the effective settings                                                                                                                                                                           |

### The status view

```
zeo:agents — 1 running · 1 waiting · 4 finished

RUNNING NOW
  ZEO-103  api-engineer · default · Orders endpoint
    started 14:02 · running 1h35m · last commit 12m ago: add order validation
    now: running  pnpm --filter api test  (2m ago)

WAITING ON THE LEAD / OWNER
  ZEO-102 ready_for_qa   +3 · Checkout page · 1h

FINISHED (4)
  ZEO-101 ✓ · ZEO-99 ✓ · ...
```

"now:" is read from the run's Claude Code transcript (tool name + command/path only, never contents).

## FAQ

**How many specialists at once?** `agents.maxParallel` (default 3). Each specialist plus its test runs can take
1–3 GB RAM; heavy commands already queue one at a time. On a 16 GB machine keep 2; on 32 GB, 3 is comfortable. The
launcher refuses more (exit 4) unless you pass `--over-limit`.

**My machine ran out of memory.** Lower `maxParallel`; lower `checks.heavyCaps` (workers, heap); make sure heavy
commands go through `heavy-lock.mjs` (`zeo:check` does); if you use Docker/WSL, cap WSL memory in
`%UserProfile%\.wslconfig` (`[wsl2]` / `memory=8GB`).

**Can I close the terminal?** Yes. Background specialists keep running; a new lead gets the recovery summary.
You lose only the closed session's reasoning since its last commit or status update.

**Does the lead remember previous sessions?** It rebuilds the picture from Git, the registry, `LEAD_HANDOFF.md`,
handoffs and the decision register — durable knowledge belongs in those files, not in chat or auto-memory. Claude
Code's auto-memory is keyed per repository (shared by its worktrees and therefore by every agent); keep it to fixed
pointers into the docs. The lead's current state is generated at session start by the hook (handbook §6g).

**Is this a sandbox?** No. Permission rules, hooks and script guards prevent accidents; they are not a security
boundary. Run agents with credentials that cannot do more than you accept.

**Which parts are examples?** `scripts/ci/classify-changes.sh` and `templates/github-actions/ci.yml` must be adapted to
your paths. Everything under `scripts/dev/`, `scripts/ci/check-ids.mjs`, `scripts/ci/test-tamper.mjs` and
`.claude/hooks/` works as shipped and is covered by `pnpm test:zeo` (`zeo:try -SelfTest` for `try.ps1`).

## Files

```
zeo.config.json          the single place for project settings
.claude/agents/          lead-architect, qa-reviewer, _specialist-template (generic 'dev'), zeo-onboarding
.claude/hooks/           guard-bash, finish-gate, session-context, lead-snapshot
.claude/settings.json    deny / ask rules + hook wiring
scripts/dev/             zeo-config, agents (launcher/registry/status), agents-lib, heavy-lock, trim-run,
                         worktree.ps1, try.ps1, agents.test.mjs
scripts/ci/              check-ids, test-tamper, ci-checks.test.mjs, classify-changes.sh (example)
templates/               CLAUDE.md, decision register, roadmap, lead handoff, GitHub Actions ci.yml
docs/                    HANDBOOK, QUICK_REFERENCE, OWNER_GUIDE, handoffs/TEMPLATE.md + TEMPLATE.status.json
```

Origin and version history: `CHANGELOG.md`.
