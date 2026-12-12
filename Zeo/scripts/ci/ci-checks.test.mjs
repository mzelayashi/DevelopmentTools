/**
 * ZEO — tests for scripts/ci/check-ids.mjs and scripts/ci/test-tamper.mjs (positive + negative).
 * Run: `node --test scripts/ci/ci-checks.test.mjs`. Temp git repos only; no network.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as ids from './check-ids.mjs';
import * as tamper from './test-tamper.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const tmps = [];
after(() => tmps.forEach((d) => rmSync(d, { recursive: true, force: true })));
function repo(files) {
  const d = mkdtempSync(join(tmpdir(), 'zeo-ci-'));
  tmps.push(d);
  put(d, files);
  return d;
}
function put(d, files) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(d, p)), { recursive: true });
    writeFileSync(join(d, p), c);
  }
}
const g = (d, ...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' });
// GITHUB_HEAD_REF is removed so the tests behave the same locally and on a CI pull_request run.
const { GITHUB_HEAD_REF: _ignored, ZEO_CONFIG: _cfg, ...baseEnv } = process.env;
const node = (script, d, ...a) => nodeEnv({}, script, d, ...a);
const nodeEnv = (env, script, d, ...a) =>
  spawnSync(process.execPath, [join(HERE, script), '--cwd', d, ...a], {
    encoding: 'utf8',
    env: { ...baseEnv, ...env },
  });

describe('check-ids', () => {
  const SOURCES = [
    { name: 'migrations', type: 'files', dir: 'db/migrations', pattern: '^(\\d{4})_.*\\.sql$' },
    {
      name: 'decision register',
      type: 'markdown-table',
      file: 'docs/architecture/decision-register.md',
      idPattern: '^[A-Z]-\\d+$',
    },
    { name: 'features', type: 'json', file: 'docs/features.json', path: 'features', key: 'id' },
  ];
  const cfg = JSON.stringify({ checks: { idSources: SOURCES } });
  const register = (rows) =>
    `# Decisions\n\n| ID | Decision |\n| --- | --- |\n${rows.map((r) => `| ${r} | x |`).join('\n')}\n`;
  const base = (over = {}) => ({
    'zeo.config.json': cfg,
    'db/migrations/0001_a.sql': '',
    'db/migrations/0002_b.sql': '',
    'docs/architecture/decision-register.md': register(['P-1', 'P-2', 'D-1']),
    'docs/features.json': JSON.stringify({ features: [{ id: 'F-1' }, { id: 'F-2' }] }),
    ...over,
  });
  test('consistent sources pass', () => {
    const r = node('check-ids.mjs', repo(base()));
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /OK — 3 source\(s\)/);
  });
  test('duplicate migration number fails', () => {
    const r = node('check-ids.mjs', repo(base({ 'db/migrations/0002_c.sql': '' })));
    assert.equal(r.status, 1);
    assert.match(r.stdout, /migrations: 0002 used 2 times \(0002_b\.sql, 0002_c\.sql\)/);
  });
  test('duplicate decision id and duplicate JSON id fail (--json)', () => {
    const d = repo(
      base({
        'docs/architecture/decision-register.md': register(['P-1', 'D-1', 'D-1']),
        'docs/features.json': JSON.stringify({ features: [{ id: 'F-1' }, { id: 'F-1' }] }),
      }),
    );
    const r = node('check-ids.mjs', d, '--json');
    assert.equal(r.status, 1);
    const { problems } = JSON.parse(r.stdout);
    assert.ok(problems.some((p) => /decision register: D-1 used 2 times/.test(p)), problems.join('\n'));
    assert.ok(problems.some((p) => /features: F-1 used 2 times/.test(p)), problems.join('\n'));
  });
  test('missing sources are skipped; header and separator rows are not ids', () => {
    const d = repo({ 'zeo.config.json': cfg });
    assert.equal(node('check-ids.mjs', d).status, 0);
    assert.deepEqual(
      ids.fromMarkdownTable(register(['P-1']), '^[A-Z]-\\d+$').map((e) => e.id),
      ['P-1'],
    );
  });
  test('markdown section scoping and regex sources', () => {
    const md = '# A\n\n| X-1 | a |\n\n## Reserved\n\n| X-2 | b |\n| X-2 | c |\n\n## Other\n\n| X-2 | d |\n';
    assert.deepEqual(
      ids.fromMarkdownTable(md, '^X-\\d+$', 'Reserved').map((e) => e.id),
      ['X-2', 'X-2'],
    );
    assert.deepEqual(
      ids.fromRegex('ID: a\nID: b\nID: a\n', '^ID: (\\S+)$').map((e) => e.id),
      ['a', 'b', 'a'],
    );
    assert.equal(ids.duplicates('r', ids.fromRegex('ID: a\nID: a\n', '^ID: (\\S+)$')).length, 1);
  });
  test('the ZEO repository itself is checked (reports, does not crash)', () => {
    const r = node('check-ids.mjs', join(HERE, '..', '..'), '--json');
    assert.ok([0, 1].includes(r.status), r.stderr);
    assert.ok(Array.isArray(JSON.parse(r.stdout).problems));
  });
});

describe('test-tamper', () => {
  function branchRepo() {
    const d = repo({
      'services/a/src/x.test.ts': "test('a', () => {\n  expect(f()).toBe(1);\n  expect(g()).toBe(2);\n});\n",
      'apps/web/e2e/flow.spec.ts': "test('e2e', async () => { await expect(page).toHaveURL('/'); });\n",
      'services/a/src/x.ts': 'export const f = () => 1;\n',
    });
    g(d, 'init', '-q', '-b', 'main');
    g(d, 'config', 'user.email', 't@t');
    g(d, 'config', 'user.name', 't');
    g(d, 'add', '-A');
    g(d, 'commit', '-qm', 'base');
    g(d, 'checkout', '-qb', 'dev/zeo-998-thing');
    return d;
  }
  const commit = (d) => (g(d, 'add', '-A'), g(d, 'commit', '-qm', 'change'));
  test('unit: classification of name-status lines', () => {
    const t = tamper.touchedTests(
      'A\tnew.test.ts\nM\ta.test.ts\nD\tapps/web/e2e/x.ts\nR087\tb.int.test.ts\tc.int.test.ts\nM\tsrc/a.ts',
    );
    assert.deepEqual(
      t.map((x) => `${x.status}:${x.path}`),
      ['modified:a.test.ts', 'deleted:apps/web/e2e/x.ts', 'renamed:b.int.test.ts'],
    );
    assert.deepEqual(
      tamper.removedAssertions('--- a\n-  expect(x).toBe(1);\n-  const y = 2;\n+  expect(x).toBe(2);'),
      ['expect(x).toBe(1);'],
    );
  });
  test('test paths come from configurable patterns', () => {
    for (const p of ['apps/web/e2e-full/flow.spec.ts', 'apps/web/e2e/helpers/login.ts', 'pkg/src/a.spec.ts', 'tests/test_x.py'])
      assert.ok(tamper.isTestPath(p), p);
    for (const p of ['apps/web/src/e2e.ts', 'apps/web/e2eish.ts', 'services/a/src/x.ts'])
      assert.equal(tamper.isTestPath(p), false, p);
    assert.ok(tamper.isTestPath('spec/a_spec.rb', [/_spec\.rb$/]));
    assert.equal(tamper.isTestPath('a.test.ts', [/_spec\.rb$/]), false);
  });
  test('new test files and non-test changes pass', () => {
    const d = branchRepo();
    put(d, {
      'services/a/src/new.test.ts': "test('n', () => expect(1).toBe(1));\n",
      'services/a/src/x.ts': 'export const f = () => 2;\n',
    });
    commit(d);
    const r = node('test-tamper.mjs', d, '--base', 'main');
    assert.equal(r.status, 0, r.stdout);
  });
  test('weakened assertion and deleted e2e test fail with a readable report', () => {
    const d = branchRepo();
    put(d, { 'services/a/src/x.test.ts': "test('a', () => {\n  expect(f()).toBeDefined();\n});\n" });
    unlinkSync(join(d, 'apps/web/e2e/flow.spec.ts'));
    commit(d);
    const r = node('test-tamper.mjs', d, '--base', 'main');
    assert.equal(r.status, 1);
    assert.match(r.stdout, /UNJUSTIFIED modified services\/a\/src\/x\.test\.ts \(2 assertion line\(s\) removed\)/);
    assert.match(r.stdout, /- expect\(f\(\)\)\.toBe\(1\);/);
    assert.match(r.stdout, /UNJUSTIFIED deleted\s+apps\/web\/e2e\/flow\.spec\.ts/);
    assert.match(r.stdout, /docs[\\/]handoffs[\\/]ZEO-998\.md/);
  });
  test('changes listed under "Test changes (justified)" in the branch handoff pass', () => {
    const d = branchRepo();
    put(d, { 'services/a/src/x.test.ts': "test('a', () => {\n  expect(f()).toBe(3);\n});\n" });
    put(d, {
      'docs/handoffs/ZEO-998.md':
        '# ZEO-998\n\n## Test changes (justified)\n\n- `services/a/src/x.test.ts` — f now returns 3 (D-9)\n\n## Next\n',
    });
    commit(d);
    const r = node('test-tamper.mjs', d, '--base', 'main');
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /justified\s+modified/);
  });
  test('detached HEAD (CI pull_request) uses GITHUB_HEAD_REF for the handoff', () => {
    assert.equal(tamper.taskIdFrom('HEAD', { GITHUB_HEAD_REF: 'dev/zeo-998-thing' }), 'ZEO-998');
    assert.equal(tamper.taskIdFrom('dev/abc-12-x', {}), 'ABC-12');
    assert.equal(tamper.taskIdFrom('HEAD', {}), null);
    const d = branchRepo();
    put(d, { 'services/a/src/x.test.ts': "test('a', () => {\n  expect(f()).toBe(3);\n});\n" });
    put(d, {
      'docs/handoffs/ZEO-998.md':
        '# ZEO-998\n\n## Test changes (justified)\n\n- `services/a/src/x.test.ts` — f now returns 3 (D-9)\n\n## Next\n',
    });
    commit(d);
    g(d, 'checkout', '-q', '--detach');
    const bare = node('test-tamper.mjs', d, '--base', 'main');
    assert.equal(bare.status, 1, bare.stdout);
    assert.match(bare.stdout, /no task ID found \(branch "HEAD"/);
    const ci = nodeEnv({ GITHUB_HEAD_REF: 'dev/zeo-998-thing' }, 'test-tamper.mjs', d, '--base', 'main');
    assert.equal(ci.status, 0, ci.stdout);
    assert.match(ci.stdout, /justified\s+modified/);
  });
  test('unknown base ref → exit 2', () => {
    const r = node('test-tamper.mjs', branchRepo(), '--base', 'nope');
    assert.equal(r.status, 2);
  });
});

describe('guard-bash hook', async () => {
  const guard = await import('../../.claude/hooks/guard-bash.mjs');
  const HOOK = join(HERE, '..', '..', '.claude', 'hooks', 'guard-bash.mjs');
  test('blocks destructive and secret-revealing commands', () => {
    for (const c of [
      'git push --force origin x',
      'git push -f',
      'git reset --hard HEAD~1',
      'git clean -fdx',
      'git checkout -- .',
      'git stash drop',
      'git branch -D feature/x',
      'git push origin --delete feature/x',
      'docker volume prune -f',
      'docker compose down -v',
      'cat .env',
      'Get-Content .env.local',
      'type secrets.txt',
      'cat ~/.ssh/id_rsa',
    ])
      assert.ok(guard.check(c), c);
  });
  test('allows ordinary commands', () => {
    for (const c of ['git status', 'git push -u origin HEAD', 'cat .env.example', 'pnpm zeo:check', 'git log --oneline'])
      assert.equal(guard.check(c), null, c);
  });
  test('config: forbidden patterns and read-only paths', () => {
    const extra = {
      forbidden: [{ pattern: '--profile\\s+other-acct', reason: 'never the other account' }],
      readOnlyPaths: ['C:\\Reference\\repo'],
    };
    assert.equal(guard.check('aws s3 ls --profile other-acct', extra), 'never the other account');
    assert.match(guard.check('rm -rf C:/Reference/repo/x', extra), /read-only/);
    assert.equal(guard.check('git -C C:\\Reference\\repo log --oneline', extra), null);
  });
  test('hook protocol: exit 2 + reason on stderr; malformed input is allowed', () => {
    const run = (input) => spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8' });
    const r = run(JSON.stringify({ tool_input: { command: 'git reset --hard' } }));
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Blocked by ZEO guard/);
    assert.equal(run(JSON.stringify({ tool_input: { command: 'git status' } })).status, 0);
    assert.equal(run('not json').status, 0);
  });
});
