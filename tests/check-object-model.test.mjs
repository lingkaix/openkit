import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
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
