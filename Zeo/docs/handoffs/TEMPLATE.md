# {{TASK}} — {{TITLE}}

> Handoff for a fresh Claude Code session. Keep it **true to Git**: update it (and commit it on this branch) before
> compaction, before ending a session, and before reassigning the task. A new session reads only this file plus
> the docs it links — not the old conversation.

| Field             | Value                                         |
| ----------------- | --------------------------------------------- |
| Task / objective  | {{TASK}} — {{TITLE}}                          |
| Role (agent)      | {{ROLE}}                                      |
| Branch / worktree | `{{BRANCH}}` · `{{WORKTREE}}`                 |
| Base commit       | {{BASE}}                                      |
| Current commit    | _(run `git log --oneline -1`)_                |
| Status            | `{{TASK}}.status.json` (update at milestones) |
| Delivery mode     | _fast lane / careful (always careful if it touches an always-careful area)_ |
| Updated           | {{DATE}}                                      |

## Objective and acceptance criteria

- _What "done" means, observable and testable._

## Decisions and requirements traced

- Decisions: _ids from `docs/architecture/decision-register.md`_
- Open questions for the owner: _none / question (never decide a material conflict inside the task)_

## Ownership (files this task may change)

- _Paths owned by this task._ Anything else (contracts, migrations, other components, infra) → ask the lead.

## Context to read (only these)

- `CLAUDE.md` (auto) · `<component>/CLAUDE.md` (auto when you touch it) · _specific docs/sections_

## Decisions made

- _Decision — reason — who approved (owner / lead)._

## Contract changes

- API: _none / endpoint + compatible? (additive)_
- Events: _none / type + payload fields + consumers informed_
- Migrations: _none / number reserved by the lead_
- Env vars / infrastructure: _none / ..._

## Files changed

_(from `git diff --stat {{BASE}}...HEAD` — summarise, don't paste diffs)_

## Required tests

_Commands the finish gate requires evidence for, besides `pnpm zeo:check` (one backticked command per bullet)._

_While working run only your component's tests; run the full `pnpm zeo:check` once, at the end (it is queued
machine-wide in agent runs)._

- `pnpm --filter <pkg> test`

## Tests run (actual results)

_Commit = the short sha the test ran on (later commits may touch only `docs/handoffs/`). Result starts with `PASS` or
`FAIL`. A `zeo:agents` specialist cannot finish without a PASS row at HEAD for `pnpm zeo:check` + every required test._

| Command                    | Commit    | Result                  |
| -------------------------- | --------- | ----------------------- |
| `pnpm zeo:check`           | _abc1234_ | _PASS — e.g. 812 tests_ |
| `pnpm --filter <pkg> test` | _abc1234_ | _PASS — e.g. 34 passed_ |

## Test changes (justified)

_Every pre-existing test file you modified, renamed or deleted (`node scripts/ci/test-tamper.mjs` lists them), with
the reason. New test files need no entry._

- _none_ / `` `path/to/x.test.ts` `` — _why the assertion changed (decision / contract)_

## Known failures / risks

- _..._

## Dependencies

- Blocked by: _task ids_ · Blocks: _task ids_

## Remaining work / suggestions

1. _..._

## Deployment status

_Not merged · merged into integration branch `<name>` · in batch PR #_ (awaiting owner) · released · verified_

## Next recommended action

_One concrete next step for whoever picks this up._
