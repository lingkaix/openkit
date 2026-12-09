import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const cyclicSchemaOwners = [
  [
    'control-store-checkpoints.js',
    new URL('../apps/nanocore/dist/storage/control-store-checkpoints.js', import.meta.url),
  ],
  [
    'worker-recovery.js',
    new URL('../apps/nanocore/dist/runtime/worker-recovery.js', import.meta.url),
  ],
];

test('checkpoint schema cycle owners initialize without a prewarmed module graph', async (t) => {
  for (const [name, owner] of cyclicSchemaOwners) {
    await t.test(name, () => {
      const result = spawnSync(
        process.execPath,
        ['--input-type=module', '--eval', 'await import(process.argv[1]);', owner.href],
        { encoding: 'utf8', timeout: 30000 }
      );
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      assert.equal(
        result.status,
        0,
        `${name} failed standalone import:
${result.stderr}`
      );
    });
  }
});
