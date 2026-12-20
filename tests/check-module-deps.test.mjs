import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const checker = join(repoRoot, 'scripts/check-module-deps.mjs');

const baseMap = () => ({
  version: 2,
  perimeter: { roots: ['apps/nanocore/src', 'packages'], exclude: ['\\.test\\.ts$', '\\.md$'] },
  modules: [
    {
      id: 'Low',
      responsibility: 'Lowest owner.',
      pathGlobs: ['apps/nanocore/src/low/**'],
      ports: [{ id: 'P01', path: 'apps/nanocore/src/low/port.ts', exports: ['lowPort'] }],
    },
    {
      id: 'High',
      responsibility: 'Consumer owner.',
      pathGlobs: ['apps/nanocore/src/high/**', 'apps/nanocore/src/mixed.ts'],
      ports: [{ id: 'P02', path: 'apps/nanocore/src/high/port.ts', exports: ['highPort'] }],
    },
    {
      id: 'Pkg',
      responsibility: 'Shared package.',
      pathGlobs: ['packages/pkg/**'],
      ports: [{ id: 'P03', path: 'packages/pkg/src/port.ts', exports: ['pkgPort'] }],
    },
  ],
  allowedDependencies: [
    { from: 'High', to: 'Low' },
    { from: 'High', to: 'Pkg' },
    { from: 'Low', to: 'Pkg' },
  ],
});

function fixture(t, { map = baseMap(), files = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'module-deps-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const base = {
    'apps/nanocore/src/low/port.ts':
      'export const lowPort = 1;\nexport const lowInternal = 2;\nexport type LowType = number;\n',
    'apps/nanocore/src/low/inner.ts':
      "import { lowInternal } from './port.js';\nexport const inner = lowInternal;\n",
    'apps/nanocore/src/high/port.ts':
      "import { lowPort } from '../low/port.js';\nexport const highPort = lowPort;\n",
    'apps/nanocore/src/mixed.ts': 'export const mixed = 1;\n',
    'packages/pkg/package.json': JSON.stringify({
      name: '@openkit/pkg',
      exports: { '.': './dist/index.js', './entry': './dist/entry.js' },
    }),
    'packages/pkg/src/index.ts': 'export const pkgIndex = 1;\n',
    'packages/pkg/src/entry.ts': 'export const pkgEntry = 1;\n',
    'packages/pkg/src/port.ts': 'export const pkgPort = 1;\n',
    'packages/pkg/src/deep.ts': 'export const pkgDeep = 1;\n',
  };
  for (const [path, text] of Object.entries({ ...base, ...files })) {
    if (text !== null) write(path, text);
  }
  write('docs/core/module-map.json', `${JSON.stringify(map, null, 2)}\n`);
  return {
    root,
    write,
    run: (...args) =>
      spawnSync(process.execPath, [checker, '--root', root, ...args], { encoding: 'utf8' }),
    keys: () => {
      const result = spawnSync(process.execPath, [checker, '--root', root, '--seed', '--details'], {
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout).keys;
    },
  };
}

test('every perimeter path needs exactly one owner', (t) => {
  const unowned = fixture(t, {
    files: { 'apps/nanocore/src/loose.ts': 'export const loose = 1;\n' },
  });
  const result = unowned.run('--seed');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unowned path apps\/nanocore\/src\/loose\.ts/);

  const map = baseMap();
  map.modules[0].pathGlobs.push('apps/nanocore/src/mixed.ts');
  const doubled = fixture(t, { map });
  const second = doubled.run('--seed');
  assert.equal(second.status, 1);
  assert.match(second.stderr, /path apps\/nanocore\/src\/mixed\.ts has owners High, Low/);

  const excluded = fixture(t, { files: { 'apps/nanocore/src/loose.test.ts': 'export {};\n' } });
  assert.equal(excluded.run('--seed').status, 0);

  const buildLog = fixture(t, { files: { 'apps/nanocore/src/.turbo/turbo-build.log': 'built\n' } });
  assert.equal(buildLog.run('--seed').status, 0);

  const missingExactMap = baseMap();
  missingExactMap.modules[0].pathGlobs.push('apps/nanocore/src/low/deleted.ts');
  const missingExact = fixture(t, { map: missingExactMap }).run('--seed');
  assert.equal(missingExact.status, 1);
  assert.match(
    missingExact.stderr,
    /module Low pathGlob apps\/nanocore\/src\/low\/deleted\.ts does not exist/
  );

  const emptyGlobMap = baseMap();
  emptyGlobMap.modules[0].pathGlobs.push('apps/nanocore/src/empty/**');
  const emptyGlob = fixture(t, { map: emptyGlobMap }).run('--seed');
  assert.equal(emptyGlob.status, 1);
  assert.match(
    emptyGlob.stderr,
    /module Low pathGlob apps\/nanocore\/src\/empty\/\*\* matches no perimeter path/
  );
});

