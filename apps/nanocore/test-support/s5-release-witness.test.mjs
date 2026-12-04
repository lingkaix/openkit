import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('../', import.meta.url));
const witnessFile = 'src/runtime/worker-first-release-faults.test.ts';

test('a wrong first successor store pin fails each S5 witness suite', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'openkit-s5-release-witness-'));
  try {
    const config = join(temporary, 'vitest.config.mjs');
    writeFileSync(
      config,
      String.raw`import base from ${JSON.stringify(join(app, 'vitest.config.ts'))};

export default {
  ...base,
  plugins: [{
    name: 's5-wrong-first-successor-pin',
    enforce: 'pre',
    transform(source, id) {
      if (!id.endsWith('/${witnessFile}')) return;
      // Use the reviewer's mutation at both setup sites. The first site covers C1a and C1b.
      const firstReady = /((?:s3S5Witness|it\.fails)\(\s*[\x60']closure [25][^\n]*[\s\S]*?cold1\.connect\(S3_SUCCESSOR_EPOCH, )S3_STORE_ID/g;
      let changed = 0;
      const mutated = source.replace(firstReady, (_, prefix) => {
        changed += 1;
        return prefix + 'S3_REPLACED_STORE_ID';
      });
      if (changed !== 2) throw new Error('Expected both first-successor readiness calls.');
      return mutated;
    },
  }],
};`
    );
    const result = spawnSync(
      'pnpm',
      [
        'exec',
        'vitest',
        'run',
        '--config',
        config,
        witnessFile,
        '--maxWorkers=1',
        '--no-color',
        '-t',
        'S5 releases|S5 covers',
      ],
      { cwd: app, encoding: 'utf8', timeout: 180_000 }
    );
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.equal(result.status, 1, output);
    assert.match(output, /Failed Suites 3/);
    const failedSuites = output.split('\n').filter((line) => /^\s*FAIL\s/.test(line));
    for (const witness of ['closure 2 (C1a)', 'closure 2 (C1b)', 'closure 5: S5 covers']) {
      assert.ok(
        failedSuites.some((line) => line.includes(witness)),
        `Missing failed suite for ${witness}\n${output}`
      );
    }
    assert.match(output, /expected \{ status: 409[^\n]+status: 204/);
    assert.match(output, /NanoHost RuntimeTarget receipt store does not match\./);
    assert.match(output, /Tests\s+\d+ skipped \(\d+\)/);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
