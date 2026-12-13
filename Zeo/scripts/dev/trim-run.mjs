#!/usr/bin/env node
/**
 * run a (test/build) command, keep the FULL output in a log file, print only what a model needs:
 *   failure lines (deduplicated, capped), the last N lines (summary), the exit code and the log path.
 * Never hides failures: the exit code is propagated unchanged and every failure-looking line is kept (up to the cap,
 * with a count of how many more are in the log).
 *
 *   node scripts/dev/trim-run.mjs [--tail N] [--max-fail N] -- <command …>
 *
 * Logs: <worktree>/.zeo/logs/<timestamp>-<slug>.log (`.zeo/` is git-ignored).
 * Off switch: ZEO_TRIM_OUTPUT=off prints the full output as usual (still exit-code transparent).
 */
import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const FAIL_RE =
  /(\bFAIL(ED|URE|URES)?\b|\bfail(ed|ing|ure)\b|\bERR!|\berror\b|✖|✘|×|\bnot ok\b|AssertionError|Expected|Received|Unhandled|Timeout|ELIFECYCLE|exit code [1-9])/i;
const NOT_FAIL_RE = /\b0 (failed|failures|errors?)\b|\bfail(ed)?:? 0\b|# fail 0/i;

/** Pure: pick the lines to show. */
export function trimOutput(text, { tail = 40, maxFail = 60 } = {}) {
  // eslint-disable-next-line no-control-regex -- strip ANSI colour codes
  const all = text.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/);
  while (all.length && all.at(-1) === '') all.pop();
  const tailStart = Math.max(0, all.length - tail);
  const seen = new Set();
  const fails = [];
  let more = 0;
  all.forEach((l, i) => {
    if (i >= tailStart || !FAIL_RE.test(l) || NOT_FAIL_RE.test(l)) return;
    const key = l.trim();
    if (seen.has(key)) return;
    seen.add(key);
    if (fails.length < maxFail) fails.push(`${String(i + 1).padStart(6)}: ${l}`);
    else more++;
  });
  return { total: all.length, fails, more, tail: all.slice(tailStart), trimmed: all.length > tail };
}

function parse(argv) {
  const o = { tail: 40, maxFail: 60, cmd: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') {
      o.cmd = argv.slice(i + 1);
      break;
    }
    if (argv[i] === '--tail') o.tail = Number(argv[++i]);
    else if (argv[i] === '--max-fail') o.maxFail = Number(argv[++i]);
    else {
      o.cmd = argv.slice(i);
      break;
    }
  }
  return o;
}

async function main() {
  const o = parse(process.argv.slice(2));
  if (!o.cmd.length) {
    process.stderr.write('usage: node scripts/dev/trim-run.mjs [--tail N] [--max-fail N] -- <command …>\n');
    process.exit(64);
  }
  const line = o.cmd.join(' ');
  if (process.env.ZEO_TRIM_OUTPUT === 'off') {
    const c = spawn(line, { shell: true, stdio: 'inherit' });
    c.on('exit', (code) => process.exit(code ?? 1));
    return;
  }
  const dir = join(process.cwd(), '.zeo', 'logs');
  mkdirSync(dir, { recursive: true });
  const slug = line.replace(/[^\w.-]+/g, '-').slice(0, 50);
  const file = join(dir, `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}-${slug}.log`);
  const log = createWriteStream(file);
  let buf = '';
  const c = spawn(line, { shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [c.stdout, c.stderr])
    s.on('data', (d) => {
      log.write(d);
      buf += d;
    });
  c.on('exit', (code, signal) => {
    log.end();
    const r = trimOutput(buf, o);
    const out = [];
    if (r.fails.length) {
      out.push(`--- failure lines (${r.fails.length}${r.more ? `, +${r.more} more in the log` : ''}) ---`);
      out.push(...r.fails);
    }
    out.push(`--- last ${r.tail.length} of ${r.total} lines ---`, ...r.tail);
    out.push(
      `--- exit ${code ?? signal} · full log: ${file}${r.trimmed ? ' (output trimmed by trim-run)' : ''} ---`,
    );
    process.stdout.write(out.join('\n') + '\n');
    process.exit(code ?? 1);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
