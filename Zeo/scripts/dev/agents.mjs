#!/usr/bin/env node
/**
 * `pnpm zeo:agents`: launch, track and recover headless specialist sessions (no AI in any mechanical path).
 *
 *   pnpm zeo:agents status [--json] [--remote] [--all]  RUNNING NOW / WAITING / FINISHED view (--all = full table; +PRs/CI with --remote)
 *   pnpm zeo:agents status --watch [seconds]       same, redrawn every N s (default 30, min 5; min 120 with --remote)
 *   pnpm zeo:agents doctor [--plan] [--json]       inconsistencies (+ proposed recovery plan; performs nothing)
 *   pnpm zeo:agents run <TASK> <role> "<prompt>" [--model m] [--max-budget-usd n] [--permission-mode m] [--dry-run]
 *       [--routine]            Sonnet + small budget (default $3) for routine re-checks / QA rounds
 *       [--no-status-schema]   do not pass --json-schema (status.json stays hand-written by the specialist)
 *       [--no-finish-gate]     run without the Stop-hook finish gate (ZEO_FINISH_GATE=off)
 *       [--no-trim]            do not trim long test output (ZEO_TRIM_OUTPUT=off)
 *       [--no-queue]           heavy commands (wrapped in heavy-lock.mjs) do not queue (ZEO_HEAVY_QUEUE=off)
 *       [--no-caps]            no vitest worker / pnpm concurrency / heap caps (ZEO_AGENT_CAPS=off)
 *       [--over-limit]         start even when agents.maxParallel live runs exist (only with the owner's OK)
 *       starts `claude -p --agent <agent> --output-format json` in the task worktree (<worktree root>/<TASK>),
 *       DETACHED (Windows: WMI Win32_Process.Create, not a child of the caller; macOS/Linux: detached + unref), so it
 *       survives the lead exiting; records the run in the registry; refuses when a live run already owns the task
 *       (atomic lock file) and when agents.maxParallel specialists are already live.
 *
 * Settings: zeo.config.json (roles, maxParallel, routine model/budget, task id pattern).
 * Registry (git-ignored, shared by all worktrees): <main>/.git/<runtime.dirName>/{runs,locks,logs,lead,gate}/
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { capsEnv } from './heavy-lock.mjs';
import {
  CONFIG,
  HERE,
  TASK_EXAMPLE,
  TASK_RE,
  classifyRuns,
  isLive,
  listRuns,
  parallelProblem,
  acquireLock,
  brief,
  checkPermissionMode,
  collect,
  creationTimes,
  diagnose,
  listWorktrees,
  mainRepo,
  nowIso,
  readJson,
  renderStatus,
  rt,
  runLabel,
  sideFile,
  statusJsonSchema,
  structuredStatus,
  writeStatusFile,
  writeJson,
  writeJsonRetry,
} from './agents-lib.mjs';

let out = (s = '') => process.stdout.write(s + '\n');
const die = (msg, code = 1) => {
  process.stderr.write(`zeo:agents: ${msg}\n`);
  process.exit(code);
};
const ROUTINE = CONFIG.agents.routine;
/** role key -> agent name, from zeo.config.json agents.roles. */
const AGENTS = CONFIG.agents.roles;

function parseArgs(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (
        [
          'json',
          'remote',
          'plan',
          'dry-run',
          'all',
          'routine',
          'no-status-schema',
          'no-finish-gate',
          'no-trim',
          'no-queue',
          'no-caps',
          'over-limit',
        ].includes(k)
      )
        opt[k] = true;
      else if (k === 'watch') opt.watch = /^\d+$/.test(argv[i + 1] ?? '') ? Number(argv[++i]) : 30;
      else opt[k] = argv[++i];
    } else pos.push(a);
  }
  return { pos, opt };
}

/** Windows: claude.exe (the npm `claude.cmd` shim cannot be spawned without a shell). ZEO_CLAUDE_BIN overrides (tests). */
function resolveClaude() {
  const override = process.env.ZEO_CLAUDE_BIN;
  if (override) return /\.(m?js|cjs)$/.test(override) ? [process.execPath, override] : [override];
  if (process.platform !== 'win32') {
    for (const dir of (process.env.PATH || '').split(delimiter))
      if (existsSync(join(dir, 'claude'))) return [join(dir, 'claude')];
    die('claude not found on PATH (set ZEO_CLAUDE_BIN)');
  }
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (existsSync(join(dir, 'claude.exe'))) return [join(dir, 'claude.exe')];
    const shim = join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    if (existsSync(join(dir, 'claude.cmd')) && existsSync(shim)) return [shim];
  }
  die('claude.exe not found on PATH (set ZEO_CLAUDE_BIN)');
}

