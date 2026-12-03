import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const repoRoot = resolve(import.meta.dirname, '..');
const script = resolve(repoRoot, 'scripts/check-truth-index.mjs');

function runChecker(args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
}

test('green: the repository truth index validates and prints its owned counts', () => {
  const result = runChecker([]);
  assert.equal(result.status, 0, result.stderr);
  const counts = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(counts), ['duplicates', 'stale', 'orphans', 'conceptsWithoutTest']);
  assert.ok(Object.values(counts).every((value) => Number.isInteger(value) && value >= 0));
});

test('red: a broken fixture with a missing cited path exits 1', () => {
  const directory = mkdtempSync(join(tmpdir(), 'truth-index-'));
  const fixture = join(directory, 'broken.json');
  writeFileSync(
    fixture,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        index: 'truth-source-index/v1',
        concepts: [
          {
            id: 'broken',
            name: 'broken',
            kind: 'durable-object',
            atomicObject: 'A1',
            ownerModule: 'M1',
            spec: null,
            schemaTypes: [
              {
                kind: 'sql-ddl',
                symbol: 'missing_table',
                path: 'missing/file.sql',
                lineStart: 1,
                lineEnd: 1,
              },
            ],
            tests: [],
          },
        ],
        duplicates: [],
        stale: [],
        orphans: [
          {
            id: 'orphan-broken-test',
            conceptId: 'broken',
            kind: 'missing-test',
            summary: 'broken has no test.',
          },
        ],
        counts: { duplicates: 0, stale: 0, orphans: 1, conceptsWithoutTest: 1 },
      },
      null,
      2
    )}\n`
  );
  const result = runChecker([fixture]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing\/file\.sql/u);
});

test('red: a test entry with no valid file and line exits 1', () => {
  const directory = mkdtempSync(join(tmpdir(), 'truth-index-'));
  const fixture = join(directory, 'missing-test.json');
  writeFileSync(
    fixture,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        index: 'truth-source-index/v1',
        concepts: [
          {
            id: 'broken-test',
            name: 'broken-test',
            kind: 'durable-object',
            atomicObject: 'A1',
            ownerModule: 'M1',
            spec: null,
            schemaTypes: [],
            tests: [
              {
                path: 'missing-test.ts',
                lineStart: null,
                lineEnd: null,
                name: 'absent test',
              },
            ],
          },
        ],
        duplicates: [],
        stale: [],
        orphans: [],
        counts: { duplicates: 0, stale: 0, orphans: 0, conceptsWithoutTest: 0 },
      },
      null,
      2
    )}\n`
  );
  const result = runChecker([fixture]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /schema error/u);
  assert.match(result.stderr, /concepts\[0\]\.tests\[0\]/u);
  assert.match(result.stderr, /invalid lineStart/u);
});

function conceptFixture(additionalSpecs) {
  return {
    schemaVersion: 1,
    index: 'truth-source-index/v1',
    concepts: [
      {
        id: 'additional-spec',
        name: 'additional-spec',
        kind: 'durable-object',
        atomicObject: 'A1',
        ownerModule: 'M1',
        spec: null,
        schemaTypes: [],
        additionalSpecs,
        tests: [
          {
            path: 'tests/check-truth-index.test.mjs',
            lineStart: 18,
            lineEnd: 18,
            name: 'green: the repository truth index validates and prints its owned counts',
          },
        ],
      },
    ],
    duplicates: [],
    stale: [],
    orphans: [],
    counts: { duplicates: 0, stale: 0, orphans: 0, conceptsWithoutTest: 0 },
  };
}

test('red: additionalSpecs given as one object exits 1', () => {
  const directory = mkdtempSync(join(tmpdir(), 'truth-index-'));
  const fixture = join(directory, 'object-specs.json');
  writeFileSync(
    fixture,
    `${JSON.stringify(
      conceptFixture({
        path: 'missing-second-spec.md',
        lineStart: null,
        heading: 'Missing',
      }),
      null,
      2
    )}\n`
  );
  const result = runChecker([fixture]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /additionalSpecs is not an array/u);
});

test('red: an additionalSpecs entry with an empty heading exits 1', () => {
  const directory = mkdtempSync(join(tmpdir(), 'truth-index-'));
  const fixture = join(directory, 'empty-heading.json');
  writeFileSync(
    fixture,
    `${JSON.stringify(
      conceptFixture([
        {
          heading: '',
          path: 'docs/core/sandbox.md',
          lineStart: 142,
          lineEnd: 142,
        },
      ]),
      null,
      2
    )}\n`
  );
  const result = runChecker([fixture]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /lacks a nonempty heading/u);
});
