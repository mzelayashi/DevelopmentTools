# CLAUDE.md — {{PROJECT_NAME}} (read by every session)

{{ONE_PARAGRAPH: what the product does, for whom, current stage (pre-launch / live with customers).}}

Settings: `zeo.config.json`. Decisions: `docs/architecture/decision-register.md`. Roadmap: `docs/product/roadmap.md`.
Lead / new session: `docs/project/LEAD_HANDOFF.md`. Process: `docs/HANDBOOK.md` · commands: `docs/QUICK_REFERENCE.md`.
Launch sessions only from the main checkout or from a task worktree (`{{WORKTREE_ROOT}}\<TASK>`).

## Components

| Component     | Folder         | Owner role (agent)          | Purpose                      |
| ------------- | -------------- | --------------------------- | ---------------------------- |
| {{component}} | `{{folder}}/`  | `{{role}}` (`{{agent}}`)    | {{purpose}}                  |

Each component may have its own `CLAUDE.md` (loaded when you work there): ownership, APIs, tests, gaps.

## Ownership and contracts

- A specialist changes only the paths its task handoff lists under "Ownership".
- **Contracts** change only under a lead-architect plan naming producers and consumers: {{CONTRACT_LIST, e.g. API
  specs, event schemas, database migrations, auth, env vars, infrastructure, shared UI components}}. Prefer additive
  changes; version breaking ones.
- IDs that parallel work could collide on (migration numbers, decision ids) are reserved by the lead up front;
  `node scripts/ci/check-ids.mjs` fails on duplicates.

## Security (non-negotiable)

- Never print, copy or commit secrets (`.env*` except `.env.example`, keys, tokens). The frontend gets only public
  configuration.
- Authorization is server-side. {{PROJECT_SECURITY_RULES}}
- Hosted/production data: only the owner — and, in the fast lane only, the lead with marked synthetic data
  (`{{TEST_DATA_MARKER}}`), cleaned up afterwards, every write logged in `docs/progress-log.md`.
- Read-only references (never modify): {{READ_ONLY_PATHS or "none"}}.
- Always careful (independent QA in every mode): {{ALWAYS_CAREFUL_AREAS}}.

## Commands

```bash
pnpm zeo:check                                  # the one check that must pass (queued + capped in agent runs)
{{COMPONENT_TEST_COMMANDS}}
pnpm zeo:wt new {{PREFIX}}123 <role> "title"    # new task worktree (own branch)
pnpm zeo:agents run {{PREFIX}}123 <role> "Read docs/handoffs/{{PREFIX}}123.md and continue."   # background specialist
pnpm zeo:agents status [--watch]                # RUNNING NOW / WAITING / FINISHED
pnpm zeo:try                                    # owner: switch the main checkout to a pending version and back
```

## Git, PRs and releases

- Work on a branch (`{{BRANCH_PATTERN}}`), never on main. One task = one branch = one worktree = one session.
- Commit locally freely. `git push`, PRs, merges, workflow runs and releases need **owner approval** (permission
  prompts enforce this). No force-push, no branch deletion, no discarding others' work.
- **Release train:** finished tasks merge into the integration branch; one PR to main per batch ({{CADENCE}}, or when
  the owner says "ship it"). Releases go only through the pipeline — never deploy by hand.
- **Delivery mode:** "fast lane" or "careful" (current mode in `docs/project/LEAD_HANDOFF.md`).

## Context discipline

Start from this file + the component `CLAUDE.md` + the task handoff; search for symbols instead of reading whole trees;
delegate broad research to a subagent; record durable decisions in docs, not in chat. Keep `docs/handoffs/<TASK>.md`
true to Git and update it before compaction or hand-over.
