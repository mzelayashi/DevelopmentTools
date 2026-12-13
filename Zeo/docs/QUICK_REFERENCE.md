# ZEO quick reference

Full guide: `HANDBOOK.md` · owner guide: `OWNER_GUIDE.md` · settings: `zeo.config.json`.
Launch sessions from the main checkout (lead, owner) or from `<worktree root>\<TASK>` (specialists).

## 0. First time

```bash
pnpm install && pnpm test:zeo
claude --agent zeo-onboarding        # interview → agents, CLAUDE.md, decisions, roadmap, config
claude --agent lead-architect        # then talk to the lead
```

## 1. Create a task worktree (from the main checkout)

```powershell
pnpm zeo:wt new ZEO-111 api "radar backend"     # role keys = agents.roles in zeo.config.json
```

Creates branch `api/zeo-111-radar-backend` from `git.base`, folder `<repo>-wt\ZEO-111`, `.env` from the env template,
`docs/handoffs/ZEO-111.md` + `ZEO-111.status.json`, installs dependencies. Fill in the handoff before starting.

## 2. Launch a specialist

```powershell
# background (lead): detached, recorded, refuses duplicates and > agents.maxParallel
pnpm zeo:agents run ZEO-111 api "Read docs/handoffs/ZEO-111.md and continue."
pnpm zeo:agents run ZEO-111 qa  "Review this branch against origin/main and docs/handoffs/ZEO-111.md; run its tests; report findings."
# interactive (you, in the worktree)
cd ..\<repo>-wt\ZEO-111; claude --agent api-engineer "Read docs/handoffs/ZEO-111.md and continue."
```

Options: `--routine` (cheaper model + small budget) · `--model m` · `--max-budget-usd n` · `--permission-mode
default|acceptEdits|auto|plan` · `--dry-run` · `--over-limit` · `--no-finish-gate` · `--no-status-schema` · `--no-trim` ·
`--no-queue` · `--no-caps`.

## 3. Watch and recover

```powershell
pnpm zeo:agents status            # RUNNING NOW (with "now:" action) / WAITING / FINISHED
pnpm zeo:agents status --watch    # live, every 30 s (--watch 10 for 10 s)
pnpm zeo:agents status --remote   # + PRs and CI (gh)
pnpm zeo:agents status --all      # full table
pnpm zeo:agents doctor --plan     # what is wrong + proposed recovery (never acts)
pnpm zeo:wt list                  # every worktree: branch, dirty, unpushed, behind
```

## 4. Inside a worktree

| Do                             | Command                                                             |
| ------------------------------ | ------------------------------------------------------------------- |
| Component tests while working  | your component's test command (see the handoff's "Required tests")  |
| The one check, once at the end | `pnpm zeo:check` (queued + capped in agent runs)                    |
| Long output                    | `node scripts/dev/trim-run.mjs -- <cmd>` (full log in `.zeo/logs/`) |
| Finish-gate dry run            | `node .claude/hooks/finish-gate.mjs --check`                        |
| Changed existing tests?        | `node scripts/ci/test-tamper.mjs` → justify in the handoff          |
| Catch up with the base         | `git fetch origin; git merge origin/main`                           |

## 5. Integrate and ship (release train)

```powershell
git switch -c integration/wave-1 origin/main          # once per wave (lead, in its own worktree or main checkout)
git merge --no-ff api/zeo-111-radar-backend            # each finished task (merge, never rebase)
pnpm zeo:check                                         # fast lane; careful: + all suites + e2e
node scripts/ci/check-ids.mjs; node scripts/ci/test-tamper.mjs --base origin/main   # before every push
git push -u origin integration/wave-1                  # owner approves the prompt; no PR = no CI minutes
# "ship it" / cadence:
gh pr create --base main --head integration/wave-1 --fill   # owner approves; CI runs once for the batch
```

Then CI → owner merges → release pipeline → verification (owner, or lead with `[ZEO-TEST]` data in the fast lane).
Afterwards: `pnpm zeo:wt remove ZEO-111` (keeps the branch). At each merge copy the task's "Test changes
(justified)" lines into `docs/handoffs/WAVE-1.md`. Later-train tasks: `pnpm zeo:wt new ZEO-120 dev "title" -Base
origin/integration/wave-1`.

## 6. Owner only

| What                          | Command                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------- |
| Run a pending version locally | `pnpm zeo:try` (pick) · `pnpm zeo:try ZEO-113` · back: printed command or `git switch main` |
| Preview what it would do      | `pnpm zeo:try ZEO-113 -DryRun`                                                              |

## Always / never

- Stay in your ownership; contracts need a lead plan; IDs are reserved by the lead.
- Commit locally; push / PR / merge / release only with the owner's approval. Agents never merge.
- Never: force-push, `reset --hard`, `clean -f`, branch deletion, `compose down -v`, printing `.env` or keys,
  changing read-only references, acting on production data (except the lead's fast-lane `[ZEO-TEST]` verification).