// ---------------- status / doctor ----------------
async function cmdStatus(opt) {
  const t0 = Date.now();
  const snap = await collect({ remote: !!opt.remote });
  if (opt.json) return out(JSON.stringify(snap, null, 2));
  if (!opt.all) {
    for (const l of renderStatus(snap, { color: !process.env.NO_COLOR && !!process.stdout.isTTY })) out(l);
    const issues = diagnose(snap).filter((i) => !i.idle);
    out('');
    out(
      `${issues.length ? `${issues.length} task(s) need attention — pnpm zeo:agents doctor --plan` : 'No inconsistencies.'} (${Date.now() - t0} ms · --all for the full table)`,
    );
    return;
  }
  out(`zeo:agents status — ${snap.tasks.length} task(s) · registry ${snap.runtime}`);
  out('  TASK    STATE          +ahead/-behind  dirty  age    run');
  for (const t of snap.tasks) {
    if (t.missingWorktree && !t.liveRuns.length) continue;
    const st =
      t.status == null
        ? '(no worktree)'
        : t.status.ok
          ? t.status.data.state
          : `status.json ${t.status.problem.split(':')[0]}`;
    const age =
      t.branchAgeH == null
        ? '-'
        : t.branchAgeH < 48
          ? `${t.branchAgeH}h`
          : `${Math.round(t.branchAgeH / 24)}d`;
    out(
      `  ${t.task.padEnd(7)} ${st.padEnd(14)} +${String(t.ahead ?? '?').padEnd(3)}/-${String(t.behind ?? '?').padEnd(9)} ${String(t.dirty ?? '?').padEnd(6)} ${age.padEnd(6)} ${runLabel(t.lastRun)}${t.pr !== undefined ? ` · PR ${t.pr ?? 'none'}` : ''}`,
    );
    if (t.status?.ok && t.status.data.next) out(`          next: ${t.status.data.next.slice(0, 110)}`);
  }
  if (snap.lead)
    out(
      `Last lead snapshot: ${snap.lead.at} (${snap.lead.event}, cwd ${snap.lead.cwd}, branch ${snap.lead.branch})`,
    );
  const issues = diagnose(snap).filter((i) => !i.idle);
  out(
    issues.length
      ? `${issues.length} task(s) need attention — pnpm zeo:agents doctor --plan`
      : 'No inconsistencies.',
  );
  out(`(${Date.now() - t0} ms; local facts only${opt.remote ? ' + gh' : ', add --remote for PRs/CI'})`);
}

/** redraw `status` until Ctrl+C. Read-only; --remote polls GitHub, so it gets a longer minimum interval. */
async function cmdWatch(opt) {
  if (opt.json) die('--watch cannot be combined with --json');
  const secs = Math.max(opt.watch, opt.remote ? 120 : 5);
  for (;;) {
    const lines = [];
    const real = out;
    out = (l) => lines.push(l);
    try {
      await cmdStatus(opt);
    } catch (e) {
      lines.push(`status failed: ${e.message}`);
    } finally {
      out = real;
    }
    process.stdout.write('\x1b[2J\x1b[H'); // clear only after the new snapshot is ready (no flicker)
    out(`${new Date().toLocaleTimeString()} · refresh every ${secs}s · Ctrl+C to stop`);
    for (const l of lines) out(l);
    await new Promise((r) => setTimeout(r, secs * 1000));
  }
}

async function cmdDoctor(opt) {
  const snap = await collect({ remote: !!opt.remote });
  const issues = diagnose(snap);
  if (opt.json) return out(JSON.stringify(issues, null, 2));
  if (!issues.length) return out('zeo:agents doctor — no inconsistencies.');
  out(`zeo:agents doctor — ${issues.length} task(s) (read-only; nothing was changed)`);
  for (const i of issues) {
    out(`  ${i.task}`);
    for (const m of i.issues) out(`    - ${m}`);
    if (opt.plan) out(`    plan: ${i.plan}`);
  }
  if (opt.plan)
    out(
      'Recovery never grants approvals: push / PR / merge / release still need the owner in this session.',
    );
}