test('an exact path beats a glob and the longest glob prefix wins', (t) => {
  const map = baseMap();
  map.modules[0].pathGlobs.push(
    'apps/nanocore/src/high/deep/**',
    'apps/nanocore/src/high/exact.ts'
  );
  const tree = fixture(t, {
    map,
    files: {
      // Low owns both files, so Low importing High's private file is wrong direction only if High owns it.
      'apps/nanocore/src/high/deep/a.ts': 'export const a = 1;\n',
      'apps/nanocore/src/high/exact.ts': 'export const exact = 1;\n',
      'apps/nanocore/src/low/user.ts':
        "import { a } from '../high/deep/a.js';\nimport { exact } from '../high/exact.js';\nexport const user = a + exact;\n",
    },
  });
  const keys = tree.keys();
  assert.deepEqual(keys.privateImports, {});
  assert.deepEqual(keys.wrongDirection, {});
});

test('only named port exports and package export entries are public', (t) => {
  const tree = fixture(t, {
    files: {
      'apps/nanocore/src/high/user.ts': [
        "import { lowPort, lowInternal } from '../low/port.js';",
        "import type { LowType } from '../low/port.js';",
        "import * as low from '../low/port.js';",
        "import { inner } from '../low/inner.js';",
        "import { pkgIndex } from '@openkit/pkg';",
        "import { pkgEntry } from '@openkit/pkg/entry';",
        "import { pkgDeep } from '@openkit/pkg/src/deep.js';",
        "export const user = async () => [lowPort, lowInternal, low, inner, pkgIndex, pkgEntry, pkgDeep, await import('../low/inner.js')];",
        'export type T = LowType;',
        '',
      ].join('\n'),
    },
  });
  const keys = tree.keys();
  const user = 'apps/nanocore/src/high/user.ts';
  assert.deepEqual(keys.privateImports, {
    [`${user}|apps/nanocore/src/low/port.ts|lowInternal`]: 1,
    [`${user}|apps/nanocore/src/low/port.ts|LowType`]: 1,
    [`${user}|apps/nanocore/src/low/port.ts|*`]: 1,
    [`${user}|apps/nanocore/src/low/inner.ts|inner`]: 1,
    [`${user}|apps/nanocore/src/low/inner.ts|*`]: 1,
    [`${user}|packages/pkg/src/deep.ts|pkgDeep`]: 1,
  });
  assert.deepEqual(keys.wrongDirection, {});
});

test('a package import of an app file is a hard error', (t) => {
  const tree = fixture(t, {
    files: {
      'packages/pkg/src/bad.ts': "export { mixed } from '../../../apps/nanocore/src/mixed.js';\n",
    },
  });
  const result = tree.run('--seed');
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /package packages\/pkg\/src\/bad\.ts imports app file apps\/nanocore\/src\/mixed\.ts/
  );
});

test('an owner pair outside the allowed directions is a wrong-direction key, types included', (t) => {
  const tree = fixture(t, {
    files: {
      'apps/nanocore/src/low/up.ts':
        "import type { highPort } from '../high/port.js';\nexport type Up = typeof highPort;\n",
    },
  });
  const keys = tree.keys();
  assert.deepEqual(keys.wrongDirection, {
    'apps/nanocore/src/low/up.ts|apps/nanocore/src/high/port.ts': 1,
  });
  assert.deepEqual(keys.privateImports, {});
});

test('value imports inside a strongly connected component are cycle edges; type-only edges are not', (t) => {
  const tree = fixture(t, {
    files: {
      'apps/nanocore/src/low/a.ts': "import { b } from './b.js';\nexport const a = () => b;\n",
      'apps/nanocore/src/low/b.ts': "import { a } from './a.js';\nexport const b = () => a;\n",
      'apps/nanocore/src/low/c.ts': "import type { D } from './d.js';\nexport type C = D;\n",
      'apps/nanocore/src/low/d.ts':
        "import type { C } from './c.js';\nexport type D = C | number;\n",
    },
  });
  assert.deepEqual(tree.keys().cycleEdges, {
    'apps/nanocore/src/low/a.ts|apps/nanocore/src/low/b.ts': 1,
    'apps/nanocore/src/low/b.ts|apps/nanocore/src/low/a.ts': 1,
  });
});

