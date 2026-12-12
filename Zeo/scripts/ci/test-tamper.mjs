#!/usr/bin/env node
/**
 * ZEO — test-tamper guard. For a branch diff (base...HEAD) list every PRE-EXISTING test file that was modified,
 * renamed or deleted, with the number of removed assertion lines, and fail unless the task handoff lists each path
 * under a "## Test changes (justified)" section. New test files are always fine.
 *
 *   node scripts/ci/test-tamper.mjs [--base origin/main] [--handoff docs/handoffs/ZEO-123.md] [--cwd <repo>]
 *
 * Handoff default: derived from GITHUB_HEAD_REF (CI pull_request, detached HEAD) or else the branch name
 * (`<role>/zeo-123-…` → docs/handoffs/ZEO-123.md). Test paths: zeo.config.json checks.testPathPatterns.
 * Exit 0 = clean or all justified · 1 = unjustified changes (report on stdout) · 2 = usage/git error.
 * Off switch: ZEO_TEST_TAMPER=off skips (wire it into CI as a step: see templates/github-actions/ci.yml).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../dev/zeo-config.mjs';

const log = (s) => process.stdout.write(`${s}\n`);
const logErr = (s) => process.stderr.write(`${s}\n`);

// Which paths are tests: zeo.config.json checks.testPathPatterns (regexes on forward-slash repo paths).
export const TEST_PATTERNS = loadConfig().checks.testPathPatterns.map((r) => new RegExp(r));
export const isTestPath = (p, patterns = TEST_PATTERNS) => patterns.some((re) => re.test(p));
/**
 * Task ID for the handoff lookup (QA finding 3). On a `pull_request` checkout HEAD is detached (branch = "HEAD"),
 * so GITHUB_HEAD_REF (the PR source branch) wins when set. Returns e.g. "ZEO-123" or null.
 */
export function taskIdFrom(branch, env = process.env) {
  for (const ref of [env.GITHUB_HEAD_REF, branch]) {
    const m = String(ref ?? '').match(/([a-z]{2,6})-(\d{1,5})/i);
    if (m) return `${m[1].toUpperCase()}-${m[2]}`;
  }
  return null;
}
const ASSERT_RE =
  /\b(expect|assert)\b|\.(toBe|toEqual|toMatch|toThrow|toHave\w*|rejects|resolves)\b|\b(it|test)\.(skip|todo)\b/;

/** `git diff --name-status -M` lines → [{status, path, from?}] for pre-existing test files only. */
export function touchedTests(nameStatus) {
  const out = [];
  for (const line of nameStatus.split(/\r?\n/).filter(Boolean)) {
    const [st, a, b] = line.split('\t');
    const s = st[0];
    if (s === 'A' || s === 'C') continue; // new files are fine
    if (s === 'R') {
      if (isTestPath(a)) out.push({ status: 'renamed', path: a, to: b, similarity: Number(st.slice(1)) });
    } else if (s === 'M' && isTestPath(a)) out.push({ status: 'modified', path: a });
    else if (s === 'D' && isTestPath(a)) out.push({ status: 'deleted', path: a });
  }
  return out;
}
/** Removed lines that look like assertions in a unified diff for one file. */
export function removedAssertions(diff) {
  return diff
    .split(/\r?\n/)
    .filter((l) => l.startsWith('-') && !l.startsWith('---') && ASSERT_RE.test(l))
    .map((l) => l.slice(1).trim());
}
/** Paths (in backticks or plain bullets) listed under "## Test changes (justified)". */
export function justifiedPaths(md) {
  const lines = (md ?? '').split(/\r?\n/);
  const i = lines.findIndex((l) => /^##\s+Test changes \(justified\)/i.test(l));
  if (i < 0) return new Set();
  const set = new Set();
  for (const l of lines.slice(i + 1)) {
    if (/^#{1,2}\s/.test(l)) break;
    for (const m of l.matchAll(/`([^`]+)`/g)) set.add(m[1].trim());
  }
  return set;
}
export function evaluate(touched, justified) {
  const bad = touched.filter((t) => !justified.has(t.path) && !(t.to && justified.has(t.to)));
  return { ok: bad.length === 0, bad };
}

const git = (cwd, ...a) =>
  execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function main() {
  if (process.env.ZEO_TEST_TAMPER === 'off') return log('test-tamper: skipped (ZEO_TEST_TAMPER=off)');
  const argv = process.argv.slice(2);
  const arg = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
  const cwd = arg('--cwd', process.cwd());
  const base = arg('--base', loadConfig().git.base);
  let nameStatus;
  let branch;
  try {
    nameStatus = git(cwd, 'diff', '--name-status', '-M', `${base}...HEAD`);
    branch = git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
  } catch (e) {
    logErr(`test-tamper: git failed: ${String(e.stderr || e.message).trim()}`);
    process.exit(2);
  }
  const touched = touchedTests(nameStatus);
  if (!touched.length) return log(`test-tamper: OK — no pre-existing test file changed vs ${base}.`);
  const id = taskIdFrom(branch);
  const handoff = arg('--handoff', id ? join('docs', 'handoffs', `${id}.md`) : null);
  const hp = handoff && join(cwd, handoff);
  const md = hp && existsSync(hp) ? readFileSync(hp, 'utf8') : null;
  const res = evaluate(touched, justifiedPaths(md));
  const lines = [`test-tamper: ${touched.length} pre-existing test file(s) changed vs ${base}:`];
  for (const t of touched) {
    let removed = [];
    if (t.status !== 'deleted') {
      try {
        removed = removedAssertions(
          git(cwd, 'diff', '-M', `${base}...HEAD`, '--', t.path, ...(t.to ? [t.to] : [])),
        );
      } catch {
        /* ignore */
      }
    }
    const ok = !res.bad.includes(t);
    lines.push(
      `  ${ok ? 'justified ' : 'UNJUSTIFIED'} ${t.status.padEnd(8)} ${t.path}${t.to ? ` -> ${t.to}` : ''}` +
        (t.status === 'deleted' ? '' : ` (${removed.length} assertion line(s) removed)`),
    );
    for (const r of removed.slice(0, 5)) lines.push(`      - ${r.slice(0, 120)}`);
    if (removed.length > 5) lines.push(`      … ${removed.length - 5} more`);
  }
  log(lines.join('\n'));
  if (res.ok) return log(`test-tamper: OK — every change is justified in ${handoff}.`);
  if (!handoff)
    log(
      `test-tamper: no task ID found (branch "${branch}", GITHUB_HEAD_REF unset) — pass --handoff docs/handoffs/<ID>.md.`,
    );
  log(
    `test-tamper: FAIL — list each path above in ${handoff ?? 'the task handoff'} under "## Test changes (justified)"` +
      ' with the reason (e.g. "- `services/x/src/a.test.ts` — expectation follows the D-12 contract change").',
  );
  process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
