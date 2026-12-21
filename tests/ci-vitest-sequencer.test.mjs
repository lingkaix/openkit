import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import CiVitestSequencer, {
  balanceFiles,
  nanoCorePartitionCount,
  nanoCorePartitions,
  nanoCoreSoloFiles,
} from '../scripts/ci-vitest-sequencer.mjs';

const timings = JSON.parse(
  readFileSync(new URL('../scripts/ci-nanocore-timings.json', import.meta.url))
);

test('duration assignment balances expensive files and preserves every collected specification once', () => {
  const files = Array.from({ length: 8 }, (_, i) => ({ moduleId: `file-${i}`, ms: 8 - i }));
  const input = files.slice();
  const bins = balanceFiles(files, 2, (file) => file.ms);
  assert.deepEqual(
    bins.map((bin) => bin.reduce((total, file) => total + file.ms, 0)),
    [18, 18]
  );
  assert.notEqual(
    bins.findIndex((b) => b.includes(files[0])),
    bins.findIndex((b) => b.includes(files[1]))
  );
  assert.deepEqual(
    bins.flat().sort((a, b) => a.moduleId.localeCompare(b.moduleId)),
    files
  );
  assert.deepEqual(files, input, 'discovery order is not mutated');
  assert.deepEqual(
    balanceFiles(files.slice().reverse(), 2, (file) => file.ms),
    bins
  );
});

test('equal-duration path ties are deterministic and additional shards retain the exact union', () => {
  const files = ['c', 'a', 'b', 'd', 'e'].map((moduleId) => ({ moduleId }));
  const bins = balanceFiles(files, 4, () => 1);
  assert.deepEqual(
    bins.map((bin) => bin.map((file) => file.moduleId)),
    [['a', 'e'], ['b'], ['c'], ['d']]
  );
  assert.equal(bins.flat().length, files.length);
  assert.deepEqual(
    balanceFiles(files.slice().reverse(), 4, () => 1),
    bins
  );
});

test('runtime discovery, not checked-in timing keys, determines shard membership', async () => {
  const root = resolve('apps/nanocore');
  const files = ['src/server.test.ts', 'src/new-untimed.test.ts', 'src/another-new.test.ts'].map(
    (file) => ({ moduleId: resolve(root, file) })
  );
  const shards = [];
  for (const index of [1, 2]) {
    const sequencer = new CiVitestSequencer({ config: { root, shard: { index, count: 2 } } });
    assert.equal(sequencer.duration(files[1]), timings.fallbackMs);
    assert.equal(sequencer.duration(files[0]), timings.files['src/server.test.ts']);
    shards.push(await sequencer.shard(files));
    assert.deepEqual(await sequencer.sort(files.slice().reverse()), [files[0], files[2], files[1]]);
  }
  assert.deepEqual(
    shards.flat().sort((a, b) => a.moduleId.localeCompare(b.moduleId)),
    [files[2], files[1], files[0]]
  );
  assert.equal(new Set(shards.flat()).size, files.length);
  assert.equal(shards.flat().length, files.length, 'stale timing entries are not executed');
});

