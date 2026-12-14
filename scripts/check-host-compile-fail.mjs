#!/usr/bin/env node
// Run each probe as an ordinary sibling of exec_core in a scratch copy of the
// binary crate. An integration test would have less access than a real caller.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('../apps/nanohost/', import.meta.url));
const base = process.argv.includes('--base');
const tmp = mkdtempSync(join(tmpdir(), 'host-caller-'));
const cwd = join(tmp, 'apps/nanohost');
const caller = 'src/host_caller.rs';

function check(test, source, errors) {
  writeFileSync(join(cwd, caller), source);
  const result = spawnSync(
    'cargo',
    ['check', '--locked', '--message-format=json', ...(test ? ['--tests'] : ['--bin', 'nanohost'])],
    {
      cwd,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      env: {
        ...process.env,
        CARGO_TARGET_DIR: resolve(process.env.CARGO_TARGET_DIR ?? join(app, 'target')),
      },
    }
  );
  if (result.error) throw result.error;
  const seen = new Set();
  for (const line of result.stdout.trim().split('\n').filter(Boolean)) {
    const { message: m } = JSON.parse(line);
    if (m?.level !== 'error') continue;
    // A different error, a different site, or a broken crate never counts.
    const span = m.spans.find((s) => s.is_primary && s.file_name === caller);
    const expected = errors.get(span?.line_start);
    if (!expected || !expected.codes.includes(m.code?.code) || !m.message.includes(expected.name))
      throw new Error(m.rendered);
    seen.add(expected.id);
  }
  if (result.status !== (errors.size ? 101 : 0) || seen.size !== errors.size) {
    const missing = [...errors.values()].filter(({ id }) => !seen.has(id));
    throw new Error(
      `cargo status ${result.status}, missing diagnostics ${JSON.stringify(missing)}\n${result.stderr}`
    );
  }
}

function probe(file, test) {
  const source = readFileSync(join(app, 'compile-fail', file), 'utf8');
  const errors = new Map();
  const ids = new Set();
  const legal = source
    .split('\n')
    .map((line, i) => {
      const m = /\/\/~ (\S+) (E\d+(?:\|E\d+)*) (\w+)$/.exec(line);
      if (!m) return line;
      const [, id, codes, name] = m;
      if (ids.has(id)) throw new Error(`duplicate probe ${id}`);
      ids.add(id);
      errors.set(i + 1, { id, codes: codes.split('|'), name });
      return '';
    })
    .join('\n');
  if (!errors.size) throw new Error(`no probes in ${file}`);
  check(test, legal, new Map());
  check(test, source, base ? new Map() : errors);
  console.log(
    `${file} legal OK, ${base ? 'base accepted' : 'rejected'} ${errors.size} (${[...ids].join(', ')})`
  );
}

try {
  cpSync(join(app, 'src'), join(cwd, 'src'), { recursive: true });
  for (const path of [
    'Cargo.toml',
    'Cargo.lock',
    'deploy',
    'openshell',
    'tests',
    '../nanocore',
    '../../docs',
    '../../containers',
    '../../tests',
  ])
    symlinkSync(resolve(app, path), resolve(cwd, path));
  const main = join(cwd, 'src/main.rs');
  writeFileSync(main, '\n#[allow(dead_code)]\nmod host_caller;\n', { flag: 'a' });
  // Report both build modes while the independent interface changes land.
  const failures = [];
  for (const [file, test] of [
    ['caller.rs', false],
    ['fixture.rs', true],
  ]) {
    try {
      probe(file, test);
    } catch (error) {
      failures.push(new Error(file, { cause: error }));
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Host caller checks failed');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
