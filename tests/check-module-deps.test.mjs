import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const checker = join(repoRoot, 'scripts/check-module-deps.mjs');

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'module-deps-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };

  write('apps/nanocore/src/kernel.ts', 'export function kernel() { return 1; }\n');
  write(
    'apps/nanocore/src/owner.ts',
    "import { kernel } from './kernel.js';\nexport function owner() { return kernel(); }\n"
  );
  write('apps/nanocore/src/internal.ts', 'export function internal() { return 1; }\n');
  write(
    'apps/nanocore/src/consumer.ts',
    "import { owner } from './owner.js';\nimport { internal } from './internal.js';\nexport function consumer() { return owner() + internal(); }\n"
  );
  write('apps/nanocore/src/reexporter.ts', "export { owner } from './owner.js';\n");
  write(
    'apps/nanocore/src/dynamic.ts',
    "export function dynamic() { return import('./owner.js'); }\n"
  );
  write('apps/nanocore/src/both.ts', 'export function both() { return 1; }\n');
  write('apps/nanocore/src/unmapped.ts', 'export function unmapped() { return 1; }\n');
  for (const id of ['m4', 'm5', 'm6', 'm7']) {
    write(`apps/nanocore/src/${id}.ts`, `export function ${id}Entry() { return 1; }\n`);
  }
  write('apps/nanohost/src/epoch_coordinator.rs', 'pub struct EpochCoordinator;\n');
  write('apps/nanocore/src/test-support/stock.ts', 'export function stockPeer() { return 1; }\n');

  const entry = (name, path, line = 1, kind = 'function') => ({ name, kind, path, line });
  const module = (id, pathGlobs, publicEntryPoints, ownedObjects = []) => ({
    id,
    name: `${id} fixture`,
    pathGlobs,
    ownedObjects,
    publicEntryPoints,
  });
  const map = {
    version: 1,
    sourceRoot: 'apps/nanocore/src',
    modules: [
      module(
        'M1',
        ['apps/nanocore/src/kernel.ts', 'apps/nanocore/src/both.ts'],
        [entry('kernel', 'apps/nanocore/src/kernel.ts')]
      ),
      module(
        'M2',
        [
          'apps/nanocore/src/owner.ts',
          'apps/nanocore/src/internal.ts',
          'apps/nanocore/src/both.ts',
        ],
        [entry('owner', 'apps/nanocore/src/owner.ts', 2)],
        ['Workspace']
      ),
      module(
        'M3',
        [
          'apps/nanocore/src/consumer.ts',
          'apps/nanocore/src/reexporter.ts',
          'apps/nanocore/src/dynamic.ts',
        ],
        [entry('consumer', 'apps/nanocore/src/consumer.ts', 3)],
        ['Turn']
      ),
      module('M4', ['apps/nanocore/src/m4.ts'], [entry('m4Entry', 'apps/nanocore/src/m4.ts')]),
      module('M5', ['apps/nanocore/src/m5.ts'], [entry('m5Entry', 'apps/nanocore/src/m5.ts')]),
      module('M6', ['apps/nanocore/src/m6.ts'], [entry('m6Entry', 'apps/nanocore/src/m6.ts')]),
      module('M7', ['apps/nanocore/src/m7.ts'], [entry('m7Entry', 'apps/nanocore/src/m7.ts')]),
      module(
        'M8',
        ['apps/nanohost/src/epoch_coordinator.rs'],
        [entry('EpochCoordinator', 'apps/nanohost/src/epoch_coordinator.rs', 1, 'class')]
      ),
      module(
        'M9',
        ['apps/nanocore/src/test-support/stock.ts'],
        [entry('stockPeer', 'apps/nanocore/src/test-support/stock.ts')]
      ),
    ],
    allowedDependencies: [{ from: 'M2', to: 'M1' }],
  };
  const mapPath = join(root, 'module-map.json');
  writeFileSync(mapPath, `${JSON.stringify(map, null, 2)}\n`);
  return { root, mapPath, map };
}

function runChecker(root, mapPath) {
  const result = spawnSync(process.execPath, [checker, '--root', root, '--map', mapPath], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  return result;
}

test('module dependency checker accepts a valid fixture and prints owned counts', (t) => {
  const { root, mapPath } = makeFixture(t);
  const result = runChecker(root, mapPath);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    filesWithoutModule: 1,
    filesInTwoModules: 1,
    forbiddenEdges: 3,
    nonPublicCrossModuleImports: 1,
  });
});

test('module dependency checker rejects a missing or empty source root', (t) => {
  const missing = makeFixture(t);
  missing.map.sourceRoot = 'missing-graph-root';
  writeFileSync(missing.mapPath, `${JSON.stringify(missing.map, null, 2)}\n`);
  const missingResult = runChecker(missing.root, missing.mapPath);
  assert.equal(missingResult.status, 1);
  assert.match(missingResult.stderr, /sourceRoot does not exist: missing-graph-root/u);
  assert.equal(missingResult.stdout, '');

  const empty = makeFixture(t);
  mkdirSync(join(empty.root, 'empty-graph-root'));
  empty.map.sourceRoot = 'empty-graph-root';
  writeFileSync(empty.mapPath, `${JSON.stringify(empty.map, null, 2)}\n`);
  const emptyResult = runChecker(empty.root, empty.mapPath);
  assert.equal(emptyResult.status, 1);
  assert.match(emptyResult.stderr, /sourceRoot has no files: empty-graph-root/u);
  assert.equal(emptyResult.stdout, '');
});

test('module dependency checker rejects a missing cited path', (t) => {
  const { root, mapPath, map } = makeFixture(t);
  map.modules[0].publicEntryPoints[0].path = 'apps/nanocore/src/missing.ts';
  writeFileSync(mapPath, `${JSON.stringify(map, null, 2)}\n`);
  const result = runChecker(root, mapPath);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cited path does not exist: apps\/nanocore\/src\/missing\.ts/u);
  assert.equal(result.stdout, '');
});
