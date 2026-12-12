# CLAUDE.md — ZEO project (not onboarded yet)

This repository uses the **ZEO multi-agent architecture** (`README.md`). It has not been set up for a specific
project yet: the owner should run `claude --agent zeo-onboarding`, which replaces this file with a project-specific
one (from `templates/CLAUDE.template.md`).

Until then these rules apply to every session:

- Settings live in `zeo.config.json`; process in `docs/HANDBOOK.md`; commands in `docs/QUICK_REFERENCE.md`.
- One task = one branch = one worktree = one session (`pnpm zeo:wt new <TASK> <role> "<title>"`). Background
  specialists are launched only by the lead (`pnpm zeo:agents run`).
- Commit locally freely. Push, PRs, merges, workflow runs, releases and deploys need the owner's explicit approval in
  the current session. No force-push, no branch deletion, no discarding others' work.
- Never read, print, copy or commit secrets (`.env*` except `.env.example`, keys, credential stores).
- Nobody but the owner acts on hosted/production data (lead exception in the fast lane: `docs/HANDBOOK.md` §6e).
- Keep `docs/handoffs/<TASK>.md` true to Git; record durable decisions in docs, not in chat.
- `pnpm test:zeo` must stay green when you change `scripts/` or `.claude/hooks/`.
