/**
 * ZEO — shared helpers for `pnpm zeo:agents` and the Claude Code hooks (no dependencies, no network, no AI).
 * Project values (task id pattern, base branch, runtime dir name, max parallel runs) come from zeo.config.json.
 *
 *  - runtime registry: <git-common-dir>/<runtime.dirName>/ (git-ignored by location, shared by every worktree)
 *  - liveness: PID exists AND its Windows CreationDate equals the recorded one (PID reuse/reboot safe; unknown = alive).
 *    On macOS/Linux creation times are not checked (best effort: a live PID counts as "running?").
 *  - task status file: docs/handoffs/<TASK>.status.json, validated here (missing/malformed is flagged, never "done")
 *  - aggregator: per task worktree facts derived from Git + status.json + registry (read-only)
 */
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './zeo-config.mjs';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const CONFIG = loadConfig({ from: HERE });
export const TASK_RE = CONFIG.taskRe;
export const TASK_EXAMPLE = `${CONFIG.tasks.prefix || 'ZEO-'}123`;
export const BASE = CONFIG.git.base;
export const MAX_PARALLEL = CONFIG.agents.maxParallel;
/** null when another run may start; otherwise the refusal text. `live` = number of live specialist runs. */
export function parallelProblem(live, max = MAX_PARALLEL) {
  if (live < max) return null;
  return `${live} specialist run(s) are already live (agents.maxParallel = ${max} in zeo.config.json). Wait for one to finish (pnpm zeo:agents status), or pass --over-limit if the owner agreed.`;
}
/** `zeo:agents run --permission-mode`: allow-list. bypassPermissions/dontAsk would remove every prompt in a detached run. */
export const PERMISSION_MODES = ['default', 'acceptEdits', 'auto', 'plan'];
export function checkPermissionMode(m) {
  if (m === undefined) return null;
  if (PERMISSION_MODES.includes(m)) return null;
  if (m === 'bypassPermissions' || m === 'dontAsk')
    return `--permission-mode ${m} is refused: a detached specialist must keep the permission rules and prompts (allowed: ${PERMISSION_MODES.join(', ')})`;
  return `--permission-mode must be one of ${PERMISSION_MODES.join(', ')} (got ${JSON.stringify(m)})`;
}