// ---------------- run (launcher) ----------------
/** Start a process outside the caller's process tree/job (survives the lead's terminal closing). argv[0] = binary. */
function launchDetached(argv, cwd) {
  if (process.platform !== 'win32') {
    // macOS/Linux: a detached session leader with no inherited stdio survives the parent terminal closing.
    const child = spawn(argv[0], argv.slice(1), { cwd, detached: true, stdio: 'ignore' });
    child.unref();
    if (!child.pid) throw new Error('spawn failed');
    return { pid: child.pid, created: null };
  }
  const cmdLine = argv.map((a) => `"${a}"`).join(' ');
  const ps = `$ErrorActionPreference='Stop'
$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$env:ZEO_CMD; CurrentDirectory=$env:ZEO_CWD; ProcessStartupInformation=$si}
if ($r.ReturnValue -ne 0) { Write-Output "ERR $($r.ReturnValue)"; exit 1 }
$p = Get-CimInstance Win32_Process -Filter "ProcessId=$($r.ProcessId)"
Write-Output ("{0} {1}" -f $r.ProcessId, $p.CreationDate.ToUniversalTime().ToString('o'))`;
  const res = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ZEO_CMD: cmdLine, ZEO_CWD: cwd },
  }).trim();
  const [pid, created] = res.split(' ');
  if (!/^\d+$/.test(pid)) throw new Error(res);
  return { pid: Number(pid), created };
}

