#!/usr/bin/env node
/**
 * machine-wide queue + resource caps for HEAVY commands in agent runs.
 *
 *   node scripts/dev/heavy-lock.mjs <label> -- <command> [args...]
 *
 * Wrap every HEAVY command in package.json with it (e.g. `"zeo:check": "node scripts/dev/heavy-lock.mjs check -- pnpm run check:run"`).
 * Caps come from zeo.config.json checks.heavyCaps. Behaviour:
 *   - Owner / CI / any shell WITHOUT ZEO_AGENT_RUN=1: runs the command unchanged (no queue, no caps).
 *   - Agent run (ZEO_AGENT_RUN=1, set by `pnpm zeo:agents run` for the claude process only):
 *       1. caps: VITEST_MAX_WORKERS (default 2), pnpm_config_workspace_concurrency (default 2) and
 *          NODE_OPTIONS --max-old-space-size (default 3072 MB) unless already set; ZEO_AGENT_CAPS=off disables;
 *       2. queue: waits for ONE machine-wide lock, so only one agent check/sandbox test runs at a time.
 *          ZEO_HEAVY_QUEUE=off disables; ZEO_HEAVY_LOCK_WAIT_MIN (default 30; 0 = fail fast) bounds the wait.
 *
 * The lock is an OS-released handle, a listening named pipe (Windows) / abstract socket
 * (Linux) whose name is derived from <git-common-dir>/zeo-runtime. Only one process can listen on it; the OS
 * frees it when the holder exits, crashes or is killed — no stale locks. The owner file and a wait log live in
 * <git-common-dir>/zeo-runtime/locks/ (heavy.owner.json, heavy-waits.jsonl). Nested heavy commands inside a
 * held lock (ZEO_HEAVY_LOCK_HELD=1) pass straight through.
 *
 * Known limits: the command runs through a shell, so pass SIMPLE arguments only (no spaces/metacharacters);
 * a force-kill of this process (taskkill /F of only its PID) frees the lock but can leave the shell child running;
 * VITEST_MAX_WORKERS applies per vitest process (with workspace concurrency 2, up to 2x2 workers can run).
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG, readJson, rt, runtimeDir, writeJson } from './agents-lib.mjs';

const err = (m) => process.stderr.write(`${m}\n`);
export const DEFAULT_CAPS = { workers: 2, concurrency: 2, heapMb: 3072, ...(CONFIG.checks.heavyCaps ?? {}) };
/** Caps the launcher puts in the claude process env (so scoped `pnpm --filter … test` is capped too). */
export const capsEnv = () => ({
  VITEST_MAX_WORKERS: String(DEFAULT_CAPS.workers),
  pnpm_config_workspace_concurrency: String(DEFAULT_CAPS.concurrency),
});
const on = (v) => v !== 'off' && v !== '0';

export const isAgentRun = (env = process.env) => env.ZEO_AGENT_RUN === '1';
export const shouldQueue = (env = process.env) =>
  isAgentRun(env) && on(env.ZEO_HEAVY_QUEUE ?? 'on') && env.ZEO_HEAVY_LOCK_HELD !== '1';

/** Env additions for an agent run's heavy command (never overrides an explicit value). Empty for owner runs. */
export function agentCaps(env = process.env) {
  if (!isAgentRun(env) || !on(env.ZEO_AGENT_CAPS ?? 'on')) return {};
  const add = {};
  if (!env.VITEST_MAX_WORKERS) add.VITEST_MAX_WORKERS = String(DEFAULT_CAPS.workers);
  if (!env.pnpm_config_workspace_concurrency)
    add.pnpm_config_workspace_concurrency = String(DEFAULT_CAPS.concurrency);
  const heap = Number(env.ZEO_AGENT_HEAP_MB ?? DEFAULT_CAPS.heapMb);
  const node = env.NODE_OPTIONS ?? '';
  if (heap > 0 && !/--max-old-space-size/.test(node))
    add.NODE_OPTIONS = `${node} --max-old-space-size=${heap}`.trim();
  return add;
}

/** OS-released lock address for this repository (one per git-common-dir, i.e. shared by all its worktrees). */
export function lockAddress(rtDir = runtimeDir(), platform = process.platform) {
  const h = createHash('sha1')
    .update(platform === 'win32' ? rtDir.toLowerCase() : rtDir)
    .digest('hex')
    .slice(0, 12);
  if (platform === 'win32') return `\\\\.\\pipe\\zeo-heavy-${h}`;
  if (platform === 'linux') return `\0zeo-heavy-${h}`; // abstract namespace: no file, freed by the kernel
  return join(tmpdir(), `zeo-heavy-${h}.sock`);
}

function listenOnce(addr) {
  return new Promise((resolve, reject) => {
    const srv = createServer((s) => s.destroy());
    srv.once('error', reject);
    srv.listen(addr, () => resolve(srv));
  });
}
/** macOS/BSD only: a socket file left by a crashed holder refuses connections — remove it. */
function clearStaleSocketFile(addr) {
  return new Promise((resolve) => {
    if (addr.startsWith('\0') || addr.startsWith('\\\\.\\pipe\\') || !existsSync(addr)) return resolve(false);
    const c = createConnection(addr);
    c.once('connect', () => (c.destroy(), resolve(false)));
    c.once('error', () => {
      try {
        unlinkSync(addr);
      } catch {
        /* raced */
      }
      resolve(true);
    });
  });
}