// Any configured solo floor file stays alone; with an empty solo list, every discovered file is weighted.
test('the floor file is isolated once while weighted partitions preserve the exact discovery union', async () => {
  const root = resolve('apps/nanocore');
  const configuredSolo =
    nanoCoreSoloFiles.length > 0
      ? nanoCoreSoloFiles
      : ['src/storage/worker-retired-workspace-resident-isolation.test.ts'];
  const solo = configuredSolo.map((file) => ({ moduleId: resolve(root, file) }));
  const ordinary = [
    'src/server.test.ts',
    ...Array.from({ length: 23 }, (_, i) => `src/new-isolation-${i}.test.ts`),
    'src/storage/thread-timeline-activity-budget.test.ts',
    'src/other/thread-timeline-activity-budget.test.ts',
  ].map((file) => ({ moduleId: resolve(root, file) }));
  const files = [ordinary[0], solo[0], ...ordinary.slice(1)];
  const input = files.slice();
  const reference = new CiVitestSequencer({ config: { root } });
  const balancedCount = nanoCorePartitionCount - configuredSolo.length;
  const expectedOrdinary = balanceFiles(ordinary, balancedCount, (file) =>
    reference.duration(file)
  );
  const partitions = nanoCorePartitions(
    files,
    root,
    nanoCorePartitionCount,
    (file) => reference.duration(file),
    configuredSolo
  );
  assert.deepEqual(
    nanoCorePartitions(
      files.slice().reverse(),
      root,
      nanoCorePartitionCount,
      (file) => reference.duration(file),
      configuredSolo
    ),
    partitions
  );
  assert.deepEqual(partitions[0], [solo[0]], 'the floor file is alone');
  assert.deepEqual(
    partitions.slice(configuredSolo.length),
    expectedOrdinary,
    'weighted splits keep every other discovered file'
  );
  assert.deepEqual(files, input, 'discovery order is not mutated');
  const actual = partitions.flat();
  assert.equal(actual.length, files.length);
  assert.equal(new Set(actual.map((file) => file.moduleId)).size, files.length);
  assert.deepEqual(
    actual.map((file) => file.moduleId).sort(),
    files.map((file) => file.moduleId).sort()
  );
  for (const target of solo)
    assert.equal(actual.filter((file) => file.moduleId === target.moduleId).length, 1);
  assert.ok(
    partitions
      .slice(1)
      .every((partition) => partition.length !== 1 || partition[0] !== ordinary.at(-2)),
    'the retired timing path is not reserved as its own partition'
  );

  const livePartitions = [];
  for (let index = 1; index <= nanoCorePartitionCount; index++) {
    const sequencer = new CiVitestSequencer({
      config: { root, shard: { index, count: nanoCorePartitionCount } },
    });
    const selected = await sequencer.shard(files);
    livePartitions.push(selected);
    assert.deepEqual(await sequencer.shard(files.slice().reverse()), selected);
  }
  assert.deepEqual(
    livePartitions
      .flat()
      .map((file) => file.moduleId)
      .sort(),
    files.map((file) => file.moduleId).sort()
  );
});

test('fixed CI assignment refuses a missing or duplicate required file before selecting a partition', async () => {
  const root = resolve('apps/nanocore');
  const requiredPaths =
    nanoCoreSoloFiles.length > 0
      ? nanoCoreSoloFiles
      : ['src/storage/worker-retired-workspace-resident-isolation.test.ts'];
  const required = requiredPaths.map((file) => ({
    moduleId: resolve(root, file),
  }));
  const ordinary = { moduleId: resolve(root, 'src/unrelated.test.ts') };
  const reference = new CiVitestSequencer({ config: { root } });
  for (const target of required) {
    assert.throws(() =>
      nanoCorePartitions(
        [...required.filter((file) => file !== target), ordinary],
        root,
        nanoCorePartitionCount,
        (file) => reference.duration(file),
        requiredPaths
      )
    );
    assert.throws(() =>
      nanoCorePartitions(
        [...required, { ...target }, ordinary],
        root,
        nanoCorePartitionCount,
        (file) => reference.duration(file),
        requiredPaths
      )
    );
  }
});

test('measured layout keeps every balanced partition within twenty-five predicted minutes', async () => {
  const root = resolve('apps/nanocore');
  const files = Object.keys(timings.files).map((file) => ({ moduleId: resolve(root, file) }));
  const limitMs = 25 * 60 * 1000;
  for (let index = nanoCoreSoloFiles.length + 1; index <= nanoCorePartitionCount; index++) {
    const sequencer = new CiVitestSequencer({
      config: { root, shard: { index, count: nanoCorePartitionCount } },
    });
    const selected = await sequencer.shard(files);
    const lanes = [0, 0];
    for (const file of await sequencer.sort(selected)) {
      const lane = lanes[0] <= lanes[1] ? 0 : 1;
      lanes[lane] += sequencer.duration(file);
    }
    assert(
      Math.max(...lanes) <= limitMs,
      `nanocore-${index} predicts ${Math.max(...lanes) / 60000} minutes`
    );
  }
});

test('checked-in costs are positive per-file milliseconds with named source batches', () => {
  assert.deepEqual(timings.sourceRuns, [48559635979]);
  assert.equal(Object.keys(timings.files).length, 1023);
  assert(timings.sourceRuns.every(Number.isSafeInteger));
  assert(Number.isSafeInteger(timings.fallbackMs) && timings.fallbackMs > 0);
  assert(Object.keys(timings.files).length > 0);
  for (const [file, ms] of Object.entries(timings.files)) {
    assert.match(file, /^src\/.*\.test\.ts$/);
    assert(Number.isSafeInteger(ms) && ms > 0, file);
  }
});