// ---------- git / paths ----------
export function gitSync(cwd, ...args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}
export function git(cwd, ...args) {
  return new Promise((res) =>
    execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }, (err, out) =>
      res(err ? null : out.trim()),
    ),
  );
}
/** Main repository root (works from the main checkout and from any worktree). */
export function mainRepo(from = HERE) {
  const common = gitSync(from, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  return common ? dirname(resolve(common)) : resolve(from, '..', '..');
}
export function runtimeDir(from = HERE) {
  if (process.env.ZEO_RUNTIME_DIR) return process.env.ZEO_RUNTIME_DIR;
  const common = gitSync(from, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  return join(common ? resolve(common) : join(mainRepo(from), '.git'), CONFIG.runtime.dirName || 'zeo-runtime');
}
export function rt(sub = '', from = HERE) {
  const d = join(runtimeDir(from), sub);
  mkdirSync(d, { recursive: true });
  return d;
}

// ---------- small JSON helpers ----------
export function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}
/** Atomic-enough write: temp file + rename (NTFS rename replaces). */
export function writeJson(p, obj) {
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  renameSync(tmp, p);
}
/** writeJson with one retry after 250 ms (Windows EPERM/EBUSY while another process reads the target). */
export function writeJsonRetry(p, obj) {
  try {
    writeJson(p, obj);
    return true;
  } catch {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    try {
      writeJson(p, obj);
      return true;
    } catch {
      return false;
    }
  }
}
export const nowIso = () => new Date().toISOString();

// ---------- liveness ----------
function pidExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}
/** Map pid -> ISO creation time (UTC) via one CIM query; null on failure. */
export function creationTimes(pids) {
  if (!pids.length || process.platform !== 'win32') return pids.length ? null : new Map();
  const filter = pids.map((p) => `ProcessId=${Number(p)}`).join(' OR ');
  try {
    const out = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.CreationDate.ToUniversalTime().ToString('o') }`,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const m = new Map();
    if (!out.trim()) return null; // every queried PID existed a moment ago: empty output = failed query
    for (const line of out.split(/\r?\n/).filter(Boolean)) {
      const [pid, t] = line.trim().split(' ');
      m.set(Number(pid), t);
    }
    return m;
  } catch {
    return null;
  }
}
/**
 * procs: [{pid, created}] -> Map(pid -> 'alive' | 'dead' | 'unknown').
 * dead only when the PID is gone or the PID now belongs to a process created at a different time (reuse/reboot).
 */
export function liveness(procs) {
  const res = new Map();
  const check = [];
  for (const p of procs) {
    if (!p || !p.pid) continue;
    if (!pidExists(p.pid)) res.set(p.pid, 'dead');
    else if (!p.created) res.set(p.pid, 'unknown');
    else check.push(p);
  }
  if (check.length) {
    const times = creationTimes(check.map((p) => p.pid));
    for (const p of check) {
      if (!times) res.set(p.pid, 'unknown');
      // Not listed by CIM: dead only if the PID is really gone now; otherwise unknown (fail safe = alive).
      else if (!times.has(p.pid)) res.set(p.pid, pidExists(p.pid) ? 'unknown' : 'dead');
      else
        res.set(
          p.pid,
          Math.abs(Date.parse(times.get(p.pid)) - Date.parse(p.created)) <= 1000 ? 'alive' : 'dead',
        );
    }
  }
  return res;
}

// ---------- run records ----------
/**
 * Two files per run, each with exactly one writer (no read-merge-write between processes):
 *   runs/<runId>.json         the launcher (record, supervisor pid; later launchers only add supersededBy)
 *   runs/<runId>.claude.json  the supervisor (claude pid + creation time, then endedAt/exitCode/result)
 */
export const SIDE = '.claude.json';
export const sideFile = (runFile) => runFile.replace(/\.json$/, SIDE);
export function readRun(file) {
  const rec = readJson(file);
  if (!rec) return null;
  const side = readJson(sideFile(file));
  return side ? { ...rec, ...side } : rec;
}
export function listRuns(from = HERE) {
  const dir = join(runtimeDir(from), 'runs');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json') && !f.endsWith(SIDE))
    .map((f) => readRun(join(dir, f)))
    .filter(Boolean)
    .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
}
/** Set of session ids that appear in a live process command line (`--session-id <uuid>`); null when unknown. */
export function sessionsAlive(ids) {
  const safe = ids.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  if (!safe.length) return new Set();
  if (process.platform !== 'win32') {
    // macOS/Linux (best effort): scan every process command line once.
    try {
      const out = execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return new Set(safe.filter((id) => out.includes(id)));
    } catch {
      return null;
    }
  }
  try {
    const out = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$ids=$env:ZEO_IDS -split ','; Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%--session-id%'" | ForEach-Object { $c=$_.CommandLine; foreach($i in $ids){ if($c -like "*$i*"){ $i } } }`,
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 8000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, ZEO_IDS: safe.join(',') },
      },
    );
    return new Set(
      out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean),
    );
  } catch {
    return null;
  }
}
/** Classify runs; liveness of all open runs is checked with a single CIM query. */
export function classifyRuns(runs) {
  const open = runs.filter((r) => !r.endedAt && !r.supersededBy);
  const live = liveness(open.flatMap((r) => [r.supervisor, r.claude]).filter(Boolean));
  for (const r of runs) {
    if (r.endedAt) {
      r.status =
        r.result && !r.result.isError && r.exitCode === 0 ? 'finished' : r.result ? 'failed' : 'interrupted';
      // a run launched with --json-schema whose final status object was missing/invalid.
      if (r.status === 'finished' && ['invalid', 'absent'].includes(r.statusOutput))
        r.status = 'status-invalid';
      continue;
    }
    if (r.supersededBy) {
      r.status = 'crashed';
      continue;
    }
    const s = [r.supervisor, r.claude].filter((p) => p && p.pid).map((p) => live.get(p.pid));
    if (s.includes('alive')) r.status = 'running';
    else if (s.includes('unknown')) r.status = 'running?';
    else if (!s.length && Date.now() - Date.parse(r.startedAt) < 60_000) r.status = 'starting';
    else r.status = 'crashed';
  }
  // Last check before calling a run crashed: is a process with its --session-id still alive (e.g. the supervisor was
  // killed without /T, or claude's pid was never recorded)? Then it is running, and doctor must not relaunch.
  const dead = runs.filter((r) => r.status === 'crashed' && !r.supersededBy && r.sessionId);
  if (dead.length) {
    const alive = sessionsAlive(dead.map((r) => r.sessionId));
    for (const r of dead) {
      if (alive === null) r.status = 'running?';
      else if (alive.has(r.sessionId)) r.status = 'running';
    }
  }
  return runs;
}
export const isLive = (r) => ['running', 'running?', 'starting'].includes(r.status);

/** Lock without a run record younger than this is treated as live (its launcher is between steps). */
export const LOCK_GRACE_MS = 60_000;
/**
 * Atomic per-task lock. The caller writes its run record BEFORE calling this, so a competing launcher always finds
 * the owner record. Throws {code:'LOCKED'} when a live run (or a young record-less lock) owns the task.
 * Returns {file, replaced: null | {runId, status}}.
 */
