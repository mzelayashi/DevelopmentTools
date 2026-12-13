# Owner guide — how to work with your ZEO lead

You are the **owner**: you decide what gets built and when it ships. You talk to one agent, the **lead**
(`claude --agent lead-architect`, started from your main project folder). The lead plans, starts specialist agents in
the background, checks their work and prepares releases. Nothing reaches your live product without your OK.

## Starting

- **First time in a project:** `claude --agent zeo-onboarding`. It asks about your project and writes the setup. Then
  start the lead.
- **Every day:** `claude --agent lead-architect`. The lead first tells you what is running, waiting, finished or
  broken. You don't need to explain where you left off.
- **Can I close the window?** Yes. Background specialists keep working. Start a new lead later; it picks up from the
  files.

## What to say (plain words work)

| You say                        | The lead…                                                                                                                                                                          |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **"status"**                   | shows what is running now (and what each specialist is doing at this moment), what waits for you, what is done                                                                     |
| **"fast lane"**                | switches to speed: no separate QA agents (specialists still must prove their own tests pass), one quick combined check, ship, then the lead checks the live product with test data |
| **"careful"**                  | switches to safety: every task gets an independent reviewer, full checks before shipping, you check the live product                                                               |
| **"what mode are we in?"**     | tells you the current mode (it is written down in `docs/project/LEAD_HANDOFF.md`)                                                                                                  |
| **"ship it"**                  | opens the release pull request now instead of waiting for the weekly one                                                                                                           |
| "build <feature>"              | makes a plan, shows it to you, then splits it into tasks and starts specialists                                                                                                    |
| "what do you need from me?"    | lists the questions and approvals waiting for you                                                                                                                                  |
| "scan tickets" (if configured) | summarises new tickets and asks you, per ticket: build, change, decline or ask the reporter                                                                                        |

## The two modes in one minute

- **Fast lane** — fastest and cheapest. Good before you have real customers. Some areas are **always careful**
  anyway (by default: database changes, personal data and login, payments, infrastructure) because their mistakes
  cannot be cleanly undone; the lead tells you when it switches a task for that reason.
- **Careful** — slower, more tokens, more checking. Use it once real customers rely on the product, or for anything
  you want double-checked. Also say "test locally first" if you want to try changes yourself before they ship.

## The release train

Finished tasks are collected on an **integration branch** instead of each going live separately. Once a week (or when
you say "ship it") the lead opens **one** pull request with the whole batch. CI (the automated test system) runs once
for the batch, which saves a lot of CI minutes. You can try the batch before it ships: `pnpm zeo:try` and pick it from
the list; it tells you the exact command to go back.

## What always needs your OK

The lead asks you (and Claude Code shows a confirmation prompt) before: pushing code to the shared repository,
opening or merging a pull request, running a release or deployment, and adding anything that costs money. An earlier
"yes" in another session does not count — approvals are never carried over.

## What never happens

Agents never read or print your passwords or keys, never force-overwrite history, never delete branches or unsaved
work, never touch your live product's real customer data. In the fast lane only the lead may use clearly marked test
data (e.g. `[ZEO-TEST]` accounts) on the live product to verify a release, and cleans it up afterwards.

## If CI suddenly fails in seconds

Jobs that fail in 1–3 seconds without running any step mean your CI minutes or budget ran out, not broken code. Check
your Git host's billing page (usage, budgets, payment method). For a repository owned by your personal account the
personal plan applies; for an organisation, the organisation's.

## Keys and passwords

Never paste keys into the chat. Put them in your secret manager and tell the lead only the secret's name; agents are
blocked from your secrets file on purpose.

## Changing leads

A long lead session gets slower and starts missing details. At the end of a train the lead tells you when to start a
fresh one and gives you the exact command; nothing is lost because everything lives in Git.

## Memory and your computer

Each background specialist uses memory while it runs tests. By default at most **3** run at once
(`agents.maxParallel` in `zeo.config.json`); lower it to 2 on a 16 GB machine. Heavy test runs from agents already
queue one at a time.
