import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const ratchet = join(repoRoot, 'scripts/check-convergence-ratchet.mjs');

const checkerScripts = {
  'truth-index': 'scripts/check-truth-index.mjs',
  'test-governance': 'scripts/validate-test-governance.mjs',
};

function smallCounts() {
  return {
    'truth-index': {
      duplicates: 2,
      stale: 3,
      orphans: 1,
      conceptsWithoutTest: 1,
    },
    'test-governance': {
      nanoCoreRawSqlWrites: 7,
    },
  };
}

function writeFixture(t, { baselineCounts, outputCounts = baselineCounts, omit = [], files = {} }) {
  const root = mkdtempSync(join(tmpdir(), 'convergence-ratchet-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const checkers = Object.fromEntries(
    Object.entries(baselineCounts).map(([id, counts], index) => [
      id,
      {
        checkerCommit: String(index + 1).repeat(40),
        counts,
      },
    ])
  );
  const baseline = {
    schemaVersion: 1,
    kind: 'openkit-convergence-ratchet-baseline/v1',
    checkers,
  };
  const baselinePath = join(root, 'docs/core/convergence-baseline.json');
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);

  for (const [id, script] of Object.entries(checkerScripts)) {
    if (omit.includes(id)) continue;
    mkdirSync(dirname(join(root, script)), { recursive: true });
    writeFileSync(
      join(root, script),
      `console.log(JSON.stringify(${JSON.stringify(outputCounts[id])}, null, 2));\n`
    );
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function writePredecessor(root, counts) {
  const predecessorPath = join(root, 'predecessor-baseline.json');
  const checkers = Object.fromEntries(
    Object.entries(counts).map(([id, countValues], index) => [
      id,
      {
        checkerCommit: String(index + 1).repeat(40),
        counts: countValues,
      },
    ])
  );
  writeFileSync(
    predecessorPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        kind: 'openkit-convergence-ratchet-baseline/v1',
        checkers,
      },
      null,
      2
    )}\n`
  );
  return predecessorPath;
}

function runRatchet(root, extraArgs = []) {
  const result = spawnSync(process.execPath, [ratchet, '--root', root, ...extraArgs], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  return result;
}

test('passes when every count equals the baseline', (t) => {
  const counts = smallCounts();
  const root = writeFixture(t, { baselineCounts: counts });
  const result = runRatchet(root);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /2 checkers/u);
  assert.match(result.stdout, /convergence trend: D4 cognitiveComplexity=0/u);
  assert.doesNotMatch(result.stdout, /missing checker/u);
});

test('prints the structural signals as one non-blocking trend line', (t) => {
  const counts = smallCounts();
  const root = writeFixture(t, {
    baselineCounts: counts,
    files: {
      'apps/example/pass.ts': 'export function forward(value) { return target(value); }\n',
    },
  });
  const result = runRatchet(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /^convergence trend: D4 cognitiveComplexity=0 D5 cohesionComponents=0 D6 listThenSearch=0 D7 passThrough=2 \(non-blocking\)$/mu
  );
});

test('fails when a count rises above the baseline', (t) => {
  const baselineCounts = smallCounts();
  const outputCounts = smallCounts();
  outputCounts['truth-index'].orphans += 1;
  const root = writeFixture(t, { baselineCounts, outputCounts });
  const result = runRatchet(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /orphans/u);
  assert.match(result.stderr, /above baseline 1/u);
});

test('fails when a count falls below the baseline until the baseline is lowered', (t) => {
  const baselineCounts = smallCounts();
  const outputCounts = smallCounts();
  outputCounts['truth-index'].orphans = 0;
  const root = writeFixture(t, { baselineCounts, outputCounts });
  const result = runRatchet(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /orphans/u);
  assert.match(result.stderr, /lower the baseline in the same change/u);
});

test('fails when a count and its baseline both rise above the predecessor', (t) => {
  const predecessorCounts = smallCounts();
  const raised = smallCounts();
  raised['truth-index'].stale += 1;
  const root = writeFixture(t, { baselineCounts: raised, outputCounts: raised });
  const predecessorPath = writePredecessor(root, predecessorCounts);
  const result = runRatchet(root, ['--predecessor', predecessorPath]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /truth-index\.stale baseline 4 is above predecessor 3/u);
  assert.doesNotMatch(result.stderr, /above baseline/u);
});

test('passes a first-introduced count at the measured value', (t) => {
  const predecessorCounts = smallCounts();
  delete predecessorCounts['test-governance'];
  const counts = smallCounts();
  const root = writeFixture(t, { baselineCounts: counts, outputCounts: counts });
  const predecessorPath = writePredecessor(root, predecessorCounts);
  const result = runRatchet(root, ['--predecessor', predecessorPath]);
  assert.equal(result.status, 0, result.stderr);
});

test('retired duplicate counts are predecessor-only', (t) => {
  const counts = smallCounts();
  const predecessorCounts = smallCounts();
  predecessorCounts['object-model'] = {
    factsWithMultipleWriters: 22,
    holdsWithoutExit: 4,
  };
  predecessorCounts['module-deps'] = {
    privateImports: 5,
    wrongDirection: 3,
    cycleEdges: 4,
    rustDirection: 2,
  };
  const root = writeFixture(t, { baselineCounts: counts, outputCounts: counts });
  const predecessorPath = writePredecessor(root, predecessorCounts);
  const predecessor = runRatchet(root, ['--predecessor', predecessorPath]);
  assert.equal(predecessor.status, 0, predecessor.stderr);

  const candidateCounts = smallCounts();
  candidateCounts['object-model'] = {
    factsWithMultipleWriters: 22,
    holdsWithoutExit: 4,
  };
  const candidateRoot = writeFixture(t, {
    baselineCounts: candidateCounts,
    outputCounts: counts,
  });
  const candidate = runRatchet(candidateRoot);
  assert.equal(candidate.status, 1);
  assert.match(candidate.stderr, /baseline\.checkers\.object-model is not a known checker/u);
});

test('fails a first-introduced count above the measured value', (t) => {
  const predecessorCounts = smallCounts();
  delete predecessorCounts['test-governance'];
  const baselineCounts = smallCounts();
  const outputCounts = smallCounts();
  baselineCounts['test-governance'].nanoCoreRawSqlWrites = 8;
  outputCounts['test-governance'].nanoCoreRawSqlWrites = 7;
  const root = writeFixture(t, { baselineCounts, outputCounts });
  const predecessorPath = writePredecessor(root, predecessorCounts);
  const result = runRatchet(root, ['--predecessor', predecessorPath]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /test-governance\.nanoCoreRawSqlWrites is 7, below baseline 8/u);
});

test('fails when an introduced raw-SQL allowance rises above the predecessor', (t) => {
  const predecessorCounts = smallCounts();
  const raised = smallCounts();
  raised['test-governance'].nanoCoreRawSqlWrites += 1;
  const root = writeFixture(t, { baselineCounts: raised, outputCounts: smallCounts() });
  const predecessorPath = writePredecessor(root, predecessorCounts);
  const result = runRatchet(root, ['--predecessor', predecessorPath]);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /test-governance\.nanoCoreRawSqlWrites baseline 8 is above predecessor 7/u
  );
});

test('fails when a raw-SQL write and its allowance both rise above the predecessor', (t) => {
  const predecessorCounts = smallCounts();
  const raised = smallCounts();
  raised['test-governance'].nanoCoreRawSqlWrites += 1;
  const root = writeFixture(t, { baselineCounts: raised, outputCounts: raised });
  const predecessorPath = writePredecessor(root, predecessorCounts);
  const result = runRatchet(root, ['--predecessor', predecessorPath]);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /test-governance\.nanoCoreRawSqlWrites baseline 8 is above predecessor 7/u
  );
  assert.doesNotMatch(result.stderr, /above baseline/u);
});

test('fails when a predecessor count is removed from the candidate', (t) => {
  const predecessorCounts = smallCounts();
  const baselineCounts = smallCounts();
  delete baselineCounts['test-governance'].nanoCoreRawSqlWrites;
  const root = writeFixture(t, { baselineCounts, outputCounts: smallCounts() });
  const predecessorPath = writePredecessor(root, predecessorCounts);
  const result = runRatchet(root, ['--predecessor', predecessorPath]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /nanoCoreRawSqlWrites is missing/u);
});

test('passes when the candidate baseline stays at or below the predecessor', (t) => {
  const predecessorCounts = smallCounts();
  const lowered = smallCounts();
  lowered['truth-index'].orphans = 0;
  const root = writeFixture(t, { baselineCounts: lowered, outputCounts: lowered });
  const predecessorPath = writePredecessor(root, predecessorCounts);
  const result = runRatchet(root, ['--predecessor', predecessorPath]);
  assert.equal(result.status, 0, result.stderr);
});

test('fails when a checker is missing', (t) => {
  const counts = smallCounts();
  const root = writeFixture(t, { baselineCounts: counts, omit: ['truth-index'] });
  const result = runRatchet(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing checker scripts\/check-truth-index\.mjs/u);
});