/**
 * Wait for the machine-wide lock. Resolves {server, waitedMs}; rejects with code 'TIMEOUT' after waitMin minutes
 * (0 = fail fast). `say` gets one "waiting for …" line (and nothing more) while blocked.
 */
export async function acquireHeavy({ label, task, waitMin = 30, pollMs = 3000, say = () => {} } = {}) {
  const addr = lockAddress();
  const ownerFile = join(rt('locks'), 'heavy.owner.json');
  const t0 = Date.now();
  let told = false;
  for (;;) {
    try {
      const server = await listenOnce(addr);
      writeJson(ownerFile, {
        task: task ?? null,
        label,
        worktree: process.cwd(),
        pid: process.pid,
        since: new Date().toISOString(),
      });
      return { server, waitedMs: Date.now() - t0, ownerFile, pid: process.pid };
    } catch (e) {
      if (e.code !== 'EADDRINUSE' && e.code !== 'EACCES') throw e;
      if (await clearStaleSocketFile(addr)) continue;
      const o = readJson(ownerFile);
      const who = o
        ? `${o.task ?? o.worktree}'s ${o.label} (pid ${o.pid}, since ${o.since})`
        : 'another agent run';
      if (waitMin <= 0)
        throw Object.assign(new Error(`heavy-command lock held by ${who} (fail fast)`), { code: 'TIMEOUT' });
      if (Date.now() - t0 > waitMin * 60_000)
        throw Object.assign(new Error(`timed out after ${waitMin} min waiting for ${who}`), {
          code: 'TIMEOUT',
        });
      if (!told) {
        say(
          `[zeo:queue] waiting for ${who}… (one agent check/sandbox test at a time; ZEO_HEAVY_QUEUE=off disables)`,
        );
        told = true;
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
}
export function releaseHeavy(h) {
  if (!h) return;
  try {
    if (readJson(h.ownerFile)?.pid === h.pid) rmSync(h.ownerFile, { force: true }); // still ours while listening
  } catch {
    /* best effort */
  }
  h.server.close();
}

function logWait(entry) {
  try {
    appendFileSync(join(rt('locks'), 'heavy-waits.jsonl'), JSON.stringify(entry) + '\n');
  } catch {
    /* measurement only */
  }
}

function run(cmd, env) {
  return new Promise((resolve) => {
    // shell: true so `pnpm` resolves to pnpm.cmd on Windows; the args come from package.json.
    const child = spawn(cmd.join(' '), { stdio: 'inherit', shell: true, env, windowsHide: true });
    const fwd = (sig) => child.kill(sig);
    process.on('SIGINT', fwd);
    process.on('SIGTERM', fwd);
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    child.on('error', () => resolve(127));
  });
}

async function main(argv) {
  const sep = argv.indexOf('--');
  const label = (sep > 0 ? argv.slice(0, sep).join(' ') : 'heavy command') || 'heavy command';
  const cmd = sep >= 0 ? argv.slice(sep + 1) : [];
  if (!cmd.length) {
    err('usage: node scripts/dev/heavy-lock.mjs <label> -- <command> [args...]');
    return 2;
  }
  const env = { ...process.env, ...agentCaps() };
  if (!shouldQueue()) return run(cmd, env);
  const waitMin = Number(process.env.ZEO_HEAVY_LOCK_WAIT_MIN ?? 30);
  const task = process.env.ZEO_TASK ?? null;
  let h;
  try {
    h = await acquireHeavy({ label, task, waitMin, say: (m) => err(m) });
  } catch (e) {
    if (e.code !== 'TIMEOUT') throw e;
    err(`[zeo:queue] ${e.message}. Set ZEO_HEAVY_LOCK_WAIT_MIN to wait longer.`);
    logWait({ task, label, outcome: 'timeout', at: new Date().toISOString() });
    return 75;
  }
  if (h.waitedMs > 1000) err(`[zeo:queue] lock acquired after ${Math.round(h.waitedMs / 1000)} s`);
  const t1 = Date.now();
  try {
    const code = await run(cmd, { ...env, ZEO_HEAVY_LOCK_HELD: '1' });
    logWait({
      task,
      label,
      waitedMs: h.waitedMs,
      heldMs: Date.now() - t1,
      exit: code,
      at: new Date().toISOString(),
    });
    return code;
  } finally {
    releaseHeavy(h);
  }
}

const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
if (process.argv[1] && norm(fileURLToPath(import.meta.url)) === norm(process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      err(`[zeo:queue] ${e.message}`);
      process.exit(1);
    },
  );
}
// Re-exported for tests (read the owner file the same way the waiter does).
export const _ownerFile = () => join(rt('locks'), 'heavy.owner.json');
export const _readOwner = () =>
  existsSync(_ownerFile()) ? JSON.parse(readFileSync(_ownerFile(), 'utf8')) : null;