export function acquireLock(task, runId) {
  const locks = rt('locks');
  const file = join(locks, `${task}.lock`);
  const body = JSON.stringify({ task, runId, at: nowIso(), by: process.pid });
  const locked = (msg) => Object.assign(new Error(msg), { code: 'LOCKED' });
  try {
    writeFileSync(file, body, { flag: 'wx' });
    return { file, replaced: null };
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const lock = readJson(file);
  const runs = classifyRuns(listRuns());
  const owner = lock && runs.find((r) => r.runId === lock.runId);
  if (owner && isLive(owner))
    throw locked(
      `${task} already has a live run ${owner.runId} (${owner.status}); refusing to start a duplicate specialist.`,
    );
  if (!owner) {
    const at = Date.parse(lock?.at ?? '');
    // Unreadable lock (being written) or a young lock with no record yet: assume its launcher is still working.
    if (!lock || Number.isNaN(at) || Date.now() - at < LOCK_GRACE_MS)
      throw locked(`${task} lock is held by a launch in progress (${lock?.runId ?? 'unknown'}); refusing.`);
  }
  // Stale: move it aside under a unique name, then claim with an exclusive create (a racing launcher loses here).
  try {
    renameSync(file, join(locks, `${task}.stale-${Date.now()}-${randomBytes(3).toString('hex')}.lock`));
  } catch {
    /* someone else moved it */
  }
  try {
    writeFileSync(file, body, { flag: 'wx' });
  } catch {
    throw locked(`${task} lock was taken concurrently; refusing.`);
  }
  // Earlier crashed runs of this task are now history: mark them so doctor stops reporting them (nothing deleted).
  for (const r of runs.filter((x) => x.task === task && x.status === 'crashed' && !x.supersededBy)) {
    const f = join(rt('runs'), `${r.runId}.json`);
    const raw = readJson(f);
    if (raw) writeJson(f, { ...raw, supersededBy: runId });
  }
  return { file, replaced: { runId: lock?.runId ?? '?', status: owner?.status ?? 'no record' } };
}

// ---------- task status file ----------
export const STATES = [
  'assigned',
  'in_progress',
  'blocked',
  'ready_for_qa',
  'qa_findings',
  'ready_for_pr',
  'done',
];
export const QA_STATES = ['none', 'requested', 'findings', 'passed'];
const KEYS = [
  'schema',
  'task',
  'role',
  'state',
  'milestones',
  'blockers',
  'lastTest',
  'qa',
  'ownerDecisions',
  'next',
  'updated',
];
const isStr = (v) => typeof v === 'string' && v.length > 0;
const isStrArr = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Returns a list of problems (empty = valid). Never infers anything from a broken file. */
export function validateStatus(s, task) {
  const e = [];
  if (!s || typeof s !== 'object' || Array.isArray(s)) return ['not a JSON object'];
  for (const k of Object.keys(s))
    if (!KEYS.includes(k))
      e.push(
        /approv|grant/i.test(k)
          ? `"${k}": approvals are never recorded here (ask the owner)`
          : `unknown key "${k}"`,
      );
  if (s.schema !== 1) e.push('schema must be 1');
  if (!isStr(s.task) || !TASK_RE.test(s.task)) e.push(`task must look like ${TASK_EXAMPLE}`);
  else if (task && s.task !== task) e.push(`task is ${s.task}, expected ${task}`);
  if (!isStr(s.role)) e.push('role required');
  if (!STATES.includes(s.state)) e.push(`state must be one of ${STATES.join('|')}`);
  if (!s.milestones || !isStrArr(s.milestones.done) || !isStrArr(s.milestones.remaining))
    e.push('milestones {done[], remaining[]} required');
  if (!isStrArr(s.blockers)) e.push('blockers must be a string array');
  if (s.lastTest !== null && !(s.lastTest && isStr(s.lastTest.cmd) && isStr(s.lastTest.result)))
    e.push('lastTest must be null or {cmd, result[, commit, at]}');
  if (!s.qa || !QA_STATES.includes(s.qa.state)) e.push(`qa.state must be one of ${QA_STATES.join('|')}`);
  if (
    !Array.isArray(s.ownerDecisions) ||
    !s.ownerDecisions.every((d) => d && isStr(d.question) && d.status === 'requested')
  )
    e.push('ownerDecisions: [{question, status:"requested", ref?}] — only requests, never grants');
  if (typeof s.next !== 'string') e.push('next required');
  if (!isStr(s.updated) || Number.isNaN(Date.parse(s.updated))) e.push('updated must be an ISO date');
  return e;
}
export function readStatus(worktree, task) {
  const p = join(worktree, 'docs', 'handoffs', `${task}.status.json`);
  if (!existsSync(p)) return { ok: false, problem: 'missing', file: p };
  let s;
  try {
    s = JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return { ok: false, problem: 'malformed JSON', file: p };
  }
  const errs = validateStatus(s, task);
  return errs.length
    ? { ok: false, problem: `invalid: ${errs.join('; ')}`, file: p, data: s }
    : { ok: true, data: s, file: p };
}

// ---------- aggregator ----------
export function listWorktrees(repo) {
  const out = gitSync(repo, 'worktree', 'list', '--porcelain');
  const wts = [];
  let cur = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) wts.push((cur = { path: resolve(line.slice(9)) }));
    else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace('refs/heads/', '');
    else if (cur && line === 'detached') cur.branch = '(detached)';
  }
  return wts;
}
const ageH = (sec) => (sec ? Math.round((Date.now() / 1000 - sec) / 3600) : null);

