#!/usr/bin/env node
// Run each probe at its real caller visibility in a scratch copy of the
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
const worker = 'src/workers/host_caller.rs';
const sibling = 'src/host_caller.rs';
const sandbox = 'src/workers/sandbox_worker.rs';
const image = 'src/workers/image_acquisition.rs';
const session = 'src/session/nanocore_session.rs';
const facade = 'src/session/mod.rs';

function check(caller, test, source, errors) {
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

function probe(file, test, caller, after) {
  let source = readFileSync(join(app, 'compile-fail', file), 'utf8');
  if (caller === session || caller === facade) {
    source = readFileSync(join(cwd, caller), 'utf8') + '\n' + source;
  } else if (after) {
    // Use the receiver in scope in the shipping caller, not a synthetic type.
    const original = readFileSync(join(cwd, caller), 'utf8');
    const parts = original.split(after);
    if (parts.length !== 2) throw new Error(`expected one insertion site for ${file}`);
    source = `${parts[0]}${after}\n${source}\n${parts[1]}`;
  } else if (caller === sandbox || caller === image) {
    // Check the receiver and handle selected by dispatch even if their types change.
    const original = readFileSync(join(app, caller), 'utf8');
    const entry = caller === sandbox ? 'run_stop_attempt' : 'run_image_acquire_attempt';
    const signature = new RegExp(
      String.raw`\bpub\s+async\s+fn\s+${entry}\s*\([^{};]*\)\s*->\s*\w+\s*\{`,
      'g'
    );
    const entries = [...original.matchAll(signature)];
    if (entries.length !== 1) throw new Error(`expected one ${entry} entry`);
    const start = entries[0].index + entries[0][0].length;
    source = `${original.slice(0, start)}\n${source}\n${original.slice(start)}`;
  }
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
  check(caller, test, legal, new Map());
  check(caller, test, source, base ? new Map() : errors);
  console.log(
    `${file} (${caller}) legal OK, ${base ? 'base accepted' : 'rejected'} ${errors.size} (${[...ids].join(', ')})`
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
  writeFileSync(join(cwd, sibling), '');
  if (!base) {
    writeFileSync(join(cwd, 'src/workers/mod.rs'), '\n#[allow(dead_code)]\nmod host_caller;\n', {
      flag: 'a',
    });
    writeFileSync(join(cwd, worker), '');
  }
  // Report both build modes while the independent interface changes land.
  const failures = [];
  const cases = [
    ['caller.rs', false, sibling],
    ['fixture.rs', true, sibling],
    ...(base ? [] : [['retirement.rs', true, sibling]]),
  ];
  if (!base) {
    cases.push(
      ['worker.rs', false, worker],
      ['stop.rs', false, sandbox],
      ['unwind-callback.rs', false, image],
      ['unwind-callback.rs', false, sandbox],
      ['stop-unwind.rs', false, sandbox],
      [
        'pre-admission.rs',
        false,
        'src/main.rs',
        'let authority = session_inputs.rendezvous_url.as_str();',
      ],
      ['image-sender.rs', false, image, 'let sender = self.sender.clone();'],
      ['session-seals.rs', false, session],
      ['session-record.rs', false, session],
      ['session-spawn.rs', false, facade]
    );
  }
  for (const [file, test, caller, after] of cases) {
    const path = join(cwd, caller);
    const original = readFileSync(path);
    try {
      probe(file, test, caller, after);
    } catch (error) {
      failures.push(new Error(`${file} (${caller})`, { cause: error }));
    } finally {
      writeFileSync(path, original);
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Host caller checks failed');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