test('the baseline rejects new keys and stale allowances, and only shrinks', (t) => {
  const user = 'apps/nanocore/src/high/user.ts';
  const tree = fixture(t, {
    files: {
      [user]: "import { lowInternal } from '../low/port.js';\nexport const user = lowInternal;\n",
    },
  });
  assert.equal(tree.run('--seed').status, 0);
  assert.equal(tree.run().status, 0);
  const baselinePath = join(tree.root, 'scripts/module-boundary-baseline.json');
  const seeded = readFileSync(baselinePath, 'utf8');
  assert.equal(tree.run('--seed').status, 1);

  tree.write(
    user,
    "import { lowInternal } from '../low/port.js';\nimport { inner } from '../low/inner.js';\nexport const user = lowInternal + inner;\n"
  );
  const added = tree.run('--write-baseline');
  assert.equal(added.status, 1);
  assert.match(added.stderr, /new violation privateImports .*low\/inner\.ts\|inner/);
  assert.equal(readFileSync(baselinePath, 'utf8'), seeded);

  tree.write(user, "import { lowPort } from '../low/port.js';\nexport const user = lowPort;\n");
  const stale = tree.run();
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /stale allowance privateImports .*lowInternal/);
  assert.equal(tree.run('--write-baseline').status, 0);
  assert.equal(tree.run().status, 0);
  assert.deepEqual(JSON.parse(readFileSync(baselinePath, 'utf8')).privateImports, {});
});

test('a count-preserving replacement dependency edge fails by identity', (t) => {
  const map = baseMap();
  map.modules[1].ports.push({
    id: 'P04',
    path: 'apps/nanocore/src/high/other.ts',
    exports: ['highOther'],
  });
  const up = 'apps/nanocore/src/low/up.ts';
  const tree = fixture(t, {
    map,
    files: {
      'apps/nanocore/src/high/other.ts': 'export const highOther = 1;\n',
      [up]: "import type { highPort } from '../high/port.js';\nexport type Up = typeof highPort;\n",
    },
  });
  assert.equal(tree.run('--seed').status, 0);
  assert.equal(tree.run().status, 0);
  const baselinePath = join(tree.root, 'scripts/module-boundary-baseline.json');
  const seeded = readFileSync(baselinePath, 'utf8');

  tree.write(
    up,
    "import type { highOther } from '../high/other.js';\nexport type Up = typeof highOther;\n"
  );
  const result = tree.run();
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /new violation wrongDirection apps\/nanocore\/src\/low\/up\.ts\|apps\/nanocore\/src\/high\/other\.ts/
  );
  assert.match(
    result.stderr,
    /stale allowance wrongDirection apps\/nanocore\/src\/low\/up\.ts\|apps\/nanocore\/src\/high\/port\.ts/
  );
  assert.equal(readFileSync(baselinePath, 'utf8'), seeded);
});

test('a port must sit inside its owner and name existing exports', (t) => {
  const map = baseMap();
  map.modules[1].ports[0].path = 'apps/nanocore/src/low/port.ts';
  const foreign = fixture(t, { map });
  assert.match(
    foreign.run('--seed').stderr,
    /port P02 path apps\/nanocore\/src\/low\/port\.ts is owned by Low/
  );

  const second = baseMap();
  second.modules[0].ports[0].exports = ['missingPort'];
  const missing = fixture(t, { map: second });
  assert.match(missing.run('--seed').stderr, /port P01 names missing exports missingPort/);
});

test('a listed bridge file must exist', (t) => {
  const map = baseMap();
  map.bridgeFiles = ['apps/nanocore/src/mixed.ts', 'apps/nanocore/src/gone.ts'];
  const tree = fixture(t, { map });
  const result = tree.run('--seed');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /bridge file apps\/nanocore\/src\/gone\.ts does not exist/);
});

test('a package import of an app file is a hard error even inside one owner', (t) => {
  const map = baseMap();
  map.modules[2].pathGlobs.push('apps/nanocore/src/pkgapp/**');
  const tree = fixture(t, {
    map,
    files: {
      'apps/nanocore/src/pkgapp/helper.ts': 'export const helper = 1;\n',
      'packages/pkg/src/bad.ts':
        "export { helper } from '../../../apps/nanocore/src/pkgapp/helper.js';\n",
    },
  });
  const result = tree.run('--seed');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /package packages\/pkg\/src\/bad\.ts imports app file/);
});