/** Collect everything the lead needs. Local only unless remote=true (then `gh`). */
export async function collect({ remote = false } = {}) {
  const repo = mainRepo();
  const runs = classifyRuns(listRuns());
  const lockDir = join(runtimeDir(), 'locks');
  const tasks = [];
  const wts = listWorktrees(repo).filter((w) => TASK_RE.test(basename(w.path)));
  await Promise.all(
    wts.map(async (w) => {
      const task = basename(w.path);
      const [log, behind, porcelain, headSha] = await Promise.all([
        git(w.path, 'log', '--format=%ct\t%s', `${BASE}..HEAD`),
        git(w.path, 'rev-list', '--count', `HEAD..${BASE}`),
        git(w.path, 'status', '--porcelain'),
        git(w.path, 'rev-parse', 'HEAD'),
      ]);
      const logLines = (log || '').split(/\r?\n/).filter(Boolean);
      const times = logLines.map((l) => Number(l.split('\t')[0]));
      const meta = readJson(join(w.path, '.zeo', 'worktree.json'));
      tasks.push({
        task,
        path: w.path,
        branch: w.branch,
        headSha,
        role: meta?.role ?? null,
        ahead: log === null ? null : times.length,
        behind: behind === null ? null : Number(behind),
        branchAgeH: ageH(times.at(-1)),
        lastCommitAgeH: ageH(times[0]),
        lastCommitAt: times[0] ? new Date(times[0] * 1000).toISOString() : null,
        lastCommitSubject: logLines[0]?.split('\t').slice(1).join('\t') || null,
        title: handoffTitle(w.path, task),
        dirty: porcelain === null ? null : porcelain.split(/\r?\n/).filter(Boolean).length,
        dirtyOnlyStatus:
          !!porcelain &&
          porcelain
            .split(/\r?\n/)
            .filter(Boolean)
            .every((l) => l.slice(3).trim() === `docs/handoffs/${task}.status.json`),
        status: readStatus(w.path, task),
      });
    }),
  );
  const byTask = new Map(tasks.map((t) => [t.task, t]));
  for (const r of runs) {
    if (!byTask.has(r.task))
      byTask.set(r.task, { task: r.task, path: null, missingWorktree: true, status: null });
    const t = byTask.get(r.task);
    (t.runs ||= []).push(r);
  }
  for (const t of byTask.values()) {
    t.lastRun = t.runs?.at(-1) ?? null;
    t.liveRuns = (t.runs || []).filter(isLive);
    const lock = readJson(join(lockDir, `${t.task}.lock`));
    t.lock = lock ? { ...lock, stale: !t.liveRuns.some((r) => r.runId === lock.runId) } : null;
  }
  if (remote) await addRemote(byTask);
  return {
    repo,
    runtime: runtimeDir(),
    lead: readJson(join(runtimeDir(), 'lead', 'snapshot.json')),
    tasks: [...byTask.values()].sort((a, b) => a.task.localeCompare(b.task, 'en', { numeric: true })),
  };
}
async function addRemote(byTask) {
  const out = await new Promise((res) =>
    execFile(
      'gh',
      [
        'pr',
        'list',
        '--state',
        'open',
        '--json',
        'number,headRefName,isDraft,statusCheckRollup',
        '--limit',
        '100',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 },
      (err, o) => res(err ? null : o),
    ),
  );
  const prs = out ? JSON.parse(out) : null;
  for (const t of byTask.values()) {
    if (!prs) {
      t.pr = 'unknown (gh failed)';
      continue;
    }
    const pr = prs.find((p) => p.headRefName === t.branch);
    if (!pr) {
      t.pr = null;
      continue;
    }
    const checks = pr.statusCheckRollup || [];
    const ci = checks.some((c) => ['FAILURE', 'ERROR', 'CANCELLED'].includes(c.conclusion || c.state))
      ? 'failing'
      : checks.some((c) => !(c.conclusion || c.state) || c.status === 'IN_PROGRESS' || c.status === 'QUEUED')
        ? 'pending'
        : checks.length
          ? 'green'
          : 'none';
    t.pr = `#${pr.number}${pr.isDraft ? ' draft' : ''} CI ${ci}`;
  }
}

