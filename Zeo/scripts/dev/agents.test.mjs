/**
 * ZEO — focused tests for `zeo:agents` (M1 permission allow-list, M2 single-writer run files + liveness,
 * L1 lock ordering). Run: `node --test scripts/dev/agents.test.mjs`. Uses a temp registry (ZEO_RUNTIME_DIR); no
 * worktrees, no claude, no network.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, mkdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

const HAS_PRETTIER = (() => {
  try {
    createRequire(import.meta.url).resolve('prettier/package.json');
    return true;
  } catch {
    return false;
  }
})();
const RT = mkdtempSync(join(tmpdir(), 'zeo-agents-test-'));
process.env.ZEO_RUNTIME_DIR = RT;
const lib = await import('./agents-lib.mjs');
const AGENTS = join(lib.HERE, 'agents.mjs');
const DEAD_PID = 0x3ffffff0; // no such process
const old = () => new Date(Date.now() - 10 * 60_000).toISOString();

function putRun(rec, side) {
  const f = join(lib.rt('runs'), `${rec.runId}.json`);
  lib.writeJson(f, { schema: 1, task: 'ZEO-998', role: 'platform', endedAt: null, claude: null, ...rec });
  if (side) lib.writeJson(lib.sideFile(f), side);
  return f;
}
const me = () => ({ pid: process.pid, created: lib.creationTimes([process.pid])?.get(process.pid) ?? null });

beforeEach(() => {
  for (const d of ['runs', 'locks']) rmSync(join(RT, d), { recursive: true, force: true });
});
after(() => rmSync(RT, { recursive: true, force: true }));

describe('M1 --permission-mode allow-list', () => {
  test('allowed modes pass, missing flag passes', () => {
    for (const m of ['default', 'acceptEdits', 'auto', 'plan', undefined])
      assert.equal(lib.checkPermissionMode(m), null);
  });
  test('bypassPermissions and dontAsk are refused with a clear error', () => {
    for (const m of ['bypassPermissions', 'dontAsk']) assert.match(lib.checkPermissionMode(m), /refused/);
    assert.match(lib.checkPermissionMode('yolo'), /must be one of/);
  });
  test('CLI refuses bypassPermissions before doing anything (exit 2, nothing recorded)', () => {
    const r = spawnSync(
      process.execPath,
      [AGENTS, 'run', 'ZEO-998', 'dev', 'x', '--permission-mode', 'bypassPermissions', '--dry-run'],
      { encoding: 'utf8', env: { ...process.env, ZEO_RUNTIME_DIR: RT } },
    );
    assert.equal(r.status, 2);
    assert.match(r.stderr, /bypassPermissions is refused/);
    assert.equal(existsSync(join(RT, 'runs')) ? lib.listRuns().length : 0, 0);
  });
});

describe('M2 single-writer run files and liveness', () => {
  test('sidecar is merged; launcher record never carries claude, listRuns skips sidecars', () => {
    putRun(
      { runId: 'ZEO-998-a', startedAt: old(), supervisor: { pid: DEAD_PID, created: old() } },
      {
        claude: { pid: 1234, created: old() },
        endedAt: old(),
        exitCode: 0,
        result: { isError: false },
      },
    );
    const runs = lib.listRuns();
    assert.equal(runs.length, 1);
    assert.equal(runs[0].claude.pid, 1234);
    assert.equal(lib.classifyRuns(runs)[0].status, 'finished');
  });
  test('supervisor dead but claude (sidecar) alive => running, doctor proposes no relaunch', () => {
    putRun(
      { runId: 'ZEO-998-b', startedAt: old(), supervisor: { pid: DEAD_PID, created: old() } },
      {
        claude: me(),
      },
    );
    const [r] = lib.classifyRuns(lib.listRuns());
    assert.ok(lib.isLive(r), r.status);
    const snap = {
      tasks: [
        { task: 'ZEO-998', role: 'platform', status: null, runs: [r], lastRun: r, liveRuns: [r], dirty: 0 },
      ],
    };
    for (const i of lib.diagnose(snap)) assert.doesNotMatch(i.plan ?? '', /zeo:agents run/);
  });
  describe(
    'claude pid never recorded, supervisor killed alone',
    {
      skip:
        process.platform !== 'win32' && 'Windows-only: process lookup uses WMI (agents-lib creationTimes)',
    },
    () => {
      let child;
      const sid = randomUUID();
      before(() => {
        child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)', '--', '--session-id', sid], {
          stdio: 'ignore',
        });
      });
      after(() => child.kill());
      test('a live process with the run session id keeps the run running (no relaunch)', () => {
        putRun({
          runId: 'ZEO-998-c',
          sessionId: sid,
          startedAt: old(),
          supervisor: { pid: DEAD_PID, created: old() },
        });
        const [r] = lib.classifyRuns(lib.listRuns());
        assert.equal(r.status, 'running');
      });
      test('no such process => crashed (and only then a relaunch plan)', () => {
        putRun({
          runId: 'ZEO-998-d',
          sessionId: randomUUID(),
          startedAt: old(),
          supervisor: { pid: DEAD_PID, created: old() },
        });
        const [r] = lib.classifyRuns(lib.listRuns());
        assert.equal(r.status, 'crashed');
      });
    },
  );
});

describe('L1 lock vs run record ordering', () => {
  const lockFile = () => join(lib.rt('locks'), 'ZEO-998.lock');
  test('young lock without a run record is treated as live', () => {
    writeFileSync(lockFile(), JSON.stringify({ task: 'ZEO-998', runId: 'ZEO-998-x', at: lib.nowIso() }));
    assert.throws(() => lib.acquireLock('ZEO-998', 'ZEO-998-new'), { code: 'LOCKED' });
  });
  test('lock whose owner record was just written (no pids yet) is live: "starting"', () => {
    putRun({ runId: 'ZEO-998-s', startedAt: lib.nowIso(), supervisor: null });
    writeFileSync(lockFile(), JSON.stringify({ task: 'ZEO-998', runId: 'ZEO-998-s', at: old() }));
    assert.throws(() => lib.acquireLock('ZEO-998', 'ZEO-998-new'), /live run ZEO-998-s \(starting\)/);
  });
  test(
    'old record-less lock is stale and replaced; crashed runs are superseded',
    {
      skip:
        process.platform !== 'win32' &&
        'Windows-only: liveness of crashed runs needs the WMI process lookup (unknown elsewhere = never replaced)',
    },
    () => {
      mkdirSync(lib.rt('locks'), { recursive: true });
      writeFileSync(lockFile(), JSON.stringify({ task: 'ZEO-998', runId: 'ZEO-998-gone', at: old() }));
      putRun({
        runId: 'ZEO-998-dead',
        sessionId: randomUUID(),
        startedAt: old(),
        supervisor: { pid: DEAD_PID, created: old() },
      });
      const got = lib.acquireLock('ZEO-998', 'ZEO-998-new');
      assert.equal(got.replaced.status, 'no record');
      assert.equal(JSON.parse(readFileSync(lockFile(), 'utf8')).runId, 'ZEO-998-new');
      assert.equal(lib.readJson(join(lib.rt('runs'), 'ZEO-998-dead.json')).supersededBy, 'ZEO-998-new');
    },
  );
});

describe('status --watch', () => {
  test('refuses --json (exit 1, explains why)', () => {
    const r = spawnSync(process.execPath, [AGENTS, 'status', '--watch', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, ZEO_RUNTIME_DIR: RT },
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--watch cannot be combined with --json/);
  });
  test('redraws with a header and keeps running until stopped', async () => {
    const p = spawn(process.execPath, [AGENTS, 'status', '--watch', '5'], {
      env: { ...process.env, ZEO_RUNTIME_DIR: RT },
    });
    let buf = '';
    p.stdout.on('data', (d) => (buf += d));
    await new Promise((r) => setTimeout(r, 4000));
    assert.equal(p.exitCode, null, 'still running');
    p.kill();
    assert.match(buf, /refresh every 5s · Ctrl\+C to stop/);
    assert.match(buf, /RUNNING NOW/);
  });
});

// ---------------- validated status output, finish gate, trim ----------------
describe('validated status output', () => {
  const valid = () => ({
    schema: 1,
    task: 'ZEO-998',
    role: 'platform',
    state: 'ready_for_qa',
    milestones: { done: ['a'], remaining: [] },
    blockers: [],
    lastTest: { cmd: 'pnpm zeo:check', result: 'PASS', commit: 'abc1234' },
    qa: { state: 'requested' },
    ownerDecisions: [],
    next: 'qa',
    updated: '2026-12-10',
  });
  test('schema is generated from the validateStatus contract (same keys, enums)', () => {
    const s = lib.statusJsonSchema('ZEO-998');
    assert.deepEqual(Object.keys(s.properties), s.required);
    assert.deepEqual(s.properties.state.enum, lib.STATES);
    assert.deepEqual(s.properties.qa.properties.state.enum, lib.QA_STATES);
    assert.equal(s.properties.task.const, 'ZEO-998');
    assert.equal(s.additionalProperties, false);
    for (const k of s.required) {
      const v = valid();
      delete v[k];
      assert.ok(lib.validateStatus(v, 'ZEO-998').length, `validateStatus also requires ${k}`);
    }
  });
  test('structured_output valid → written; string JSON accepted', () => {
    assert.equal(lib.structuredStatus({ structured_output: valid() }, 'ZEO-998').outcome, 'written');
    assert.equal(
      lib.structuredStatus({ structured_output: JSON.stringify(valid()) }, 'ZEO-998').outcome,
      'written',
    );
  });
  test('structured_output invalid / missing / approval key → not written', () => {
    assert.equal(
      lib.structuredStatus({ structured_output: { ...valid(), state: 'finished' } }, 'ZEO-998').outcome,
      'invalid',
    );
    assert.match(
      lib.structuredStatus({ structured_output: { ...valid(), approved: true } }, 'ZEO-998').problem,
      /approvals are never recorded/,
    );
    assert.equal(
      lib.structuredStatus({ structured_output: { ...valid(), task: 'ZEO-1' } }, 'ZEO-998').outcome,
      'invalid',
    );
    const a = lib.structuredStatus({ subtype: 'error_max_budget_usd' }, 'ZEO-998');
    assert.equal(a.outcome, 'absent');
    assert.match(a.problem, /error_max_budget_usd/);
    assert.equal(lib.structuredStatus({ structured_output: '{nope' }, 'ZEO-998').outcome, 'invalid');
  });
  describe('supervisor applyStructuredStatus', () => {
    let wt;
    let agents;
    before(async () => {
      wt = mkdtempSync(join(tmpdir(), 'zeo-wt-'));
      mkdirSync(join(wt, 'docs', 'handoffs'), { recursive: true });
      process.env.ZEO_AGENTS_IMPORT = '1';
      agents = await import('./agents.mjs');
    });
    after(() => rmSync(wt, { recursive: true, force: true }));
    const file = () => join(wt, 'docs', 'handoffs', 'ZEO-998.status.json');
    test('valid → status.json written into the worktree', () => {
      const p = agents.applyStructuredStatus(
        { task: 'ZEO-998', worktree: wt },
        { structured_output: valid() },
      );
      assert.equal(p.statusOutput, 'written');
      assert.deepEqual(JSON.parse(readFileSync(file(), 'utf8')), valid());
    });
    test('invalid → old file kept, statusOutput invalid', () => {
      writeFileSync(file(), '{"keep":true}');
      const p = agents.applyStructuredStatus(
        { task: 'ZEO-998', worktree: wt },
        { structured_output: { ...valid(), ownerDecisions: [{ question: 'q', status: 'granted' }] } },
      );
      assert.equal(p.statusOutput, 'invalid');
      assert.equal(readFileSync(file(), 'utf8'), '{"keep":true}');
    });
    test(
      'QA finding 4: written status.json is prettier-formatted (short arrays collapsed, passes prettier --check)',
      {
        skip:
          !HAS_PRETTIER &&
          'prettier not installed here (e.g. CI quick job on main without pnpm install); writeStatusFile then keeps plain JSON by design',
      },
      () => {
        const data = { ...valid(), milestones: { done: ['a', 'b'], remaining: ['c'] } };
        agents.applyStructuredStatus({ task: 'ZEO-998', worktree: wt }, { structured_output: data });
        const text = readFileSync(file(), 'utf8');
        assert.deepEqual(JSON.parse(text), data);
        assert.match(text, /"done": \["a", "b"\]/);
        assert.equal(text, lib.formatJsonWithPrettier(file(), JSON.stringify(data, null, 2) + '\n'));
      },
    );
  });
  test('finished run with invalid/absent status → status-invalid, surfaced by doctor', () => {
    putRun(
      { runId: 'ZEO-998-si', startedAt: old(), supervisor: { pid: DEAD_PID, created: old() } },
      {
        endedAt: old(),
        exitCode: 0,
        result: { isError: false },
        statusOutput: 'absent',
        statusProblem: 'no structured_output in the result',
      },
    );
    const [r] = lib.classifyRuns(lib.listRuns());
    assert.equal(r.status, 'status-invalid');
    assert.match(lib.runLabel(r), /status-invalid/);
    const snap = {
      tasks: [
        { task: 'ZEO-998', role: 'platform', status: null, runs: [r], lastRun: r, liveRuns: [], dirty: 0 },
      ],
    };
    const [d] = lib.diagnose(snap);
    assert.match(d.issues.join('\n'), /status-invalid: no structured_output/);
    assert.match(d.plan, /NOT updated/);
  });
  test('supervisor-written, uncommitted status.json → lead commits it (not "orphan work")', () => {
    const r = { runId: 'ZEO-998-w', status: 'finished', statusOutput: 'written' };
    const snap = {
      tasks: [
        {
          task: 'ZEO-998',
          path: 'C:/wt',
          role: 'platform',
          status: null,
          runs: [r],
          lastRun: r,
          liveRuns: [],
          dirty: 1,
          dirtyOnlyStatus: true,
        },
      ],
    };
    const [d] = lib.diagnose(snap);
    assert.match(d.issues[0], /written by the supervisor/);
    assert.match(d.plan, /commit .*ZEO-998\.status\.json/);
  });
  test('run --dry-run: --json-schema by default, --no-status-schema removes it, --routine = sonnet + $3', () => {
    const dry = (...extra) =>
      spawnSync(process.execPath, [AGENTS, 'run', 'ZEO-174', 'dev', 'x', '--dry-run', ...extra], {
        encoding: 'utf8',
        env: {
          ...process.env,
          ZEO_RUNTIME_DIR: RT,
          ZEO_CLAUDE_BIN: AGENTS,
          ZEO_AGENTS_IMPORT: '',
          ZEO_TEST_WORKTREE: tmpdir(),
        },
      });
    const a = dry();
    assert.equal(a.status, 0, a.stderr);
    const rec = JSON.parse(a.stdout);
    assert.equal(rec.agent, 'specialist-template', 'role key resolved through zeo.config.json agents.roles');
    assert.ok(rec.command.args.includes('--json-schema'));
    assert.equal(rec.statusSchema, true);
    assert.equal(rec.env.ZEO_AGENT_RUN, '1');
    assert.equal(rec.env.ZEO_FINISH_GATE, 'on');
    const b = JSON.parse(dry('--no-status-schema', '--routine', '--no-finish-gate', '--no-trim').stdout);
    assert.ok(!b.command.args.includes('--json-schema'));
    assert.deepEqual(
      b.command.args.slice(b.command.args.indexOf('--model'), b.command.args.indexOf('--model') + 4),
      ['--model', 'sonnet', '--max-budget-usd', '3'],
    );
    assert.equal(b.env.ZEO_FINISH_GATE, 'off');
    assert.equal(b.env.ZEO_TRIM_OUTPUT, 'off');
  });
});

describe('finish gate (simulated hook input)', async () => {
  const gate = await import('../../.claude/hooks/finish-gate.mjs');
  const HOOK = join(lib.HERE, '..', '..', '.claude', 'hooks', 'finish-gate.mjs');
  const md = (rows, req = '') =>
    `# ZEO-998\n\n${req}\n## Tests run (actual results)\n\n| Command | Commit | Result |\n| --- | --- | --- |\n${rows}\n\n## Next\n`;
  const env = (fresh = ['abc1234']) => ({
    head: 'abc1234ffff',
    isFresh: (s) => fresh.includes(s),
    dirtyOutsideHandoffs: [],
  });
  test('PASS row for pnpm zeo:check at HEAD → ok', () => {
    assert.deepEqual(gate.evaluate(md('| `pnpm zeo:check` | abc1234 | PASS — 812 tests |'), env()), { ok: true });
  });
  test('unfilled template placeholders in "Required tests" are ignored', () => {
    const req = '## Required tests\n\n- `pnpm --filter @scope/<pkg> test`\n';
    assert.deepEqual(gate.requiredTests(req), ['pnpm zeo:check']);
  });
  test('trim-run wrapped command counts as the same command', () => {
    assert.ok(
      gate.evaluate(md('| `node scripts/dev/trim-run.mjs -- pnpm zeo:check` | abc1234 | PASS |'), env()).ok,
    );
  });
  test('missing / stale / failing evidence and required tests are refused with a reason', () => {
    assert.match(gate.evaluate(md(''), env()).reason, /no row/);
    assert.match(
      gate.evaluate(md('| `pnpm zeo:check` | 0000000 | PASS |'), env()).reason,
      /not for the current code/,
    );
    assert.match(gate.evaluate(md('| `pnpm zeo:check` | abc1234 | FAIL 2 tests |'), env()).reason, /not PASS/);
    const req = '## Required tests\n\n- `pnpm test:integration orders`\n';
    assert.match(
      gate.evaluate(md('| `pnpm zeo:check` | abc1234 | PASS |', req), env()).reason,
      /test:integration orders/,
    );
    assert.match(
      gate.evaluate(md('| `pnpm zeo:check` | abc1234 | PASS |'), { ...env(), dirtyOutsideHandoffs: ['src/a.ts'] })
        .reason,
      /uncommitted/,
    );
    assert.match(gate.evaluate(null, env()).reason, /handoff file not found/);
  });
  test('QA finding 5: only the LATEST fresh row counts (PASS then FAIL on the same commit is refused)', () => {
    const passThenFail =
      '| `pnpm zeo:check` | abc1234 | PASS — 812 tests |\n| `pnpm zeo:check` | abc1234 | FAIL 1 test |';
    assert.match(gate.evaluate(md(passThenFail), env()).reason, /latest result is not PASS \(FAIL 1 test/);
    const failThenPass =
      '| `pnpm zeo:check` | abc1234 | FAIL 1 test |\n| `pnpm zeo:check` | abc1234 | PASS — 812 tests |';
    assert.deepEqual(gate.evaluate(md(failThenPass), env()), { ok: true });
  });
  const run = (input, extraEnv) =>
    spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      env: {
        ...process.env,
        ZEO_RUNTIME_DIR: RT,
        ZEO_AGENT_RUN: '',
        ZEO_FINISH_GATE: '',
        ZEO_AGENT_ROLE: '',
        ...extraEnv,
      },
    });
  test('no-op outside zeo:agents runs (owner / lead sessions) and when switched off or QA', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'zeo-gate-'));
    const i = { session_id: 's1', cwd: tmp, hook_event_name: 'Stop', stop_hook_active: false };
    assert.equal(run(i, {}).status, 0);
    assert.equal(run(i, { ZEO_AGENT_RUN: '1', ZEO_FINISH_GATE: 'off' }).status, 0);
    assert.equal(run(i, { ZEO_AGENT_RUN: '1', ZEO_AGENT_ROLE: 'qa' }).status, 0);
    rmSync(tmp, { recursive: true, force: true });
  });
  test('blocks (exit 2) in a zeo:agents run without evidence, then gives up after the retry cap (no loop)', () => {
    const repo = mkdtempSync(join(tmpdir(), 'zeo-gate-repo-'));
    const g = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 't@t');
    g('config', 'user.name', 't');
    mkdirSync(join(repo, 'docs', 'handoffs'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'handoffs', 'ZEO-998.md'), md(''));
    writeFileSync(join(repo, 'a.ts'), 'x');
    g('add', '-A');
    g('commit', '-qm', 'c');
    const sid = randomUUID();
    const input = { session_id: sid, cwd: repo, hook_event_name: 'Stop', stop_hook_active: false };
    const e = { ZEO_AGENT_RUN: '1', ZEO_TASK: 'ZEO-998', ZEO_AGENT_ROLE: 'platform', ZEO_FINISH_GATE_MAX: '2' };
    const r1 = run(input, e);
    assert.equal(r1.status, 2);
    assert.match(r1.stderr, /finish gate \(1\/2\).*pnpm zeo:check/);
    assert.equal(run({ ...input, stop_hook_active: true }, e).status, 2);
    const r3 = run({ ...input, stop_hook_active: true }, e);
    assert.equal(r3.status, 0, 'cap reached: allowed to stop');
    assert.equal(lib.readJson(join(RT, 'gate', `${sid}.json`)).gaveUp, true);
    // With evidence for HEAD (+ a handoff-only commit after it) the gate passes at once.
    const head = g('rev-parse', '--short=7', 'HEAD').stdout.trim();
    writeFileSync(join(repo, 'docs', 'handoffs', 'ZEO-998.md'), md(`| \`pnpm zeo:check\` | ${head} | PASS |`));
    g('commit', '-qam', 'handoff');
    assert.equal(run({ ...input, session_id: randomUUID() }, e).status, 0);
    rmSync(repo, { recursive: true, force: true });
  });
});

describe('trim-run', async () => {
  const trim = await import('./trim-run.mjs');
  const TRIM = join(lib.HERE, 'trim-run.mjs');
  test('keeps failure lines from the trimmed part and the tail; ignores "0 failed"', () => {
    const text = [
      'ok 1',
      'not ok 2 - adds',
      'Expected 3',
      ...Array.from({ length: 100 }, (_, i) => `line ${i}`),
      '# fail 0',
    ].join('\n');
    const r = trim.trimOutput(text, { tail: 5 });
    assert.equal(r.tail.length, 5);
    assert.ok(r.fails.some((l) => l.includes('not ok 2')));
    assert.ok(r.fails.some((l) => l.includes('Expected 3')));
    assert.ok(r.trimmed);
  });
  test('propagates a failing exit code and writes the full log', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'zeo-trim-'));
    const r = spawnSync(
      process.execPath,
      [
        TRIM,
        '--tail',
        '3',
        '--',
        `"${process.execPath}" -e "for(let i=0;i<50;i++)console.log('l'+i);console.error('Error: boom');process.exit(3)"`,
      ],
      { cwd: tmp, encoding: 'utf8', env: { ...process.env, ZEO_TRIM_OUTPUT: '' } },
    );
    assert.equal(r.status, 3);
    assert.match(r.stdout, /exit 3 · full log: .*\.log/);
    assert.ok(r.stdout.split('\n').length < 15);
    const log = r.stdout.match(/full log: (.*\.log)/)[1];
    assert.match(readFileSync(log, 'utf8'), /l49/);
    rmSync(tmp, { recursive: true, force: true });
  });
});

describe('heavy-command queue + caps', async () => {
  const hl = await import('./heavy-lock.mjs');
  const HL = join(lib.HERE, 'heavy-lock.mjs');
  const base = () => {
    const e = { ...process.env, ZEO_RUNTIME_DIR: RT };
    for (const k of [
      'ZEO_AGENT_RUN',
      'ZEO_HEAVY_LOCK_HELD',
      'ZEO_HEAVY_QUEUE',
      'ZEO_AGENT_CAPS',
      'VITEST_MAX_WORKERS',
    ])
      delete e[k];
    delete e.pnpm_config_workspace_concurrency;
    delete e.NODE_OPTIONS;
    return e;
  };
  test('owner runs (no ZEO_AGENT_RUN) get no caps and no queue', () => {
    assert.deepEqual(hl.agentCaps({}), {});
    assert.equal(hl.shouldQueue({}), false);
  });
  test('agent runs get caps, never overriding explicit values; switches turn them off', () => {
    const c = hl.agentCaps({ ZEO_AGENT_RUN: '1' });
    assert.equal(c.VITEST_MAX_WORKERS, '2');
    assert.equal(c.pnpm_config_workspace_concurrency, '2');
    assert.match(c.NODE_OPTIONS, /--max-old-space-size=3072/);
    const k = hl.agentCaps({
      ZEO_AGENT_RUN: '1',
      VITEST_MAX_WORKERS: '4',
      NODE_OPTIONS: '--max-old-space-size=1000',
    });
    assert.equal(k.VITEST_MAX_WORKERS, undefined);
    assert.equal(k.NODE_OPTIONS, undefined);
    assert.deepEqual(hl.agentCaps({ ZEO_AGENT_RUN: '1', ZEO_AGENT_CAPS: 'off' }), {});
    assert.equal(hl.shouldQueue({ ZEO_AGENT_RUN: '1' }), true);
    assert.equal(hl.shouldQueue({ ZEO_AGENT_RUN: '1', ZEO_HEAVY_QUEUE: 'off' }), false);
    assert.equal(
      hl.shouldQueue({ ZEO_AGENT_RUN: '1', ZEO_HEAVY_LOCK_HELD: '1' }),
      false,
      'nested = pass through',
    );
  });
  test('launcher puts the queue/caps env on the claude process (dry run record)', async () => {
    const { capsEnv } = hl;
    assert.deepEqual(capsEnv(), { VITEST_MAX_WORKERS: '2', pnpm_config_workspace_concurrency: '2' });
  });
  test('lock is exclusive and OS-released; second holder waits, then gets it', async () => {
    const a = await hl.acquireHeavy({ label: 'check', task: 'ZEO-A', waitMin: 1 });
    assert.equal(hl._readOwner().task, 'ZEO-A');
    await assert.rejects(hl.acquireHeavy({ label: 'check', task: 'ZEO-B', waitMin: 0 }), (e) => {
      assert.equal(e.code, 'TIMEOUT');
      assert.match(e.message, /ZEO-A's check/);
      return true;
    });
    const said = [];
    const p = hl.acquireHeavy({
      label: 'check',
      task: 'ZEO-B',
      waitMin: 1,
      pollMs: 50,
      say: (m) => said.push(m),
    });
    await new Promise((r) => setTimeout(r, 200));
    hl.releaseHeavy(a);
    const b = await p;
    assert.ok(b.waitedMs >= 150);
    assert.equal(said.length, 1);
    assert.match(said[0], /waiting for ZEO-A's check/);
    hl.releaseHeavy(b);
  });
  test('a killed holder frees the lock (no stale lock)', async () => {
    const child = spawn(
      process.execPath,
      [HL, 'hold', '--', `"${process.execPath}" -e "setTimeout(()=>{},30000)"`],
      {
        env: { ...base(), ZEO_AGENT_RUN: '1', ZEO_TASK: 'ZEO-K' },
        stdio: 'ignore',
      },
    );
    for (let i = 0; i < 100 && hl._readOwner()?.task !== 'ZEO-K'; i++)
      await new Promise((r) => setTimeout(r, 50));
    assert.equal(hl._readOwner()?.task, 'ZEO-K');
    child.kill('SIGKILL');
    await new Promise((r) => child.on('exit', r));
    const h = await hl.acquireHeavy({ label: 'after', task: 'ZEO-L', waitMin: 0.1, pollMs: 50 });
    hl.releaseHeavy(h);
  });
  test('CLI: owner passthrough keeps env; agent run gets caps + exit code; fail fast = 75', () => {
    const show = `"${process.execPath}" -e "console.log(process.env.VITEST_MAX_WORKERS+'|'+process.env.ZEO_HEAVY_LOCK_HELD);process.exit(3)"`;
    const f = spawnSync(process.execPath, [HL, 'x', '--', show], { env: base(), encoding: 'utf8' });
    assert.equal(f.status, 3);
    assert.equal(f.stdout.trim(), 'undefined|undefined');
    const a = spawnSync(process.execPath, [HL, 'x', '--', show], {
      env: { ...base(), ZEO_AGENT_RUN: '1' },
      encoding: 'utf8',
    });
    assert.equal(a.status, 3);
    assert.equal(a.stdout.trim(), '2|1');
    const waits = readFileSync(join(RT, 'locks', 'heavy-waits.jsonl'), 'utf8')
      .trim()
      .split('\n');
    assert.equal(JSON.parse(waits.at(-1)).exit, 3);
  });
  test('package.json zeo:check goes through the queue; every agent can return structured output', () => {
    const root = join(lib.HERE, '..', '..');
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.match(pkg.scripts['zeo:check'], /heavy-lock\.mjs check -- /);
    const dir = join(root, '.claude', 'agents');
    assert.ok(existsSync(dir));
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.md'))) {
      const tools = readFileSync(join(dir, f), 'utf8').match(/^tools:(.*)$/m);
      // A tools allowlist without StructuredOutput silently drops the --json-schema result (status-invalid runs).
      if (tools) assert.match(tools[1], /\bStructuredOutput\b/, `${f} tools must include StructuredOutput`);
    }
  });
});

describe('status normalisation + fallbacks', () => {
  const v = () => ({
    schema: 1,
    task: 'ZEO-998',
    role: 'platform',
    state: 'ready_for_qa',
    milestones: { done: ['a'], remaining: [] },
    blockers: [],
    lastTest: { cmd: 'pnpm zeo:check', result: 'PASS' },
    qa: { state: 'requested' },
    ownerDecisions: [],
    next: 'qa',
    updated: '2026-12-11',
  });
  test('known aliases are coerced (seen in real runs)', () => {
    const raw = {
      ...v(),
      state: 'ready-for-qa',
      lastTest: { command: 'pnpm zeo:check', result: 'PASS' },
      ownerDecisions: [{ decision: 'q', state: 'requested', pointer: 'docs/x.md' }],
    };
    const r = lib.structuredStatus({ structured_output: raw }, 'ZEO-998');
    assert.equal(r.outcome, 'written');
    assert.equal(r.data.state, 'ready_for_qa');
    assert.equal(r.data.lastTest.cmd, 'pnpm zeo:check');
    assert.deepEqual(r.data.ownerDecisions[0], { question: 'q', status: 'requested', ref: 'docs/x.md' });
    assert.ok(r.coerced.length >= 4);
  });
  test('unknown states, grants and approvals are still rejected', () => {
    for (const bad of [
      { state: 'ready_for_review' },
      { qa: { state: 'pending' } },
      { ownerDecisions: [{ question: 'q', status: 'granted' }] },
      { approved: true },
    ])
      assert.equal(
        lib.structuredStatus({ structured_output: { ...v(), ...bad } }, 'ZEO-998').outcome,
        'invalid',
      );
  });
  test('no structured_output → status from the final ```json block of the answer', () => {
    const result = `Done.\n\n\`\`\`json\n${JSON.stringify({ ...v(), state: 'in_progress' }, null, 2)}\n\`\`\`\n`;
    const r = lib.structuredStatus({ subtype: 'success', result }, 'ZEO-998');
    assert.equal(r.outcome, 'written');
    assert.equal(r.source, 'result-text');
    assert.equal(r.data.state, 'in_progress');
  });
  test("no structured_output and no block → the specialist's own status.json (validated)", () => {
    const wt = mkdtempSync(join(tmpdir(), 'zeo-wt-'));
    mkdirSync(join(wt, 'docs', 'handoffs'), { recursive: true });
    const f = join(wt, 'docs', 'handoffs', 'ZEO-998.status.json');
    assert.equal(lib.structuredStatus({ result: 'done' }, 'ZEO-998', { worktree: wt }).outcome, 'absent');
    writeFileSync(f, JSON.stringify({ ...v(), lastTest: { command: 'x', result: 'PASS' } }));
    const r = lib.structuredStatus({ result: 'done' }, 'ZEO-998', { worktree: wt });
    assert.equal(r.outcome, 'written');
    assert.equal(r.source, 'status-file');
    writeFileSync(f, JSON.stringify({ ...v(), state: 'finished' }));
    assert.equal(lib.structuredStatus({ result: 'done' }, 'ZEO-998', { worktree: wt }).outcome, 'invalid');
    rmSync(wt, { recursive: true, force: true });
  });
  test('QA finding 1: stale status.json (older than the run start) is not accepted; fresh one is', () => {
    const wt = mkdtempSync(join(tmpdir(), 'zeo-wt-'));
    mkdirSync(join(wt, 'docs', 'handoffs'), { recursive: true });
    const f = join(wt, 'docs', 'handoffs', 'ZEO-998.status.json');
    writeFileSync(f, JSON.stringify(v()));
    const past = new Date(Date.now() - 3600_000);
    utimesSync(f, past, past);
    const since = Date.now() - 60_000;
    const stale = lib.structuredStatus({ subtype: 'error_max_budget_usd' }, 'ZEO-998', {
      worktree: wt,
      since,
    });
    assert.equal(stale.outcome, 'absent');
    assert.match(stale.problem, /not updated by this run/);
    const now = new Date();
    utimesSync(f, now, now);
    const fresh = lib.structuredStatus({ result: 'x' }, 'ZEO-998', { worktree: wt, since });
    assert.equal(fresh.outcome, 'written');
    assert.equal(fresh.source, 'status-file');
    rmSync(wt, { recursive: true, force: true });
  });
  test('QA finding 4: invalid structured_output falls back to a fresh status.json, else stays invalid', () => {
    const wt = mkdtempSync(join(tmpdir(), 'zeo-wt-'));
    mkdirSync(join(wt, 'docs', 'handoffs'), { recursive: true });
    const f = join(wt, 'docs', 'handoffs', 'ZEO-998.status.json');
    const bad = { structured_output: { ...v(), state: 'finished' } };
    const since = Date.now() - 60_000;
    assert.equal(lib.structuredStatus(bad, 'ZEO-998', { worktree: wt, since }).outcome, 'invalid');
    writeFileSync(f, JSON.stringify(v()));
    assert.equal(lib.structuredStatus(bad, 'ZEO-998', { worktree: wt, since }).source, 'status-file');
    const past = new Date(Date.now() - 3600_000);
    utimesSync(f, past, past);
    const r = lib.structuredStatus(bad, 'ZEO-998', { worktree: wt, since });
    assert.equal(r.outcome, 'invalid');
    assert.equal(r.source, 'structured_output');
    rmSync(wt, { recursive: true, force: true });
  });
});

describe('readable status', () => {
  const line = (o) => JSON.stringify(o);
  const asst = (content, ts = '2026-12-11T10:00:00Z') =>
    line({ type: 'assistant', timestamp: ts, message: { content } });
  test('formatDuration', () => {
    assert.equal(lib.formatDuration(30_000), '<1m');
    assert.equal(lib.formatDuration(59 * 60_000), '59m');
    assert.equal(lib.formatDuration(95 * 60_000), '1h35m');
    assert.equal(lib.formatDuration(72 * 3600_000), '3d');
    assert.equal(lib.formatDuration(NaN), '?');
  });
  test('transcript tail: tools, thinking, malformed lines, no contents', () => {
    const jsonl = [
      asst([{ type: 'tool_use', name: 'Read', input: { file_path: 'a.ts' } }]),
      asst(
        [{ type: 'tool_use', name: 'Bash', input: { command: 'pnpm test:integration orders\n--foo' } }],
        '2026-12-11T10:05:00Z',
      ),
      line({ type: 'user', message: { content: 'SECRET tool result' } }),
      '{not json',
    ].join('\n');
    const r = lib.parseTranscriptTail(jsonl);
    assert.equal(r.text, 'running  pnpm test:integration orders --foo');
    assert.equal(r.at, Date.parse('2026-12-11T10:05:00Z'));
    assert.equal(
      lib.parseTranscriptTail(
        asst([{ type: 'tool_use', name: 'Edit', input: { file_path: 'x.tsx', new_string: 'SECRET' } }]),
      ).text,
      'editing  x.tsx',
    );
    assert.equal(lib.parseTranscriptTail(asst([{ type: 'thinking', thinking: 'SECRET' }])).text, 'thinking…');
    assert.equal(lib.parseTranscriptTail('garbage\n'), null);
    assert.ok(
      lib.parseTranscriptTail(asst([{ type: 'tool_use', name: 'Bash', input: { command: 'x'.repeat(500) } }]))
        .text.length < 110,
    );
  });
  test('readLastAction: missing transcript -> null', () => {
    assert.equal(lib.readLastAction({ sessionId: 'nope', worktree: 'C:\\x\\ZEO-1' }, RT), null);
  });
  test('grouping and rendering', () => {
    const live = {
      startedAt: new Date(Date.now() - 95 * 60_000).toISOString(),
      agent: 'platform-engineer',
      command: { args: ['--model', 'sonnet'] },
    };
    const tasks = [
      { task: 'ZEO-1', ahead: 0, dirty: 0, liveRuns: [], branchAgeH: 5 },
      {
        task: 'ZEO-2',
        ahead: 2,
        dirty: 0,
        liveRuns: [],
        status: { ok: true, data: { state: 'ready_for_qa' } },
        title: 'T',
        lastCommitAgeH: 3,
      },
      {
        task: 'ZEO-3',
        ahead: 1,
        dirty: 0,
        liveRuns: [live],
        title: 'Live',
        lastCommitAt: new Date().toISOString(),
        lastCommitSubject: 'did x',
      },
      { task: 'ZEO-4', ahead: 0, dirty: 0, liveRuns: [], branchAgeH: 1 },
    ];
    const g = lib.groupTasks(tasks);
    assert.deepEqual(
      [g.running, g.waiting, g.finished].map((a) => a.map((t) => t.task)),
      [['ZEO-3'], ['ZEO-2'], ['ZEO-4', 'ZEO-1']],
    );
    const text = lib.renderStatus({ tasks }, { readAction: () => null }).join('\n');
    assert.match(text, /1 running · 1 waiting · 2 finished/);
    assert.match(text, /running 1h35m/);
    assert.match(text, /now: \(no activity log\)/);
    assert.match(text, /sonnet/);
    assert.match(text, /ZEO-4 ✓ · ZEO-1 ✓/);
  });
});

describe('maxParallel memory guard', () => {
  test('parallelProblem: below the cap ok, at the cap refused with a hint', () => {
    assert.equal(lib.parallelProblem(0, 3), null);
    assert.equal(lib.parallelProblem(2, 3), null);
    assert.match(lib.parallelProblem(3, 3), /agents\.maxParallel = 3.*--over-limit/);
    assert.equal(lib.MAX_PARALLEL, 3, 'default from zeo.config.json');
  });
  test('CLI refuses a launch when the cap is reached (exit 4); --over-limit passes', () => {
    for (let i = 0; i < lib.MAX_PARALLEL; i++)
      putRun({ runId: `ZEO-90${i}-live`, task: `ZEO-90${i}`, startedAt: old(), supervisor: me() });
    const env = {
      ...process.env,
      ZEO_RUNTIME_DIR: RT,
      ZEO_CLAUDE_BIN: AGENTS,
      ZEO_AGENTS_IMPORT: '',
      ZEO_TEST_WORKTREE: tmpdir(),
    };
    const r = spawnSync(process.execPath, [AGENTS, 'run', 'ZEO-950', 'dev', 'x', '--dry-run'], { encoding: 'utf8', env });
    assert.equal(r.status, 4, r.stderr);
    assert.match(r.stderr, /already live/);
    const ok = spawnSync(process.execPath, [AGENTS, 'run', 'ZEO-950', 'dev', 'x', '--dry-run', '--over-limit'], {
      encoding: 'utf8',
      env,
    });
    assert.equal(ok.status, 0, ok.stderr);
  });
});

describe('zeo.config.json loading', async () => {
  const cfgMod = await import('./zeo-config.mjs');
  test('defaults merge; bad values are reported, never fatal', () => {
    const d = mkdtempSync(join(tmpdir(), 'zeo-cfg-'));
    const f = join(d, 'zeo.config.json');
    writeFileSync(f, JSON.stringify({ tasks: { prefix: 'ACME-', idPattern: '^ACME-\\d+$' }, agents: { maxParallel: 0 } }));
    const c = cfgMod.loadConfig({ from: d, file: f });
    assert.ok(c.taskRe.test('ACME-12') && !c.taskRe.test('ZEO-12'));
    assert.equal(c.agents.maxParallel, 3);
    assert.ok(c.problems.some((p) => /maxParallel/.test(p)));
    assert.equal(c.git.base, 'origin/main');
    writeFileSync(f, '{broken');
    assert.ok(cfgMod.loadConfig({ from: d, file: f }).problems.some((p) => /not valid JSON/.test(p)));
    rmSync(d, { recursive: true, force: true });
  });
  test('branch names and worktree root', () => {
    const c = cfgMod.merge(cfgMod.DEFAULTS, {});
    assert.equal(cfgMod.branchName(c, { role: 'dev', task: 'ZEO-7', title: 'Add Login & Signup!' }), 'dev/zeo-7-add-login-signup');
    const repo = join(tmpdir(), 'proj');
    assert.equal(cfgMod.worktreeRoot(c, repo), join(tmpdir(), 'proj-wt'));
    assert.equal(cfgMod.worktreeRoot({ worktrees: { root: 'trees' } }, repo), join(tmpdir(), 'trees'));
    assert.equal(cfgMod.worktreeRoot({ worktrees: { root: tmpdir() } }, repo), tmpdir());
  });
});