test('an empty import or export list still loads its module', (t) => {
  const tree = fixture(t, {
    files: {
      'apps/nanocore/src/low/a.ts': "import {} from './b.js';\nexport const a = 1;\n",
      'apps/nanocore/src/low/b.ts': "export {} from './a.js';\nexport const b = 1;\n",
      'apps/nanocore/src/low/up.ts': "import {} from '../high/port.js';\nexport const up = 1;\n",
    },
  });
  const keys = tree.keys();
  assert.deepEqual(keys.cycleEdges, {
    'apps/nanocore/src/low/a.ts|apps/nanocore/src/low/b.ts': 1,
    'apps/nanocore/src/low/b.ts|apps/nanocore/src/low/a.ts': 1,
  });
  assert.deepEqual(keys.wrongDirection, {
    'apps/nanocore/src/low/up.ts|apps/nanocore/src/high/port.ts': 1,
  });
  assert.deepEqual(keys.privateImports, {
    'apps/nanocore/src/low/up.ts|apps/nanocore/src/high/port.ts|*': 1,
  });
});

test('require resolves extensionless files and the require export condition', (t) => {
  const map = baseMap();
  map.allowedDependencies[1].targets = ['packages/pkg/src/entry.ts'];
  const tree = fixture(t, {
    map,
    files: {
      'packages/pkg/package.json': JSON.stringify({
        name: '@openkit/pkg',
        exports: { './cond': { require: './src/other.cjs', import: './src/entry.ts' } },
      }),
      'packages/pkg/src/other.cjs': 'module.exports = 17;\n',
      'apps/nanocore/src/high/data.json': '{"marker":17}\n',
      'apps/nanocore/src/high/esm.ts': "export { pkgEntry } from '@openkit/pkg/cond';\n",
      'apps/nanocore/src/high/cjs.ts':
        "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nexport const value = require('@openkit/pkg/cond');\n",
      'apps/nanocore/src/low/data-user.ts':
        "export const marker = require('../high/data').marker;\n",
    },
  });
  const keys = tree.keys();
  assert.deepEqual(keys.wrongDirection, {
    'apps/nanocore/src/high/cjs.ts|packages/pkg/src/other.cjs': 1,
    'apps/nanocore/src/low/data-user.ts|apps/nanocore/src/high/data.json': 1,
  });
});

test('a dot-prefixed path inside the perimeter needs an owner', (t) => {
  const tree = fixture(t, { files: { 'apps/nanocore/src/.well-known/probe.json': '{}\n' } });
  const result = tree.run('--seed');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unowned path apps\/nanocore\/src\/\.well-known\/probe\.json/);
});

test('every owner names a port, and a default export does not satisfy a named port export', (t) => {
  const map = baseMap();
  map.modules[1].ports = [];
  assert.match(fixture(t, { map }).run('--seed').stderr, /module High must name at least one port/);

  const renamed = fixture(t, {
    files: {
      'apps/nanocore/src/low/port.ts':
        'const impl = 1;\nexport const lowInternal = 2;\nexport default function lowPort() { return impl; }\n',
    },
  });
  assert.match(renamed.run('--seed').stderr, /port P01 names missing exports lowPort/);
});

test('Rust crate paths and module declarations follow the owner directions; test items do not', (t) => {
  const map = baseMap();
  map.perimeter.roots.push('apps/nanohost');
  map.modules.push(
    {
      id: 'Provider',
      responsibility: 'Rust provider.',
      pathGlobs: ['apps/nanohost/src/provider.rs', 'apps/nanohost/src/helper.rs'],
      ports: [{ id: 'P04', path: 'apps/nanohost/src/provider.rs', exports: ['Provider'] }],
    },
    {
      id: 'Link',
      responsibility: 'Rust link.',
      pathGlobs: ['apps/nanohost/src/main.rs', 'apps/nanohost/src/link.rs'],
      ports: [{ id: 'P05', path: 'apps/nanohost/src/link.rs', exports: ['connect'] }],
    }
  );
  map.allowedDependencies.push({ from: 'Link', to: 'Provider' });
  const tree = fixture(t, {
    map,
    files: {
      'apps/nanohost/src/main.rs': 'mod link;\nmod provider;\nmod helper;\nfn main() {}\n',
      'apps/nanohost/src/link.rs': 'pub fn connect() { crate::provider::run(); }\n',
      'apps/nanohost/src/provider.rs':
        'pub trait Provider {}\npub fn run() { crate::link::connect(); }\n#[cfg(test)]\nmod tests {\n    use crate::link::connect;\n}\n',
      'apps/nanohost/src/helper.rs':
        'pub fn help() {}\n#[cfg(test)]\nmod tests {\n    fn probe() { crate::link::connect(); }\n}\n',
    },
  });
  const keys = tree.keys();
  assert.deepEqual(keys.rustDirection, {
    'apps/nanohost/src/provider.rs|apps/nanohost/src/link.rs': 1,
  });
  assert.deepEqual(keys.wrongDirection, {});
});