function cmdRun(pos, opt) {
  const [task, role, ...rest] = pos;
  const prompt = rest.join(' ').trim();
  if (!task || !TASK_RE.test(task)) die(`usage: zeo:agents run <TASK> <role> "<prompt>" (TASK like ${TASK_EXAMPLE})`);
  const agent = AGENTS[role] ?? (Object.values(AGENTS).includes(role) ? role : null);
  if (!agent) die(`role must be one of ${Object.keys(AGENTS).join(', ')}`);
  if (!prompt) die('prompt required');
  const permErr = checkPermissionMode(opt['permission-mode']);
  if (permErr) die(permErr, 2);
  // ZEO_TEST_WORKTREE: test-only override (lets the test suite exercise the launcher without creating worktrees).
  const wt = process.env.ZEO_TEST_WORKTREE
    ? { path: process.env.ZEO_TEST_WORKTREE, branch: '(test)' }
    : listWorktrees(mainRepo()).find(
        (w) => w.path.toUpperCase().endsWith(`\\${task.toUpperCase()}`) || w.path.endsWith(`/${task}`),
      );
  if (!wt) die(`no worktree for ${task} (pnpm zeo:wt new ${task} ${role} "title")`);
  // Memory guard: at most agents.maxParallel live specialist runs at once (other tasks; this task has its own lock).
  const live = classifyRuns(listRuns()).filter((r) => isLive(r) && r.task !== task).length;
  const tooMany = parallelProblem(live);
  if (tooMany && !opt['over-limit']) die(tooMany, 4);

  const claude = resolveClaude();
  const runId = `${task}-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}-${randomBytes(2).toString('hex')}`;
  const sessionId = randomUUID();
  const args = ['-p', '--agent', agent, '--output-format', 'json', '--session-id', sessionId];
  // --routine = Sonnet + small budget unless given explicitly.
  const model = opt.model ?? (opt.routine ? ROUTINE.model : undefined);
  const budget = opt['max-budget-usd'] ?? (opt.routine ? ROUTINE.budgetUsd : undefined);
  if (model) args.push('--model', model);
  if (budget) args.push('--max-budget-usd', String(budget));
  // the run's final answer is the validated status object (supervisor writes status.json from it).
  const statusSchema = !opt['no-status-schema'] && process.env.ZEO_AGENTS_STATUS_SCHEMA !== 'off';
  if (statusSchema) args.push('--json-schema', JSON.stringify(statusJsonSchema(task)));
  if (opt['permission-mode']) args.push('--permission-mode', opt['permission-mode']);
  const logs = rt('logs');
  const lead = readJson(join(rt('lead'), 'current.json'));
  const rec = {
    schema: 1,
    runId,
    task,
    role,
    agent,
    worktree: wt.path,
    branch: wt.branch,
    sessionId,
    leadSession: lead?.sessionId ?? null,
    startedAt: nowIso(),
    command: { bin: claude, args },
    statusSchema,
    // Non-secret switches read by the hooks (finish gate, trimmed output); set only for this claude process.
    env: {
      ZEO_AGENT_RUN: '1',
      ZEO_TASK: task,
      ZEO_AGENT_ROLE: role,
      ZEO_FINISH_GATE: opt['no-finish-gate'] ? 'off' : 'on',
      ZEO_TRIM_OUTPUT: opt['no-trim'] ? 'off' : 'on',
      // heavy-command queue + resource caps (scripts/dev/heavy-lock.mjs). The caps are also set here so a
      // scoped `pnpm --filter … test` is capped too; NODE_OPTIONS is applied only by heavy-lock (never to claude).
      ZEO_HEAVY_QUEUE: opt['no-queue'] ? 'off' : 'on',
      ZEO_AGENT_CAPS: opt['no-caps'] ? 'off' : 'on',
      ...(opt['no-caps'] ? {} : capsEnv()),
    },
    promptFile: join(logs, `${runId}.prompt.txt`),
    logs: { out: join(logs, `${runId}.out.json`), err: join(logs, `${runId}.err.log`) },
    supervisor: null,
    claude: null,
    endedAt: null,
    exitCode: null,
    result: null,
  };
  if (opt['dry-run']) return out(JSON.stringify(rec, null, 2));

  // L1: the run record exists BEFORE the lock, so a competing launcher always finds a live ("starting") owner.
  const runFile = join(rt('runs'), `${runId}.json`);
  writeFileSync(
    rec.promptFile,
    prompt + (statusSchema ? statusPromptSuffix(task) : '') + (opt['no-trim'] ? '' : TRIM_PROMPT_SUFFIX),
  );
  writeJson(runFile, rec);
  let lockFile;
  try {
    const got = acquireLock(task, runId);
    lockFile = got.file;
    if (got.replaced) out(`  stale lock from run ${got.replaced.runId} (${got.replaced.status}) replaced`);
  } catch (e) {
    rmSync(runFile, { force: true });
    rmSync(rec.promptFile, { force: true });
    if (e.code === 'LOCKED') die(e.message, 3);
    throw e;
  }
  try {
    const self = join(HERE, 'agents.mjs');
    rec.supervisor = launchDetached([process.execPath, self, '_supervise', runFile], wt.path);
  } catch (e) {
    rmSync(lockFile, { force: true });
    rec.endedAt = nowIso();
    rec.exitCode = -1;
    rec.launchError = String(e.message || e).slice(0, 300);
    writeJson(runFile, rec);
    die(`launch failed: ${rec.launchError}`);
  }
  // M2: the launcher is the only writer of <runId>.json; the supervisor writes only <runId>.claude.json.
  writeJson(runFile, rec);
  out(`started ${runId} — ${agent} in ${wt.path} (detached supervisor pid ${rec.supervisor.pid})`);
  out(`  session ${sessionId} · result ${rec.logs.out}`);
  out('  track: pnpm zeo:agents status   (the run survives this terminal / lead session closing)');
}

