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
  'object-model': 'scripts/check-object-model.mjs',
  'module-deps': 'scripts/check-module-deps.mjs',
  'truth-index': 'scripts/check-truth-index.mjs',
};

function smallCounts() {
  return {
    'object-model': {
      factsWithMultipleWriters: 2,
      holdsWithoutExit: 1,
    },
    'module-deps': {
      filesWithoutModule: 4,
      filesInTwoModules: 1,
      forbiddenEdges: 3,
      nonPublicCrossModuleImports: 5,
    },
    'truth-index': {
      duplicates: 2,
      stale: 3,
      orphans: 1,
      conceptsWithoutTest: 1,
    },
  };
}

function writeFixture(t, { baselineCounts, outputCounts = baselineCounts, omit = [] }) {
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
  return root;
}

function runRatchet(root) {
  const result = spawnSync(process.execPath, [ratchet, '--root', root], {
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
  assert.match(result.stdout, /3 checkers/u);
  assert.doesNotMatch(result.stdout, /missing checker/u);
});

test('fails when a count rises above the baseline', (t) => {
  const baselineCounts = smallCounts();
  const outputCounts = smallCounts();
  outputCounts['module-deps'].forbiddenEdges += 1;
  const root = writeFixture(t, { baselineCounts, outputCounts });
  const result = runRatchet(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /forbiddenEdges/u);
  assert.match(result.stderr, /above baseline 3/u);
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

test('reports and skips a missing checker', (t) => {
  const counts = smallCounts();
  const root = writeFixture(t, { baselineCounts: counts, omit: ['truth-index'] });
  const result = runRatchet(root);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /missing checker scripts\/check-truth-index\.mjs; skipped/u);
});