test('a narrowed allowance admits only its importer, target and names through the package export', (t) => {
  const map = baseMap();
  map.modules.push({
    id: 'Guest',
    responsibility: 'Guest helper.',
    pathGlobs: ['packages/guest/**'],
    ports: [{ id: 'P04', path: 'packages/guest/src/port.ts', exports: ['guestPort'] }],
  });
  map.allowedDependencies.push({
    from: 'Guest',
    to: 'Pkg',
    importers: ['packages/guest/src/helper.ts'],
    targets: ['packages/pkg/src/entry.ts'],
    symbols: ['pkgEntry'],
    specifier: '@openkit/pkg/entry',
  });
  const files = {
    'packages/guest/src/port.ts': 'export const guestPort = 1;\n',
    'packages/guest/src/helper.ts':
      "import { pkgEntry } from '@openkit/pkg/entry';\nexport const h = () => pkgEntry();\n",
  };
  assert.deepEqual(fixture(t, { map, files }).keys().wrongDirection, {});

  const misuse = fixture(t, {
    map,
    files: {
      ...files,
      'packages/pkg/src/entry.ts': 'export const pkgEntry = 1;\nexport const other = 2;\n',
      'packages/guest/src/helper.ts':
        "import { pkgEntry, other } from '@openkit/pkg/entry';\nexport const h = () => pkgEntry() + other;\n",
      'packages/guest/src/second.ts':
        "import { pkgEntry } from '@openkit/pkg/entry';\nexport const s = pkgEntry;\n",
      'packages/guest/src/deep.ts':
        "import { pkgEntry } from '../../pkg/src/entry.js';\nexport const d = pkgEntry;\n",
      'packages/guest/src/root.ts':
        "import { pkgIndex } from '@openkit/pkg';\nexport const r = pkgIndex;\n",
    },
  });
  assert.deepEqual(Object.keys(misuse.keys().wrongDirection).sort(), [
    'packages/guest/src/deep.ts|packages/pkg/src/entry.ts',
    'packages/guest/src/helper.ts|packages/pkg/src/entry.ts',
    'packages/guest/src/root.ts|packages/pkg/src/index.ts',
    'packages/guest/src/second.ts|packages/pkg/src/entry.ts',
  ]);

  const heavy = fixture(t, {
    map,
    files: {
      ...files,
      'packages/pkg/src/entry.ts': "export { pkgDeep as pkgEntry } from './deep.js';\n",
    },
  });
  assert.match(
    heavy.run('--seed').stderr,
    /restricted entry packages\/pkg\/src\/entry\.ts imports packages\/pkg\/src\/deep\.ts/
  );

  const outside = baseMap();
  outside.allowedDependencies[0].targets = ['packages/pkg/src/entry.ts'];
  assert.match(
    fixture(t, { map: outside }).run('--seed').stderr,
    /High->Low targets packages\/pkg\/src\/entry\.ts is not a Low path/
  );
});

/** Writer, maintenance route and entry point shared by the registry fixtures. */
const commitTail =
  'const writer = { write: (body) => body() };\nfunction maintain(op) { return op; }\nexport function run(op) { return flush(op); }\n';
const commit = `function flush(op) { return writer.write(() => apply(op)); }\n${commitTail}`;