// ---------------- supervisor (internal; runs detached) ----------------
function cmdSupervise(runFile) {
  const rec = readJson(runFile);
  if (!rec) process.exit(2);
  const prompt = readFileSync(rec.promptFile, 'utf8');
  const [bin, ...pre] = rec.command.bin;
  const o = openSync(rec.logs.out, 'w');
  const e = openSync(rec.logs.err, 'w');
  const child = spawn(bin, [...pre, ...rec.command.args, prompt], {
    cwd: rec.worktree,
    env: { ...process.env, ...(rec.env ?? {}) },
    stdio: ['ignore', o, e],
    windowsHide: true,
  });
  // Sole writer of the sidecar: keep its state in memory and rewrite it whole (no read-merge-write across processes).
  const side = sideFile(runFile);
  const state = {};
  const update = (patch) => writeJsonRetry(side, Object.assign(state, patch));
  child.on('error', (err) => {
    update({ endedAt: nowIso(), exitCode: -1, launchError: String(err.message).slice(0, 300) });
    release(rec);
    process.exit(1);
  });
  if (child.pid) {
    const t = creationTimes([child.pid]);
    update({ claude: { pid: child.pid, created: t?.get(child.pid) ?? null } });
  }
  child.on('exit', (code, signal) => {
    closeSync(o);
    closeSync(e);
    let result = null;
    let statusPatch = {};
    try {
      const j = JSON.parse(readFileSync(rec.logs.out, 'utf8'));
      if (rec.statusSchema) statusPatch = applyStructuredStatus(rec, j);
      result = {
        subtype: j.subtype ?? null,
        isError: !!j.is_error,
        costUsd: j.total_cost_usd ?? null,
        turns: j.num_turns ?? null,
        durationMs: j.duration_ms ?? null,
        sessionId: j.session_id ?? null,
      };
    } catch {
      /* no result JSON = interrupted */
    }
    if (rec.statusSchema && !statusPatch.statusOutput)
      statusPatch = { statusOutput: 'absent', statusProblem: 'no result JSON (run interrupted)' };
    update({ endedAt: nowIso(), exitCode: code ?? null, signal: signal ?? null, result, ...statusPatch });
    release(rec);
  });
}
/**
 * write docs/handoffs/<TASK>.status.json from a valid `structured_output`; otherwise keep the old file and
 * report status-invalid. Never commits (ownership: the specialist commits its work + handoff; the lead commits the
 * final status file — see MULTI_AGENT_HANDBOOK "Validated status").
 */
export function applyStructuredStatus(rec, resultJson) {
  const s = structuredStatus(resultJson, rec.task, {
    worktree: rec.worktree,
    // QA finding 1: only a status.json written during this run counts (2 s slack for coarse file-system clocks).
    since: Date.parse(rec.startedAt) - 2000 || undefined,
  });
  if (s.outcome !== 'written') return { statusOutput: s.outcome, statusProblem: s.problem };
  // record where the status came from and what was coerced (visible in the run sidecar / status --json).
  const meta = { statusSource: s.source, ...(s.coerced.length ? { statusCoerced: s.coerced } : {}) };
  try {
    return { statusOutput: 'written', statusFile: writeStatusFile(rec.worktree, rec.task, s.data), ...meta };
  } catch (err) {
    return { statusOutput: 'invalid', statusProblem: String(err.message).slice(0, 200) };
  }
}
function statusPromptSuffix(task) {
  return `

(zeo:agents) This run uses structured output: your FINAL answer must be the ${task} status object (same
fields as docs/handoffs/${task}.status.json; owner decisions only as "requested"). The supervisor validates it and
writes docs/handoffs/${task}.status.json for the lead to commit. Keep updating status.json at milestones as before
(crash recovery). Commit your work and the handoff (with test evidence for HEAD) before finishing.`;
}
const TRIM_PROMPT_SUFFIX = `

(zeo:agents) Long test/build output costs tokens: run long commands through the trimmer, e.g.
\`node scripts/dev/trim-run.mjs -- pnpm zeo:check\` — it prints failure lines + the last 40 lines + the exit code and
keeps the full log under .zeo/logs/ (read it when you need more). It never hides a failing exit code.`;
function release(rec) {
  try {
    const file = join(rt('locks'), `${rec.task}.lock`);
    const lock = readJson(file);
    if (lock?.runId === rec.runId) rmSync(file, { force: true });
  } catch {
    /* a leftover lock is detected as stale and replaced by the next launch */
  }
}

// ---------------- main ----------------
const { pos, opt } = parseArgs(process.argv.slice(2));
const cmd = pos.shift() || 'status';
if (process.env.ZEO_AGENTS_IMPORT === '1') {
  /* imported by tests: no command */
} else if (cmd === 'status') await (opt.watch ? cmdWatch(opt) : cmdStatus(opt));
else if (cmd === 'doctor') await cmdDoctor(opt);
else if (cmd === 'run') cmdRun(pos, opt);
else if (cmd === '_supervise') cmdSupervise(pos[0]);
else if (cmd === 'brief') out(brief(await collect()).join('\n'));
else
  die('commands: status [--json] [--remote] [--watch [s]] · doctor [--plan] · run <TASK> <role> "<prompt>"');