// ---------- doctor ----------
/** Inconsistencies + a proposed (never executed) recovery plan per task. */
export function diagnose(snap) {
  const out = [];
  for (const t of snap.tasks) {
    const issues = [];
    let plan = null;
    const s = t.status;
    const st = s?.ok ? s.data.state : null;
    const r = t.lastRun;
    if (t.missingWorktree) {
      if (t.liveRuns.length) issues.push('live run but the worktree is gone');
      else continue; // historical runs of removed worktrees are not a problem
    }
    if (s && !s.ok) {
      issues.push(`status.json ${s.problem.slice(0, 160)}`);
      plan ||= 'read the handoff + git log, then have the owner fix status.json (do not assume progress)';
    }
    if (r?.status === 'crashed') {
      issues.push(`run ${r.runId} crashed (process gone, no exit record)`);
      plan ||= `start a fresh specialist: pnpm zeo:agents run ${t.task} ${r.role} "Read docs/handoffs/${t.task}.md and its status.json, check git status, continue."`;
    }
    if (r?.status === 'status-invalid' || (r?.status === 'failed' && r.statusOutput === 'invalid')) {
      issues.push(
        `run ${r.runId} status-invalid: ${String(r.statusProblem ?? 'no status object').slice(0, 160)}`,
      );
      plan ||= `status.json was NOT updated by the run; read the handoff + git log of ${t.task}, then have the owner (or a --routine run) write a valid status`;
    }
    if (r?.status === 'interrupted' || r?.status === 'failed') {
      issues.push(
        `last run ${r.runId} ${r.status} (exit ${r.exitCode}${r.result?.subtype ? `, ${r.result.subtype}` : ''})`,
      );
      plan ||= `read ${r.logs?.out ?? 'the run log'}; then re-run ${t.task} or ask the owner`;
    }
    if (t.lock?.stale) {
      issues.push(`stale lock (run ${t.lock.runId} is not live)`);
      plan ||= `next \`pnpm zeo:agents run ${t.task} …\` replaces it automatically`;
    }
    const staleOld = (t.runs || []).filter((x) => x !== r && x.status === 'crashed' && !x.supersededBy);
    if (staleOld.length)
      issues.push(
        `${staleOld.length} older stale run record(s) (dead, no exit record): ${staleOld.map((x) => x.runId).join(', ')}`,
      );
    if (t.liveRuns.length > 1) issues.push(`${t.liveRuns.length} live runs for one task`);
    if (!t.liveRuns.length && t.dirty > 0 && t.dirtyOnlyStatus && r?.statusOutput === 'written') {
      issues.push(`status.json written by the supervisor of ${r.runId}, not committed yet`);
      plan ||= `lead: review and commit it — git -C ${t.path} commit -m "${t.task}: status" -- docs/handoffs/${t.task}.status.json`;
    } else if (!t.liveRuns.length && t.dirty > 0) {
      issues.push(`${t.dirty} uncommitted file(s) and no live owner`);
      plan ||= `work is preserved in ${t.path}; let a fresh ${t.role ?? 'owner'} session review and commit it — never discard`;
    }
    if (st === 'done' && t.ahead > 0)
      issues.push(
        `status says done but the branch has commits not in ${BASE} (squash-merged? check --remote)`,
      );
    if (st === 'in_progress' && !t.liveRuns.length && t.lastCommitAgeH !== null && t.lastCommitAgeH > 24)
      issues.push(`in_progress, no live run, last commit ${t.lastCommitAgeH}h ago`);
    if (t.behind > 20) issues.push(`behind ${BASE} by ${t.behind}`);
    if (t.branchAgeH > 48) issues.push(`branch age ${Math.round(t.branchAgeH / 24)}d`);
    if (s?.ok && s.data.lastTest?.commit && t.headSha && !t.headSha.startsWith(s.data.lastTest.commit))
      issues.push('last test evidence is for an older commit');
    if (isIdle(t) && s && !s.ok && s.problem === 'missing') {
      out.push({
        task: t.task,
        idle: true,
        issues: ['idle worktree without status.json (created before status files, or merged)'],
        plan: `nothing unmerged; candidate for pnpm zeo:wt remove ${t.task} (owner's call)`,
      });
      continue;
    }
    if (issues.length) out.push({ task: t.task, issues, plan: plan || 'review; no automatic action' });
  }
  return out;
}

// ---------- brief text (used by the lead SessionStart hook) ----------
export function runLabel(r) {
  if (!r) return 'no runs';
  const cost = r.result?.costUsd != null ? ` $${r.result.costUsd.toFixed(2)}` : '';
  const exit = r.exitCode != null ? ` exit ${r.exitCode}` : '';
  return `${r.status}${exit}${cost}`;
}
const isIdle = (t) =>
  !t.missingWorktree &&
  t.ahead === 0 &&
  t.dirty === 0 &&
  !t.liveRuns.length &&
  !['crashed', 'interrupted'].includes(t.lastRun?.status);
export function brief(snap, max = 12) {
  const all = snap.tasks.filter((t) => !t.missingWorktree || t.liveRuns.length);
  const idle = all.filter(isIdle);
  const rows = all.filter((t) => !isIdle(t));
  const lines = [];
  if (idle.length)
    lines.push(`  idle (no unmerged commits, clean, no run): ${idle.map((t) => t.task).join(' ')}`);
  for (const t of rows.slice(0, max)) {
    const st =
      t.status == null
        ? ''
        : t.status.ok
          ? t.status.data.state
          : `status.json ${t.status.problem.split(':')[0]}`;
    lines.push(
      `  ${t.task.padEnd(7)} ${String(st).padEnd(14)} +${t.ahead ?? '?'}/-${t.behind ?? '?'} dirty ${t.dirty ?? '?'} · run: ${runLabel(t.lastRun)}`,
    );
  }
  if (rows.length > max) lines.push(`  … ${rows.length - max} more (pnpm zeo:agents status)`);
  return lines;
}

// ---------- validated status output (`claude -p --json-schema`) ----------
/**
 * JSON Schema handed to `claude -p --json-schema`, generated from the same constants as validateStatus (one source).
 * validateStatus stays the authority: the supervisor re-validates `structured_output` before writing anything.
 */