test('each operation registry key has one deciding owner and the registry has one dispatch site', (t) => {
  const map = baseMap();
  map.operations = {
    registry: {
      path: 'apps/nanocore/src/low/registry.ts',
      name: 'handlers',
      acknowledgement: 'flush',
      transaction: 'write',
      routes: ['maintain'],
    },
    families: ['core', 'workspace'],
    entries: {
      read: { owner: 'Low', files: ['core'] },
      'write-item': { owner: 'High', files: ['workspace'] },
    },
  };
  const registry = (keys, dispatch, tail = '') =>
    `const handlers = {\n${keys}\n};\nfunction apply(op) {\n${dispatch}\n}\n${commit}${tail}`;
  const keys = "  read() { return 1; },\n  'write-item': () => 2,";
  const good = fixture(t, {
    map,
    files: { 'apps/nanocore/src/low/registry.ts': registry(keys, '  return handlers[op]();') },
  });
  assert.equal(good.run('--seed').status, 0);

  const drift = fixture(t, {
    map,
    files: {
      'apps/nanocore/src/low/registry.ts': registry(
        "  read() { return 1; },\n  'erase-item': () => 3,",
        '  if (op === 1) return handlers[op]();\n  return handlers.read();\n  return handlers[op]();'
      ),
    },
  });
  const result = drift.run('--seed');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /operation erase-item has no deciding owner/);
  assert.match(result.stderr, /operation owner entry write-item has no registry key/);
  assert.match(
    result.stderr,
    /operation registry handlers has 3 references besides its declaration; expected 1 dispatch site/
  );

  const unknown = baseMap();
  unknown.operations = {
    ...map.operations,
    entries: { ...map.operations.entries, read: { owner: 'Nobody', files: ['core'] } },
  };
  assert.match(
    fixture(t, { map: unknown }).run('--seed').stderr,
    /operation read owner Nobody is not a module/
  );
});

test('the operation registry stays private and dispatches once inside the acknowledging transaction', (t) => {
  const map = baseMap();
  map.operations = {
    registry: {
      path: 'apps/nanocore/src/low/registry.ts',
      name: 'handlers',
      acknowledgement: 'flush',
      transaction: 'write',
      routes: ['maintain'],
    },
    families: ['core', 'workspace'],
    entries: { read: { owner: 'Low', files: ['core'] }, write: { owner: 'Low', files: ['core'] } },
  };
  const keys = '  read() { return 1; },\n  write() { return 2; },';
  const flush = 'function flush(op) { return writer.write(() => apply(op)); }';
  const run = (text) =>
    fixture(t, { map, files: { 'apps/nanocore/src/low/registry.ts': text } }).run('--seed');
  const exported = run(
    `export const handlers = {\n${keys}\n};\nfunction apply(op) { return handlers[op](); }\n${flush}\n${commitTail}`
  );
  assert.match(exported.stderr, /operation registry handlers is exported/);
  const listed = run(
    `const handlers = {\n${keys}\n};\nfunction apply(op) { return handlers[op](); }\n${flush}\n${commitTail}export { handlers as table };\n`
  );
  assert.match(listed.stderr, /operation registry handlers is exported/);
  const second = run(
    `const handlers = {\n${keys}\n};\nfunction apply(op) { return handlers[op](); }\n${flush}\n${commitTail}export function direct(op) { return apply(op); }\n`
  );
  assert.match(second.stderr, /operation dispatch apply must have one call, inside flush; found 2/);
  const outside = run(
    `const handlers = {\n${keys}\n};\nfunction apply(op) { return handlers[op](); }\n${commitTail}export function quick(op) { return apply(op); }\n`
  );
  assert.match(
    outside.stderr,
    /operation dispatch apply must have one call, inside flush; found 1 in quick/
  );
  const leaked = run(
    `const handlers = {\n${keys}\n};\nexport function apply(op) { return handlers[op](); }\n${flush}\n${commitTail}`
  );
  assert.match(leaked.stderr, /operation dispatch must sit in a private named function/);
  const early = run(
    `const handlers = {\n${keys}\n};\nfunction apply(op) { return handlers[op](); }\nfunction flush(op) { const reply = apply(op); return writer.write(() => reply); }\n${commitTail}`
  );
  assert.match(
    early.stderr,
    /operation dispatch apply must run inside the callback of write\(\.\.\.\) in flush/
  );
  assert.equal(
    run(
      `const handlers = {\n${keys}\n};\nfunction apply(op) { return handlers[op](); }\n${flush}\n${commitTail}`
    ).status,
    0
  );
});

