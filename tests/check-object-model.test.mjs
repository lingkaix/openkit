import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const checker = path.join(repoRoot, 'scripts/check-object-model.mjs');

function fixture(overrides = {}) {
  return {
    schemaVersion: 1,
    kind: 'openkit-current-object-model/v1',
    modules: { M1: 'ProtocolAndDbKernel' },
    objects: [
      {
        name: 'fixture_object',
        concept: 'fixture',
        store: {
          kind: 'fixture store',
          evidence: { path: 'scripts/check-object-model.mjs', lineStart: 1, lineEnd: 1 },
        },
        identity: {
          key: 'fixture_id',
          evidence: { path: 'scripts/check-object-model.mjs', lineStart: 1, lineEnd: 1 },
          mintedBy: [
            {
              module: 'M1',
              operation: 'insert fixture',
              citation: { path: 'scripts/check-object-model.mjs', lineStart: 1, lineEnd: 1 },
            },
          ],
        },
        facts: [
          {
            id: 'state',
            fields: ['state'],
            writers: [
              {
                module: 'M1',
                operation: 'insert fixture',
                citation: { path: 'scripts/check-object-model.mjs', lineStart: 1, lineEnd: 1 },
              },
            ],
            citations: [{ path: 'scripts/check-object-model.mjs', lineStart: 1, lineEnd: 1 }],
          },
        ],
        stateMachine: {
          states: ['fixture'],
          evidence: { path: 'scripts/check-object-model.mjs', lineStart: 1, lineEnd: 1 },
          transitions: [
            {
              from: null,
              to: 'fixture',
              evidence: { path: 'scripts/check-object-model.mjs', lineStart: 1, lineEnd: 1 },
            },
          ],
        },
        holds: [],
        links: [],
        ...overrides,
      },
    ],
  };
}

function runChecker(model) {
  const directory = mkdtempSync(path.join(tmpdir(), 'object-model-check-'));
  const fixturePath = path.join(directory, 'object-model.json');
  writeFileSync(fixturePath, JSON.stringify(model));
  return spawnSync(process.execPath, [checker, fixturePath], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
}

test('accepts a green object-model fixture and prints counts', () => {
  const result = runChecker(fixture());
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    factsWithMultipleWriters: 0,
    holdsWithoutExit: 0,
  });
});

test('rejects a broken citation fixture without printing counts as success', () => {
  const broken = fixture();
  broken.objects[0].facts[0].citations[0] = {
    path: 'scripts/check-object-model.mjs',
    lineStart: 999999,
    lineEnd: 999999,
  };
  const result = runChecker(broken);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exceeds scripts\/check-object-model\.mjs length/);
});

test('rejects a malformed writer citation without printing counts', () => {
  const broken = fixture();
  broken.objects[0].facts[0].writers[0].citation = { path: 'missing-writer.ts' };
  const result = runChecker(broken);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must include path, lineStart, and lineEnd/);
  assert.equal(result.stdout, '');
});

function ratchetRoot(t, model, refusalSource) {
  const root = mkdtempSync(path.join(tmpdir(), 'object-model-ratchet-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  write('scripts/check-object-model.mjs', '// cited line\n');
  write('docs/core/object-model.json', JSON.stringify(model));
  write('apps/nanocore/src/refusals.ts', refusalSource);
  write(
    'docs/core/module-map.json',
    JSON.stringify({
      version: 2,
      perimeter: { roots: ['apps/nanocore/src'], exclude: [] },
      modules: [
        {
          id: 'Only',
          pathGlobs: ['apps/nanocore/src/**'],
          ports: [{ id: 'P01', path: 'apps/nanocore/src/refusals.ts', exports: ['refuse'] }],
        },
      ],
      allowedDependencies: [],
    })
  );
  return {
    root,
    write,
    run: (...args) =>
      spawnSync(process.execPath, [checker, '--root', root, ...args], { encoding: 'utf8' }),
  };
}

const writer = (operation) => ({
  module: 'M1',
  operation,
  citation: { path: 'scripts/check-object-model.mjs', lineStart: 1, lineEnd: 1 },
});
const twoWriters = () => {
  const model = fixture();
  model.objects[0].facts[0].writers = [writer('insert fixture'), writer('update fixture')];
  return model;
};
const refusals =
  'class ARefusal extends Error {}\nexport function refuse(x) { if (x) throw new ARefusal(); throw new ARefusal(); }\n';

test('the ratchet tracks writers of multiple-writer facts and holds without an exit', (t) => {
  const tree = ratchetRoot(t, twoWriters(), refusals);
  assert.match(tree.run().stderr, /missing scripts\/object-model-baseline\.json/);
  assert.equal(tree.run('--write-baseline').status, 0);
  assert.equal(tree.run().status, 0);

  const grown = twoWriters();
  grown.objects[0].facts[0].writers.push(writer('repair fixture'));
  grown.objects[0].holds = [
    {
      id: 'stuck',
      state: 'fixture',
      evidence: { path: 'scripts/check-object-model.mjs', lineStart: 1, lineEnd: 1 },
      exit: null,
    },
  ];
  tree.write('docs/core/object-model.json', JSON.stringify(grown));
  const result = tree.run('--write-baseline');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /new writer of fixture_object\|state: repair fixture @ /);
  assert.match(result.stderr, /new hold without exit fixture_object\|stuck/);

  tree.write('docs/core/object-model.json', JSON.stringify(fixture()));
  assert.match(tree.run().stderr, /stale allowance writer of fixture_object\|state/);
  assert.equal(tree.run('--write-baseline').status, 0);
  assert.equal(tree.run().status, 0);
});

test('each typed refusal construction site is a floor', (t) => {
  const tree = ratchetRoot(t, fixture(), refusals);
  assert.equal(tree.run('--write-baseline').status, 0);
  tree.write(
    'apps/nanocore/src/refusals.ts',
    'class ARefusal extends Error {}\nexport function refuse() { throw new ARefusal(); }\n'
  );
  const fell = tree.run('--write-baseline');
  assert.equal(fell.status, 1);
  assert.match(
    fell.stderr,
    /refusal site apps\/nanocore\/src\/refusals\.ts\|refuse\|ARefusal\|[0-9a-f]{16} fell 1 < 2/
  );

  tree.write(
    'apps/nanocore/src/refusals.ts',
    `${refusals}export function more() { throw new ARefusal(); }\n`
  );
  assert.equal(tree.run().status, 0);
  assert.equal(tree.run('--write-baseline').status, 0);
  tree.write('apps/nanocore/src/refusals.ts', refusals);
  assert.match(tree.run().stderr, /refusal site [^ ]*\|more\|ARefusal\|[0-9a-f]{16} fell 0 < 1/);
});

test('a removed refusal is not paid for by a different refusal in the same operation', (t) => {
  const tree = ratchetRoot(
    t,
    fixture(),
    "class ARefusal extends Error {}\nexport function refuse(x) { if (x) throw new ARefusal('unsupported'); return 1; }\n"
  );
  assert.equal(tree.run('--write-baseline').status, 0);
  tree.write(
    'apps/nanocore/src/refusals.ts',
    "class ARefusal extends Error {}\nexport function refuse(x) { if (x) throw new TypeError('unsupported'); if (!x) throw new ARefusal('absent'); return 1; }\n"
  );
  const swapped = tree.run();
  assert.equal(swapped.status, 1);
  assert.match(swapped.stderr, /refusal site [^ ]*\|refuse\|ARefusal\|[0-9a-f]{16} fell 0 < 1/);
});