export function statusJsonSchema(task) {
  const str = { type: 'string', minLength: 1 };
  const strArr = { type: 'array', items: { type: 'string' } };
  const props = {
    schema: { const: 1 },
    task: task ? { const: task } : { type: 'string', pattern: TASK_RE.source },
    role: str,
    state: { enum: STATES },
    milestones: {
      type: 'object',
      properties: { done: strArr, remaining: strArr },
      required: ['done', 'remaining'],
      additionalProperties: false,
    },
    blockers: strArr,
    lastTest: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          properties: { cmd: str, result: str, commit: { type: 'string' }, at: { type: 'string' } },
          required: ['cmd', 'result'],
          additionalProperties: false,
        },
      ],
    },
    qa: {
      type: 'object',
      properties: { state: { enum: QA_STATES } },
      required: ['state'],
    },
    ownerDecisions: {
      type: 'array',
      items: {
        type: 'object',
        properties: { question: str, status: { const: 'requested' }, ref: { type: 'string' } },
        required: ['question', 'status'],
        additionalProperties: false,
      },
    },
    next: { type: 'string' },
    updated: { type: 'string', minLength: 10 },
  };
  if (Object.keys(props).join() !== KEYS.join()) throw new Error('statusJsonSchema out of sync with KEYS');
  return {
    type: 'object',
    properties: props,
    required: [...KEYS],
    additionalProperties: false,
  };
}
/**
 * coerce the known harmless aliases specialists produce (seen in real runs) before validating. Never invents
 * data, never turns a grant into a request and never accepts an unknown state: anything not listed here stays as-is
 * and validateStatus decides. Returns {data, coerced[]} (coerced = human-readable notes, empty when unchanged).
 */
export function normalizeStatus(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { data: raw, coerced: [] };
  const s = structuredClone(raw);
  const coerced = [];
  const rename = (o, from, to, where) => {
    if (o && typeof o === 'object' && from in o && !(to in o)) {
      o[to] = o[from];
      delete o[from];
      coerced.push(`${where}${from}→${to}`);
    }
  };
  rename(s, 'status', 'state', '');
  if (typeof s.state === 'string') {
    const st = s.state
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, '_');
    if (st !== s.state && STATES.includes(st)) {
      coerced.push(`state "${s.state}"→"${st}"`);
      s.state = st;
    }
  }
  if (typeof s.qa === 'string') {
    coerced.push('qa "x"→{state:"x"}');
    s.qa = { state: s.qa };
  }
  if (s.qa && typeof s.qa.state === 'string' && s.qa.state !== s.qa.state.toLowerCase())
    s.qa.state = s.qa.state.toLowerCase();
  if (typeof s.blockers === 'string') {
    coerced.push('blockers string→[]');
    s.blockers = s.blockers ? [s.blockers] : [];
  }
  if (s.lastTest && typeof s.lastTest === 'object') {
    rename(s.lastTest, 'command', 'cmd', 'lastTest.');
    rename(s.lastTest, 'sha', 'commit', 'lastTest.');
    if (typeof s.lastTest.result === 'number') s.lastTest.result = `exit ${s.lastTest.result}`;
  }
  if (Array.isArray(s.ownerDecisions))
    for (const [i, d] of s.ownerDecisions.entries()) {
      if (typeof d === 'string') {
        s.ownerDecisions[i] = { question: d, status: 'requested' };
        coerced.push(`ownerDecisions[${i}] string→{question,status:"requested"}`);
        continue;
      }
      rename(d, 'state', 'status', `ownerDecisions[${i}].`);
      rename(d, 'pointer', 'ref', `ownerDecisions[${i}].`);
      rename(d, 'decision', 'question', `ownerDecisions[${i}].`);
    }
  if (s.schema === '1') s.schema = 1;
  return { data: s, coerced };
}
/** The last fenced ```json block (or a bare JSON object answer) of the final text that looks like a status object. */
export function statusFromText(text) {
  if (typeof text !== 'string' || !text.includes('"schema"')) return null;
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n\s*```/g)].map((m) => m[1]);
  if (!blocks.length && text.trim().startsWith('{')) blocks.push(text.trim());
  for (const b of blocks.reverse()) {
    try {
      const o = JSON.parse(b);
      if (o && typeof o === 'object' && 'schema' in o && 'task' in o) return o;
    } catch {
      /* next block */
    }
  }
  return null;
}
/**
 * Interpret a `claude -p --output-format json` result. Sources, in order:
 *   1. `structured_output` (the --json-schema tool; needs `StructuredOutput` in the agent's tools: allowlist)
 *   2. the final answer text (last ```json status block)
 *   3. the specialist's own docs/handoffs/<TASK>.status.json (when `worktree` is given)
 * Each candidate is normalised (normalizeStatus) and then validated by validateStatus. Returns
 *   {outcome:'written', data, source, coerced}   a valid status (caller writes status.json)
 *   {outcome:'invalid', problem, source}         the best candidate fails validateStatus (nothing written)
 *   {outcome:'absent', problem}                  no candidate at all (error result, interrupted run, no file)
 */