test('each operation and request subkind declares file families that its guards admit and the route that acknowledges it', (t) => {
  const map = baseMap();
  const handlers =
    "const handlers = {\n  read(owner) { if (owner.scopeDb?.scope !== 'core') throw new Error(); return 1; },\n  move(owner, request) {\n    if (request.input.kind === 'stage') {\n      if (owner.scopeDb?.scope !== 'user') throw new Error();\n      return 1;\n    }\n    if (owner.scopeDb?.scope !== 'workspace') throw new Error();\n    return 2;\n  },\n};\nfunction apply(op, owner, request) { return handlers[op](owner, request); }\nfunction flush(op, owner, request) { return writer.write(() => apply(op, owner, request)); }\nconst writer = { write: (body) => body() };\nfunction maintain(value) { return value; }\nexport function onMessage(value, owner) {\n  if (value.operation === 'move' && value.input.kind === 'stage') {\n    maintain(value);\n    return;\n  }\n  return flush(value.operation, owner, value);\n}\n";
  const run = (entries, families = ['core', 'workspace', 'user']) => {
    map.operations = {
      registry: {
        path: 'apps/nanocore/src/low/registry.ts',
        name: 'handlers',
        acknowledgement: 'flush',
        transaction: 'write',
        routes: ['maintain'],
      },
      families,
      entries,
    };
    return fixture(t, { map, files: { 'apps/nanocore/src/low/registry.ts': handlers } }).run(
      '--seed'
    );
  };
  const entries = {
    read: { owner: 'Low', files: ['core'] },
    move: { owner: 'Low', files: ['workspace'] },
    'move/stage': { owner: 'High', files: ['user'], acknowledgement: 'maintain' },
  };
  const good = run(entries);
  assert.equal(good.status, 0, good.stderr);
  const nested = (text) =>
    handlers.replace(
      "  if (value.operation === 'move' && value.input.kind === 'stage') {\n    maintain(value);\n    return;\n  }\n",
      text
    );
  const runText = (text, declared = entries) => {
    map.operations.entries = declared;
    return fixture(t, { map, files: { 'apps/nanocore/src/low/registry.ts': text } }).run('--seed');
  };
  const split = nested(
    "  if (value.operation === 'move') {\n    if (value.input.kind === 'stage') {\n      maintain(value);\n      return;\n    }\n  } else if (value.operation === 'close') {\n    maintain(value);\n    return;\n  }\n"
  );
  assert.notEqual(split, handlers);
  const splitResult = runText(split);
  assert.equal(splitResult.status, 0, splitResult.stderr);
  assert.match(
    runText(split, { read: entries.read, move: entries.move }).stderr,
    /operation move\/stage is acknowledged by maintain before dispatch; its entry declares flush/
  );
  const wrongFamily = run({ ...entries, read: { owner: 'Low', files: ['workspace'] } });
  assert.match(
    wrongFamily.stderr,
    /operation read declares file families workspace; its handler refuses workspace/
  );
  const wrongSubkindFamily = run({
    ...entries,
    'move/stage': { owner: 'High', files: ['workspace'], acknowledgement: 'maintain' },
  });
  assert.match(
    wrongSubkindFamily.stderr,
    /operation move\/stage declares file families workspace; its handler refuses workspace/
  );
  const lostOverride = run({ read: entries.read, move: entries.move });
  assert.match(
    lostOverride.stderr,
    /operation move\/stage is acknowledged by maintain before dispatch; its entry declares flush/
  );
  assert.match(
    lostOverride.stderr,
    /operation move\/stage declares file families workspace; its handler refuses workspace/
  );
  const wrongAck = run({ ...entries, read: { ...entries.read, acknowledgement: 'maintain' } });
  assert.match(
    wrongAck.stderr,
    /operation read declares acknowledgement maintain; no route in apps\/nanocore\/src\/low\/registry\.ts sends it there/
  );
  const unknownAck = run({
    ...entries,
    'move/stage': { owner: 'High', files: ['user'], acknowledgement: 'commitElsewhere' },
  });
  assert.match(
    unknownAck.stderr,
    /operation move\/stage acknowledgement commitElsewhere is not a declared route of apps\/nanocore\/src\/low\/registry\.ts/
  );
  const unknownKind = run({
    ...entries,
    'move/commit': { owner: 'Low', files: ['workspace'] },
  });
  assert.match(
    unknownKind.stderr,
    /operation move\/commit subkind commit appears in no perimeter source/
  );
  const undeclared = run({ ...entries, move: { owner: 'Low', files: ['archive'] } });
  assert.match(undeclared.stderr, /operation move file family archive is not declared/);
});

test('package export patterns resolve to the most specific match, as Node does', (t) => {
  const map = baseMap();
  map.allowedDependencies[1].targets = ['packages/pkg/src/legacy/x.ts'];
  const tree = fixture(t, {
    map,
    files: {
      'packages/pkg/package.json': JSON.stringify({
        name: '@openkit/pkg',
        exports: { './r/*': './src/*.js', './r/legacy/*': './src/old-*.js' },
      }),
      'packages/pkg/src/legacy/x.ts': 'export const x = 1;\n',
      'packages/pkg/src/old-x.ts': 'export const x = 2;\n',
      'apps/nanocore/src/high/user.ts':
        "import { x } from '@openkit/pkg/r/legacy/x';\nexport const u = x;\n",
    },
  });
  assert.deepEqual(tree.keys().wrongDirection, {
    'apps/nanocore/src/high/user.ts|packages/pkg/src/old-x.ts': 1,
  });
});

