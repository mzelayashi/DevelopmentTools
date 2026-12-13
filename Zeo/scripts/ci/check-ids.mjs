#!/usr/bin/env node
/**
 * ZEO — ID collision check. Two parallel specialists picking the same "next free number" is the classic multi-agent
 * merge bug (two migrations 0042, two decisions D-17). This check fails (exit 1) when an ID is used twice.
 *
 * Sources come from zeo.config.json `checks.idSources` (or --config <file>); each entry is one of:
 *   { "name": "migrations", "type": "files", "dir": "db/migrations", "pattern": "^(\\d{4})_.*\\.sql$" }
 *       file names in `dir`; capture group 1 is the ID (two files with the same ID = collision)
 *   { "name": "decisions", "type": "markdown-table", "file": "docs/architecture/decision-register.md",
 *     "idPattern": "^[A-Z]-\\d+$", "section": "optional heading regex" }
 *       first cell of every table row (inside `section` when given) that matches idPattern
 *   { "name": "features", "type": "json", "file": "docs/features.json", "path": "features", "key": "id" }
 *       array at `path` (dot path, "" = root) of objects; `key` is the ID
 *   { "name": "x", "type": "regex", "file": "some/file.txt", "pattern": "^ID: (\\S+)$" }
 *       every match of `pattern` (multiline) in the file; group 1 is the ID
 * A missing dir/file is skipped (not an error). Read-only.
 *
 * Usage: node scripts/ci/check-ids.mjs [--cwd <repo>] [--config <zeo.config.json>] [--json]
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../dev/zeo-config.mjs';

const log = (s) => process.stdout.write(`${s}\n`);

/** entries: [{id, where}] -> problems for IDs used more than once. */
export function duplicates(source, entries) {
  const by = new Map();
  for (const e of entries) by.set(e.id, [...(by.get(e.id) ?? []), e.where]);
  return [...by]
    .filter(([, ws]) => ws.length > 1)
    .map(([id, ws]) => `${source}: ${id} used ${ws.length} times (${ws.join(', ')})`);
}

export function fromFiles(names, pattern) {
  const re = new RegExp(pattern);
  return names.flatMap((f) => {
    const m = f.match(re);
    return m ? [{ id: m[1] ?? m[0], where: f }] : [];
  });
}

export function fromMarkdownTable(md, idPattern, section) {
  const re = new RegExp(idPattern);
  let lines = md.split(/\r?\n/);
  if (section) {
    const s = new RegExp(section, 'i');
    const i = lines.findIndex((l) => /^#{1,6}\s/.test(l) && s.test(l));
    if (i < 0) return [];
    const level = lines[i].match(/^#+/)[0].length;
    const end = lines.findIndex((l, k) => k > i && new RegExp(`^#{1,${level}}\\s`).test(l));
    lines = lines.slice(i + 1, end < 0 ? undefined : end);
  }
  const out = [];
  lines.forEach((l, n) => {
    if (!/^\s*\|/.test(l)) return;
    const first = l.split('|')[1]?.trim().replace(/^\*\*|\*\*$/g, '').replace(/`/g, '');
    if (first && re.test(first)) out.push({ id: first, where: `row ${n + 1}` });
  });
  return out;
}

export function fromJson(obj, path, key) {
  const arr = (path ? path.split('.') : []).reduce((o, k) => (o == null ? o : o[k]), obj);
  if (!Array.isArray(arr)) return [];
  return arr.flatMap((x, i) => (x && x[key] != null ? [{ id: String(x[key]), where: `[${i}]` }] : []));
}

export function fromRegex(text, pattern) {
  return [...text.matchAll(new RegExp(pattern, 'gm'))].map((m) => ({
    id: m[1] ?? m[0],
    where: `line ${text.slice(0, m.index).split('\n').length}`,
  }));
}

export function check(cwd, sources) {
  const problems = [];
  const read = (p) => (existsSync(join(cwd, p)) ? readFileSync(join(cwd, p), 'utf8') : null);
  for (const s of sources ?? []) {
    const name = s.name ?? s.file ?? s.dir ?? s.type;
    try {
      let entries = [];
      if (s.type === 'files') {
        const dir = join(cwd, s.dir);
        if (existsSync(dir)) entries = fromFiles(readdirSync(dir), s.pattern);
      } else {
        const text = read(s.file);
        if (text === null) continue;
        if (s.type === 'markdown-table') entries = fromMarkdownTable(text, s.idPattern, s.section);
        else if (s.type === 'json') entries = fromJson(JSON.parse(text), s.path ?? '', s.key ?? 'id');
        else if (s.type === 'regex') entries = fromRegex(text, s.pattern);
        else problems.push(`${name}: unknown source type "${s.type}"`);
      }
      problems.push(...duplicates(name, entries));
    } catch (e) {
      problems.push(`${name}: could not be checked (${e.message})`);
    }
  }
  return problems;
}

function main() {
  const argv = process.argv.slice(2);
  const arg = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : undefined);
  const cwd = arg('--cwd') ?? process.cwd();
  const cfgFile = arg('--config') ?? (existsSync(join(cwd, 'zeo.config.json')) ? join(cwd, 'zeo.config.json') : undefined);
  const sources = loadConfig({ from: cwd, file: cfgFile }).checks.idSources;
  const problems = check(cwd, sources);
  if (argv.includes('--json')) log(JSON.stringify({ ok: !problems.length, problems }, null, 2));
  else if (!problems.length) log(`check-ids: OK — ${sources.length} source(s), no duplicate IDs.`);
  else {
    log(`check-ids: FAIL — ${problems.length} collision(s):`);
    for (const p of problems) log(`  - ${p}`);
    log('Fix: take the next free ID from the lead-reserved list (the lead reserves numbers before parallel work).');
  }
  process.exit(problems.length ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