export function structuredStatus(resultJson, task, { worktree, since } = {}) {
  const check = (raw, source) => {
    const { data, coerced } = normalizeStatus(raw);
    const errs = validateStatus(data, task);
    return errs.length
      ? { outcome: 'invalid', problem: `${source}: ${errs.join('; ')}`.slice(0, 300), source }
      : { outcome: 'written', data, source, coerced };
  };
  const so = resultJson?.structured_output;
  let soInvalid = null;
  if (so !== undefined && so !== null) {
    let r;
    if (typeof so !== 'string') r = check(so, 'structured_output');
    else
      try {
        r = check(JSON.parse(so), 'structured_output');
      } catch {
        r = { outcome: 'invalid', problem: 'structured_output is not JSON', source: 'structured_output' };
      }
    if (r.outcome === 'written') return r;
    soInvalid = r; // QA finding 4: still try a fresh status-file below, else report this
  }
  const fromText = soInvalid ? null : statusFromText(resultJson?.result);
  const t = fromText ? check(fromText, 'result-text') : null;
  if (t?.outcome === 'written') return t;
  if (worktree) {
    const p = join(worktree, 'docs', 'handoffs', `${task}.status.json`);
    if (existsSync(p)) {
      // QA finding 1: a status.json left over from an earlier run is not this run's status.
      let fresh = true;
      if (since !== undefined) {
        try {
          fresh = statSync(p).mtimeMs >= since;
        } catch {
          fresh = false;
        }
      }
      if (!fresh) {
        if (soInvalid) return soInvalid;
        if (t) return t;
        return {
          outcome: 'absent',
          problem: 'status.json not updated by this run (older than the run start)',
        };
      }
      let raw;
      try {
        raw = JSON.parse(readFileSync(p, 'utf8'));
      } catch {
        raw = undefined;
      }
      const f = raw === undefined ? null : check(raw, 'status-file');
      if (f?.outcome === 'written') return f;
      if (soInvalid) return soInvalid;
      if (!t)
        return f ?? { outcome: 'invalid', problem: 'status-file: malformed JSON', source: 'status-file' };
    }
  }
  if (soInvalid) return soInvalid;
  if (t) return t;
  return {
    outcome: 'absent',
    problem: `no structured_output in the result${resultJson?.subtype ? ` (subtype ${resultJson.subtype})` : ''}`,
  };
}
/** Write the validated status into the task worktree (uncommitted: the lead commits it). Returns the file path. */
export function writeStatusFile(worktree, task, data) {
  const p = join(worktree, 'docs', 'handoffs', `${task}.status.json`);
  const text = formatJsonWithPrettier(p, JSON.stringify(data, null, 2) + '\n');
  if (!writeTextRetry(p, text)) throw new Error(`could not write ${p}`);
  return p;
}
/**
 * QA finding 4: format like `pnpm check` does (prettier collapses short arrays), so committing the
 * supervisor-written status.json never breaks the format gate. Uses the repo's prettier with the config that applies
 * to the target path (--stdin-filepath). Best effort: if prettier is unavailable or fails, the plain JSON is kept.
 */
export function formatJsonWithPrettier(filePath, json) {
  try {
    const bin = join(
      dirname(createRequire(import.meta.url).resolve('prettier/package.json')),
      'bin',
      'prettier.cjs',
    );
    return execFileSync(process.execPath, [bin, '--stdin-filepath', filePath], {
      input: json,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 20000,
      windowsHide: true,
    });
  } catch {
    return json;
  }
}
function writeTextRetry(p, text) {
  const once = () => {
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, p);
  };
  try {
    once();
    return true;
  } catch {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    try {
      once();
      return true;
    } catch {
      return false;
    }
  }
}

