/**
 * ZEO — loads zeo.config.json (the single place for project settings) with safe defaults.
 * No dependencies. Used by the agents launcher, the hooks and the CI helpers.
 *
 * Lookup order: $ZEO_CONFIG (path) -> <main repository root>/zeo.config.json -> <this checkout>/zeo.config.json.
 * A missing or broken file never crashes a hook: defaults are used and `problems` says why.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

export const DEFAULTS = Object.freeze({
  schema: 1,
  project: { name: 'My Project', description: '', domain: '' },
  tasks: { prefix: 'ZEO-', idPattern: '^ZEO-\\d{1,5}$', disposablePattern: '^ZEO-99\\d$' },
  git: {
    base: 'origin/main',
    mainBranch: 'main',
    branchPattern: '{role}/{task}-{slug}',
    integrationBranchPattern: 'integration/{wave}',
  },
  worktrees: { root: '', envTemplate: '.env.example', install: '' },
  runtime: { dirName: 'zeo-runtime' },
  agents: {
    maxParallel: 3,
    routine: { model: 'sonnet', budgetUsd: 3 },
    roles: { lead: 'lead-architect', qa: 'qa-reviewer', dev: 'specialist-template' },
  },
  checks: {
    finishGateCommands: ['pnpm zeo:check'],
    heavyCaps: { workers: 2, concurrency: 2, heapMb: 3072 },
    testPathPatterns: ['\\.(int\\.)?test\\.(ts|tsx|mts|js|mjs|cjs|py)$', '\\.spec\\.(ts|tsx|mts|js|mjs)$'],
    idSources: [],
  },
  guard: { forbiddenPatterns: [], readOnlyPaths: [] },
  ownerStack: { root: '', ports: [], startCommand: '' },
  delivery: {
    defaultMode: 'careful',
    alwaysCareful: [],
    releaseCadence: 'weekly',
    testDataMarker: '[ZEO-TEST]',
    readyLabel: 'ready-for-owner-test',
  },
  integrations: {},
});

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
/** Deep merge for plain objects; arrays and scalars from `over` replace the defaults. */
export function merge(base, over) {
  if (!isObj(over)) return structuredClone(base);
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(over)) {
    if (k.startsWith('$')) continue;
    out[k] = isObj(v) && isObj(out[k]) ? merge(out[k], v) : v;
  }
  return out;
}

function gitTop(from) {
  try {
    const common = execFileSync('git', ['-C', from, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return common ? dirname(resolve(common)) : null;
  } catch {
    return null;
  }
}

/** Returns a validated config object: {...settings, file, problems[], taskRe, repoRoot, worktreeRoot}. */
export function loadConfig({ from = HERE, file } = {}) {
  const problems = [];
  const repo = gitTop(from);
  const candidates = [
    file,
    process.env.ZEO_CONFIG,
    repo && join(repo, 'zeo.config.json'),
    join(from, '..', '..', 'zeo.config.json'),
  ].filter(Boolean);
  const found = candidates.find((p) => existsSync(p));
  let raw = {};
  if (!found) problems.push('zeo.config.json not found - using defaults');
  else
    try {
      raw = JSON.parse(readFileSync(found, 'utf8'));
    } catch (e) {
      problems.push(`zeo.config.json is not valid JSON (${e.message}) - using defaults`);
    }
  const cfg = merge(DEFAULTS, raw);
  let taskRe;
  try {
    taskRe = new RegExp(cfg.tasks.idPattern);
  } catch {
    problems.push(`tasks.idPattern is not a valid regex - using ${DEFAULTS.tasks.idPattern}`);
    taskRe = new RegExp(DEFAULTS.tasks.idPattern);
  }
  if (cfg.tasks.prefix && !taskRe.test(`${cfg.tasks.prefix}1`))
    problems.push(`tasks.idPattern does not accept "${cfg.tasks.prefix}1" - check tasks.prefix`);
  const max = Number(cfg.agents.maxParallel);
  if (!Number.isInteger(max) || max < 1) {
    problems.push('agents.maxParallel must be a positive integer - using 3');
    cfg.agents.maxParallel = 3;
  }
  const repoRoot = repo ?? (found ? dirname(resolve(found)) : resolve(from, '..', '..'));
  return {
    ...cfg,
    file: found ?? null,
    problems,
    taskRe,
    repoRoot,
    worktreeRoot: worktreeRoot(cfg, repoRoot),
  };
}

/** '' -> sibling '<repo>-wt'; relative -> against the repo's parent; absolute -> as is. */
export function worktreeRoot(cfg, repoRoot) {
  const r = cfg?.worktrees?.root ?? '';
  const parent = dirname(repoRoot);
  if (!r) return join(parent, `${basename(repoRoot)}-wt`);
  return isAbsolute(r) ? r : resolve(parent, r);
}

/** Branch name from the configured pattern. */
export function branchName(cfg, { role, task, title }) {
  let slug = String(title || 'work')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length > 40) slug = slug.slice(0, 40).replace(/-+$/, '');
  return cfg.git.branchPattern
    .replace('{role}', role)
    .replace('{task}', String(task).toLowerCase())
    .replace('{slug}', slug || 'work');
}

// CLI: `node scripts/dev/zeo-config.mjs [key.path]` prints the merged config (or one value) — used by the PowerShell
// scripts so every script reads the same defaults.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cfg = loadConfig({ from: HERE });
  const { taskRe, ...printable } = cfg;
  const key = process.argv[2];
  const val = key ? key.split('.').reduce((o, k) => (o == null ? o : o[k]), printable) : printable;
  process.stdout.write((typeof val === 'string' ? val : JSON.stringify(val, null, 2)) + '\n');
  for (const p of cfg.problems) process.stderr.write(`zeo-config: ${p}\n`);
}