test('a restricted name resolves through its exact package export, and its importer may only call it', (t) => {
  const map = baseMap();
  map.modules.push({
    id: 'Guest',
    responsibility: 'Guest helper.',
    pathGlobs: ['packages/guest/**'],
    ports: [{ id: 'P04', path: 'packages/guest/src/port.ts', exports: ['guestPort'] }],
  });
  map.allowedDependencies.push({
    from: 'Guest',
    to: 'Pkg',
    importers: ['packages/guest/src/helper.ts'],
    targets: ['packages/pkg/src/entry.ts'],
    symbols: ['pkgEntry'],
    specifier: '@openkit/pkg/entry',
  });
  const files = {
    'packages/pkg/package.json': JSON.stringify({
      name: '@openkit/pkg',
      exports: {
        '.': './dist/index.js',
        './entry': './dist/entry.js',
        './alias': './dist/entry.js',
      },
    }),
    'packages/guest/src/port.ts': 'export const guestPort = 1;\n',
  };
  const alias = fixture(t, {
    map,
    files: {
      ...files,
      'packages/guest/src/helper.ts':
        "import { pkgEntry } from '@openkit/pkg/alias';\nexport const h = pkgEntry + 1;\n",
    },
  });
  assert.deepEqual(Object.keys(alias.keys().wrongDirection), [
    'packages/guest/src/helper.ts|packages/pkg/src/entry.ts',
  ]);
  const helper = (text) =>
    fixture(t, {
      map,
      files: {
        ...files,
        'packages/guest/src/helper.ts': text,
        'packages/guest/src/other.ts': "export * from './helper.js';\n",
      },
    }).run('--seed');
  assert.equal(
    helper(
      "import { pkgEntry } from '@openkit/pkg/entry';\nexport function make() { return pkgEntry(); }\n"
    ).status,
    0
  );
  for (const form of [
    "export { pkgEntry } from '@openkit/pkg/entry';",
    "export * from '@openkit/pkg/entry';",
    "import * as all from '@openkit/pkg/entry';\nexport const make = () => all.pkgEntry();",
    "import { pkgEntry } from '@openkit/pkg/entry';\nexport { pkgEntry };",
    "import { pkgEntry } from '@openkit/pkg/entry';\nexport { pkgEntry as other };",
    "import { pkgEntry } from '@openkit/pkg/entry';\nexport const other = pkgEntry;",
    "import { pkgEntry } from '@openkit/pkg/entry';\nexport default pkgEntry;",
    "import { pkgEntry } from '@openkit/pkg/entry';\nexport const operations = { pkgEntry };",
    "import { pkgEntry } from '@openkit/pkg/entry';\nexport const operations = { make: pkgEntry };",
    "import { pkgEntry } from '@openkit/pkg/entry';\nregister(pkgEntry);",
  ]) {
    assert.match(
      helper(form).stderr,
      /restricted name pkgEntry escapes packages\/guest\/src\/helper\.ts; only a direct call in that file may use it/,
      form
    );
  }
  const call =
    "import { pkgEntry } from '@openkit/pkg/entry';\nexport const h = () => pkgEntry();\n";
  const unexported = fixture(t, {
    map,
    files: {
      ...files,
      'packages/pkg/package.json': JSON.stringify({
        name: '@openkit/pkg',
        exports: { '.': './dist/index.js', './alias': './dist/entry.js' },
      }),
      'packages/guest/src/helper.ts': call,
    },
  });
  assert.match(
    unexported.run('--seed').stderr,
    /restricted specifier @openkit\/pkg\/entry does not resolve through a package export to packages\/pkg\/src\/entry\.ts/
  );
  const renamed = fixture(t, {
    map,
    files: {
      ...files,
      'packages/pkg/src/entry.ts': 'export const pkgOther = 1;\n',
      'packages/guest/src/helper.ts': call,
    },
  });
  assert.match(
    renamed.run('--seed').stderr,
    /restricted target packages\/pkg\/src\/entry\.ts does not export pkgEntry/
  );
  const unnamed = baseMap();
  unnamed.allowedDependencies[0].symbols = ['lowPort'];
  unnamed.allowedDependencies[0].targets = ['apps/nanocore/src/low/port.ts'];
  assert.match(
    fixture(t, { map: unnamed }).run('--seed').stderr,
    /symbols need names, targets, importers and a specifier/
  );
});