// ---------- readable status (running / waiting / finished) ----------
/** First heading of docs/handoffs/<TASK>.md without the "" prefix; null when absent. */
export function handoffTitle(worktree, task) {
  try {
    const m = readFileSync(join(worktree, 'docs', 'handoffs', `${task}.md`), 'utf8').match(/^#\s+(.+)$/m);
    return m ? m[1].replace(new RegExp(`^${task}\\s*[—–:-]\\s*`), '').trim() : null;
  } catch {
    return null;
  }
}

/** 95 -> "1h35m", 59 minutes -> "59m", under a minute -> "<1m". */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '?';
  const m = Math.floor(ms / 60_000);
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h${String(m % 60).padStart(2, '0')}m` : `${Math.round(h / 24)}d`;
}
export const formatAgo = (ms) => (formatDuration(ms) === '<1m' ? 'just now' : `${formatDuration(ms)} ago`);

const oneLine = (x, n = 90) => {
  const t = String(x ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
/** One tool_use block -> short text. Tool name + command/path only; never contents. */
export function describeToolUse(b) {
  const i = b.input ?? {};
  const path = i.file_path ?? i.path ?? i.notebook_path;
  switch (b.name) {
    case 'Bash':
      return `running  ${oneLine(i.command)}`;
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return `editing  ${oneLine(path)}`;
    case 'Read':
      return `reading  ${oneLine(path)}`;
    case 'Grep':
    case 'Glob':
      return `searching  ${oneLine(i.pattern)}`;
    case 'Agent':
    case 'Task':
      return `delegating  ${oneLine(i.description)}`;
    default:
      return oneLine(b.name);
  }
}
/**
 * Latest action from Claude Code transcript JSONL text: {text, at(ms|null)} or null. Malformed lines are skipped.
 * Last assistant entry decides: tool_use -> described; only thinking -> "thinking…"; text -> "writing".
 */
export function parseTranscriptTail(text) {
  const lines = String(text).split(/\r?\n/);
  for (let k = lines.length - 1; k >= 0; k--) {
    let e;
    try {
      e = JSON.parse(lines[k]);
    } catch {
      continue;
    }
    if (e?.type !== 'assistant' || !Array.isArray(e.message?.content)) continue;
    const c = e.message.content;
    const tool = [...c].reverse().find((b) => b?.type === 'tool_use');
    const at = Date.parse(e.timestamp) || null;
    if (tool) return { text: describeToolUse(tool), at };
    if (c.some((b) => b?.type === 'thinking')) return { text: 'thinking…', at };
    if (c.some((b) => b?.type === 'text')) return { text: 'writing', at };
  }
  return null;
}
/** Claude Code stores transcripts in ~/.claude/projects/<cwd with non-alphanumerics -> '-'>/<session>.jsonl. */
export const projectSlug = (cwd) => String(cwd).replace(/[^a-zA-Z0-9]/g, '-');
/** Reads only the last 256 KB. Returns null when missing/unreadable. */
export function readLastAction(run, home = process.env.ZEO_CLAUDE_HOME || join(homedir(), '.claude')) {
  if (!run?.sessionId || !run.worktree) return null;
  try {
    const f = join(home, 'projects', projectSlug(run.worktree), `${run.sessionId}.jsonl`);
    const size = statSync(f).size;
    const len = Math.min(size, 262144);
    const fd = openSync(f, 'r');
    try {
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      const r = parseTranscriptTail(buf.toString('utf8'));
      return r && { ...r, at: r.at ?? statSync(f).mtimeMs };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
export const runModel = (r) => {
  const a = r?.command?.args ?? [];
  const i = a.indexOf('--model');
  return i >= 0 ? a[i + 1] : 'default';
};
/** running = live run; waiting = commits ahead, no live run; finished = nothing ahead, no live run. */
export function groupTasks(tasks) {
  const g = { running: [], waiting: [], finished: [] };
  for (const t of tasks) {
    if (t.liveRuns?.length) g.running.push(t);
    else if (t.missingWorktree) continue;
    else if (t.ahead === 0 && !t.dirty) g.finished.push(t);
    else g.waiting.push(t);
  }
  g.finished.sort((a, b) => (a.branchAgeH ?? 1e9) - (b.branchAgeH ?? 1e9));
  return g;
}
const ageLabel = (h) => (h == null ? '-' : h < 48 ? `${h}h` : `${Math.round(h / 24)}d`);
/** Human lines for the compact view. `now` injectable for tests; readAction injectable. */
export function renderStatus(snap, { now = Date.now(), readAction = readLastAction, color = false } = {}) {
  const g = groupTasks(snap.tasks);
  const c = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const L = [];
  L.push(
    c(
      '1',
      `zeo:agents — ${g.running.length} running · ${g.waiting.length} waiting · ${g.finished.length} finished`,
    ),
  );
  L.push('', c('1;32', 'RUNNING NOW'));
  if (!g.running.length) L.push('  (no live runs)');
  for (const t of g.running) {
    const r = t.liveRuns.at(-1);
    const start = Date.parse(r.startedAt);
    L.push(
      `  ${t.task}  ${r.agent ?? r.role ?? '?'} · ${runModel(r)}${t.title ? ` · ${oneLine(t.title, 60)}` : ''}`,
      `    started ${Number.isFinite(start) ? new Date(start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '?'} · running ${formatDuration(now - start)}` +
        (t.lastCommitAt
          ? ` · last commit ${formatAgo(now - Date.parse(t.lastCommitAt))}: ${oneLine(t.lastCommitSubject, 60)}`
          : ' · no commits yet'),
    );
    const a = readAction(r);
    L.push(`    now: ${a ? `${a.text}${a.at ? `  (${formatAgo(now - a.at)})` : ''}` : '(no activity log)'}`);
  }
  L.push('', c('1;33', 'WAITING ON THE LEAD / OWNER'));
  if (!g.waiting.length) L.push('  (nothing)');
  for (const t of g.waiting) {
    const st = t.status == null ? '-' : t.status.ok ? t.status.data.state : 'status.json?';
    L.push(
      `  ${t.task.padEnd(7)} ${st.padEnd(14)} +${t.ahead ?? '?'}${t.dirty ? ` dirty ${t.dirty}` : ''} · ${oneLine(t.title ?? t.lastCommitSubject ?? '', 50)} · ${ageLabel(t.lastCommitAgeH ?? t.branchAgeH)}`,
    );
  }
  L.push('', c('1;36', `FINISHED (${g.finished.length})`));
  const names = g.finished.map((t) => `${t.task} ✓`);
  for (let i = 0; i < names.length; i += 8) L.push(`  ${names.slice(i, i + 8).join(' · ')}`);
  return L;
}
