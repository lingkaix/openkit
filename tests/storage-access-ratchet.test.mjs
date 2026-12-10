import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as storageAccessValidator from '../scripts/validate-storage-access.mjs';
import { scanStorageAccess, storageAccessSites } from '../scripts/validate-storage-access.mjs';

const script = fileURLToPath(new URL('../scripts/validate-storage-access.mjs', import.meta.url));
const path = 'apps/example/src/storage.ts';

test('tracks SQLite aliases, require and filesystem promises/handle writes', () => {
  const sites = storageAccessSites(
    path,
    `
    import DB from 'better-sqlite3';
    import { DatabaseSync as Native } from 'node:sqlite';
    import * as fs from 'node:fs';
    import { writeFile as save } from 'node:fs/promises';
    const Database = DB;
    const Other = require('better-sqlite3');
    const { renameSync: move } = require('fs');
    const promises = fs.promises;
    const handle = await promises.open(file, 'r');
    new Database(file); new Other(file); new Native(file);
    save(file, data); move(source, target); promises.appendFile(file, data);
    handle.write(data); fs.openSync(file, 'r+');
  `
  );
  assert.deepEqual(
    Object.keys(sites)
      .map((key) => key.split('\t')[1])
      .sort(),
    [
      'sqlite',
      'sqlite',
      'sqlite',
      'fs:writeFile',
      'fs:renameSync',
      'fs:appendFile',
      'fs:write',
      'fs:openSync',
    ].sort()
  );
});

test('read-only calls, flags, inert text and formatting do not spend allowances', () => {
  const prefix = "import fs from 'node:fs'; import { open as read } from 'node:fs/promises';";
  assert.deepEqual(
    storageAccessSites(
      path,
      `${prefix}
    fs.readFileSync(file); read(file, 'r'); read(file, 'sr'); fs.openSync(file, fs.constants.O_RDONLY);
    fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const text = 'fs.writeFileSync(file, data)'; // new Database(file)
  `
    ),
    {}
  );
  assert.deepEqual(
    storageAccessSites(path, `${prefix} fs.writeFileSync(file,data);`),
    storageAccessSites(path, `${prefix}\n fs.writeFileSync( /* ignored */ file, data );`)
  );
  assert.equal(
    Object.keys(storageAccessSites(path, `${prefix} fs.openSync(file, flags);`)).length,
    1
  );
});

test('only the exact physical owner is exempt for its own operation', () => {
  const source =
    "import DB from 'better-sqlite3'; import fs from 'node:fs'; new DB(file); fs.rmSync(file);";
  assert.equal(
    Object.keys(storageAccessSites('apps/nanocore/src/storage/control-store-worker.ts', source))
      .length,
    1
  );
  assert.equal(Object.keys(storageAccessSites('packages/storage/src/local.ts', source)).length, 1);
  assert.equal(
    Object.keys(storageAccessSites('apps/nanocore/src/storage/another.ts', source)).length,
    2
  );
});

test('CLI refuses new sites, duplicate increases and growing refresh; removed sites must shrink', () => {
  const root = mkdtempSync(join(tmpdir(), 'storage-access-ratchet-'));
  const put = (name, text) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  };
  const run = (...args) =>
    spawnSync(process.execPath, [script, '--root', root, ...args], { encoding: 'utf8' });
  try {
    mkdirSync(join(root, 'packages'));
    const original = "import fs from 'node:fs'; fs.writeFileSync(file, data);";
    put(path, original);
    put('apps/example/test-support/setup.ts', "import fs from 'node:fs'; fs.rmSync(file);");
    put('apps/example/src/fixtures/input.ts', "import fs from 'node:fs'; fs.rmSync(file);");
    put('apps/example/src/value.test.ts', "import fs from 'node:fs'; fs.rmSync(file);");
    const baselinePath = 'scripts/storage-access-baseline.json';
    const moduleDomains = {
      artifacts: { exports: 0, crossDirectoryImports: 0 },
      'artifact-zip-snapshots': { exports: 0, crossDirectoryImports: 0 },
      ...otherClosedDomains(),
    };
    put(
      baselinePath,
      `${JSON.stringify({ version: 2, sites: scanStorageAccess(root), moduleDomains })}\n`
    );
    assert.equal(Object.keys(scanStorageAccess(root)).length, 1);
    assert.equal(run().status, 0);
    put(path, `${original} fs.writeFileSync(file, data);`);
    assert.match(run().stderr, /New\/increased/);
    const before = readFileSync(join(root, baselinePath), 'utf8');
    assert.equal(run('--refresh-shrink').status, 1);
    assert.equal(readFileSync(join(root, baselinePath), 'utf8'), before);
    put(path, original);
    put('packages/new.ts', "import { mkdir as make } from 'node:fs/promises'; make(directory);");
    assert.equal(run().status, 1);
    put('packages/new.ts', "import fs from 'node:fs'; fs.readFileSync(file);");
    assert.equal(run().status, 0);
    put(path, 'export const removed = true;');
    assert.match(run().stderr, /run --refresh-shrink/);
    assert.equal(run('--refresh-shrink').status, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(root, baselinePath), 'utf8')).sites, {});
    assert.equal(run().status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Zero ceilings for the closed domains these fixtures do not populate. */
const otherClosedDomains = () => ({
  catalog: { exports: 0, crossDirectoryImports: 0 },
  policy: { exports: 0, crossDirectoryImports: 0 },
  'scheduler-recurring': { exports: 0, crossDirectoryImports: 0 },
  'worker-runtime': { exports: 0, crossDirectoryImports: 0 },
});

const artifactsPath = 'apps/nanocore/src/storage/artifacts';
const consumersPath = 'apps/nanocore/src/consumers';
const domainBaselinePath = 'scripts/storage-access-baseline.json';
const zeroCeilings = () => ({
  artifacts: { exports: 0, crossDirectoryImports: 0 },
  'artifact-zip-snapshots': { exports: 0, crossDirectoryImports: 0 },
  ...otherClosedDomains(),
});
const ceilingsFor = (
  artifacts,
  artifactZipSnapshots = { exports: 0, crossDirectoryImports: 0 }
) => ({
  artifacts,
  'artifact-zip-snapshots': artifactZipSnapshots,
  ...otherClosedDomains(),
});
const combinedOutput = (result) => `${result.stdout}${result.stderr}`;

/**
 * Builds one isolated repository tree with a v2 baseline writer and the same CLI invocation shape
 * as the existing ratchet case; cleanup runs even when an assertion fails.
 */
function withTree(work) {
  const root = mkdtempSync(join(tmpdir(), 'storage-access-domains-'));
  mkdirSync(join(root, 'packages'), { recursive: true });
  const put = (name, text) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  };
  const run = (...args) =>
    spawnSync(process.execPath, [script, '--root', root, ...args], { encoding: 'utf8' });
  const writeBaseline = (moduleDomains, extra = {}) =>
    put(
      domainBaselinePath,
      `${JSON.stringify({ version: 2, sites: {}, moduleDomains, ...extra }, null, 2)}\n`
    );
  try {
    work({ root, put, run, writeBaseline });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Measures domains through the validator export this feature must add. */
function measureDomains(root) {
  assert.equal(
    typeof storageAccessValidator.measureModuleDomains,
    'function',
    'scripts/validate-storage-access.mjs must export measureModuleDomains'
  );
  return storageAccessValidator.measureModuleDomains(root);
}

test('domain exports count each export form and the schema review file', () => {
  withTree(({ root, put }) => {
    put(
      `${artifactsPath}/forms.ts`,
      `export const alpha = 1;
export function beta() { return 1; }
export class Gamma {}
export interface Delta { value: number }
export type Epsilon = string;
const internal = 1;
export { internal as exposed };
export default function make() {}
`
    );
    put('apps/nanocore/src/storage/schema/artifact-reviews.ts', 'export const review = 1;\n');
    assert.deepEqual(measureDomains(root).artifacts, {
      exports: 8,
      crossDirectoryImports: 0,
      externalImporters: 0,
    });
  });
});

test('domain exports count named lists, re-exports and star re-exports', () => {
  withTree(({ root, put }) => {
    put(
      `${artifactsPath}/base.ts`,
      `export const baseValue = 1;
export interface BaseShape { id: string }
`
    );
    put(
      `${artifactsPath}/named.ts`,
      `const a = 1;
const b = 2;
export { a, b as c };
`
    );
    put(`${artifactsPath}/reexport.ts`, "export { baseValue, BaseShape } from './base.js';\n");
    put(`${artifactsPath}/star.ts`, "export * from './base.js';\n");
    assert.deepEqual(measureDomains(root).artifacts, {
      exports: 8,
      crossDirectoryImports: 0,
      externalImporters: 0,
    });
  });
});

test('domain exports include reachable private types transitively', () => {
  withTree(({ root, put }) => {
    put(
      `${artifactsPath}/types.ts`,
      `interface ExplicitResult { ok: boolean }
interface InferredResult { ok: boolean }
interface Leaf { n: number }
interface Middle { leaf: Leaf }
type Choice = Leaf | { text: string };
interface Box<T> { value: T }
export interface Payload { middle: Middle; choice: Choice; box: Box<Leaf> }
export function explicit(): ExplicitResult { return { ok: true }; }
export function inferred() { return { ok: true } as InferredResult; }
`
    );
    assert.deepEqual(measureDomains(root).artifacts, {
      exports: 9,
      crossDirectoryImports: 0,
      externalImporters: 0,
    });
  });
});

test('domain exports ignore body-only types and runtime typeof values', () => {
  withTree(({ root, put }) => {
    put(
      `${artifactsPath}/surface.ts`,
      `interface LocalOnly { x: number }
const shape = { parse: (value: unknown) => value as number };
export function bodyOnly(): number { const local: LocalOnly = { x: 1 }; return local.x; }
export type InferredShape = typeof shape;
`
    );
    assert.deepEqual(measureDomains(root).artifacts, {
      exports: 2,
      crossDirectoryImports: 0,
      externalImporters: 0,
    });
  });
});

test('non-exported reachable types keep export counts unchanged', () => {
  withTree(({ root, put }) => {
    put(
      `${artifactsPath}/result.ts`,
      `export interface Item { id: string }
export interface Result { item: Item }
`
    );
    assert.equal(measureDomains(root).artifacts.exports, 2);
  });
  withTree(({ root, put }) => {
    put(
      `${artifactsPath}/result.ts`,
      `interface Item { id: string }
export interface Result { item: Item }
`
    );
    assert.equal(measureDomains(root).artifacts.exports, 2);
  });
});

test('cross-directory imports count unique importer and target pairs', () => {
  withTree(({ root, put }) => {
    put(`${artifactsPath}/target.ts`, 'export const target = 1;\n');
    put(`${artifactsPath}/other.ts`, 'export const other = 2;\n');
    put(
      `${consumersPath}/one.ts`,
      `import { target } from '../storage/artifacts/target.js';
import { target as again } from '../storage/artifacts/target.js';
import { other } from '../storage/artifacts/other.js';
void target; void again; void other;
`
    );
    put(
      `${consumersPath}/two.ts`,
      "import { target } from '../storage/artifacts/target.js';\nvoid target;\n"
    );
    assert.deepEqual(measureDomains(root).artifacts, {
      exports: 2,
      crossDirectoryImports: 3,
      externalImporters: 2,
    });
  });
});

test('cross-directory imports count type-only, re-export, typeof and dynamic forms', () => {
  withTree(({ root, put }) => {
    put(
      `${artifactsPath}/target.ts`,
      `export interface Target { id: string }
export const target: Target = { id: 'x' };
`
    );
    put(
      `${consumersPath}/static.ts`,
      "import { target } from '../storage/artifacts/target.js';\nvoid target;\n"
    );
    put(
      `${consumersPath}/typed.ts`,
      "import type { Target } from '../storage/artifacts/target.js';\nexport type Copy = Target;\n"
    );
    put(
      `${consumersPath}/reexport.ts`,
      "export { target } from '../storage/artifacts/target.js';\n"
    );
    put(
      `${consumersPath}/typeof.ts`,
      "export type Lookup = typeof import('../storage/artifacts/target.js');\n"
    );
    put(`${consumersPath}/dynamic.ts`, "void import('../storage/artifacts/target.js');\n");
    put(
      `${consumersPath}/require.ts`,
      "const loaded = require('../storage/artifacts/target.js');\nvoid loaded;\n"
    );
    assert.deepEqual(measureDomains(root).artifacts, {
      exports: 2,
      crossDirectoryImports: 6,
      externalImporters: 6,
    });
  });
});

test('same-directory importers raise only the external importer count', () => {
  withTree(({ root, put }) => {
    put(
      `${artifactsPath}/zip-snapshot.ts`,
      "import { cache } from './artifact-folder-cache.js';\nexport const zip = cache;\n"
    );
    put(`${artifactsPath}/artifact-folder-cache.ts`, 'export const cache = 1;\n');
    put(
      `${artifactsPath}/reader.ts`,
      "import { zip } from './zip-snapshot.js';\nexport const read = zip;\n"
    );
    const domains = measureDomains(root);
    assert.deepEqual(domains['artifact-zip-snapshots'], {
      exports: 2,
      crossDirectoryImports: 0,
      externalImporters: 1,
    });
    assert.deepEqual(domains.artifacts, {
      exports: 1,
      crossDirectoryImports: 0,
      externalImporters: 0,
    });
  });
});

test('test files, fixtures and test support never count as importers', () => {
  withTree(({ root, put }) => {
    put(`${artifactsPath}/target.ts`, 'export const target = 1;\n');
    put(`${artifactsPath}/target.test.ts`, "import { target } from './target.js';\nvoid target;\n");
    put(
      `${consumersPath}/fixtures/sample.ts`,
      "import { target } from '../../storage/artifacts/target.js';\nvoid target;\n"
    );
    put(
      `${consumersPath}/test-support/setup.ts`,
      "import { target } from '../../storage/artifacts/target.js';\nvoid target;\n"
    );
    assert.deepEqual(measureDomains(root).artifacts, {
      exports: 1,
      crossDirectoryImports: 0,
      externalImporters: 0,
    });
  });
});

test('untracked production files count as importers', () => {
  withTree(({ root, put }) => {
    put(`${artifactsPath}/target.ts`, 'export const target = 1;\n');
    put(
      'packages/fresh/src/new-file.ts',
      "import { target } from '../../../apps/nanocore/src/storage/artifacts/target.js';\nvoid target;\n"
    );
    assert.deepEqual(measureDomains(root).artifacts, {
      exports: 1,
      crossDirectoryImports: 1,
      externalImporters: 1,
    });
  });
});

test('directory index specifiers resolve to domain files', () => {
  withTree(({ root, put }) => {
    put(`${artifactsPath}/index.ts`, 'export const entry = 1;\n');
    put(
      `${consumersPath}/via-index.ts`,
      "import { entry } from '../storage/artifacts';\nvoid entry;\n"
    );
    assert.deepEqual(measureDomains(root).artifacts, {
      exports: 1,
      crossDirectoryImports: 1,
      externalImporters: 1,
    });
  });
});

test('CLI fails on export growth alone naming the domain', () => {
  withTree(({ put, run, writeBaseline }) => {
    put(`${artifactsPath}/growth.ts`, 'export const a = 1;\nexport const b = 2;\n');
    writeBaseline(ceilingsFor({ exports: 1, crossDirectoryImports: 0 }));
    const result = run();
    assert.equal(result.status, 1);
    const text = combinedOutput(result);
    assert.match(text, /artifacts/);
    assert.match(text, /(?:exports|\bE\b)/);
  });
});

test('CLI fails on cross-directory import growth alone', () => {
  withTree(({ put, run, writeBaseline }) => {
    put(`${artifactsPath}/target.ts`, 'export const target = 1;\n');
    put(
      `${consumersPath}/one.ts`,
      "import { target } from '../storage/artifacts/target.js';\nvoid target;\n"
    );
    writeBaseline(ceilingsFor({ exports: 1, crossDirectoryImports: 0 }));
    const result = run();
    assert.equal(result.status, 1);
    const text = combinedOutput(result);
    assert.match(text, /artifacts/);
    assert.match(text, /(?:crossDirectoryImports|\bI\b)/);
  });
});

test('CLI reports import growth even when exports shrank', () => {
  withTree(({ put, run, writeBaseline }) => {
    put(`${artifactsPath}/value.ts`, 'export const value = 1;\n');
    put(
      `${consumersPath}/one.ts`,
      "import { value } from '../storage/artifacts/value.js';\nvoid value;\n"
    );
    writeBaseline(ceilingsFor({ exports: 2, crossDirectoryImports: 0 }));
    const result = run();
    assert.equal(result.status, 1);
    const text = combinedOutput(result);
    assert.match(text, /artifacts/);
    assert.match(text, /(?:crossDirectoryImports|\bI\b)/);
    assert.doesNotMatch(text, /--refresh-shrink/);
  });
});

test('CLI asks for shrink refresh when ceilings exceed measurement', () => {
  withTree(({ put, run, writeBaseline }) => {
    put(`${artifactsPath}/value.ts`, 'export const value = 1;\n');
    writeBaseline(ceilingsFor({ exports: 2, crossDirectoryImports: 0 }));
    const result = run();
    assert.equal(result.status, 1);
    assert.match(combinedOutput(result), /--refresh-shrink/);
  });
});

test('CLI refresh lowers ceilings to measurement and then passes', () => {
  withTree(({ root, put, run, writeBaseline }) => {
    put(`${artifactsPath}/value.ts`, 'export const value = 1;\n');
    put(
      `${consumersPath}/one.ts`,
      "import { value } from '../storage/artifacts/value.js';\nvoid value;\n"
    );
    writeBaseline(ceilingsFor({ exports: 5, crossDirectoryImports: 4 }));
    const first = run();
    assert.equal(first.status, 1);
    assert.match(combinedOutput(first), /--refresh-shrink/);
    const refresh = run('--refresh-shrink');
    assert.equal(refresh.status, 0);
    const saved = JSON.parse(readFileSync(join(root, domainBaselinePath), 'utf8'));
    assert.equal(saved.version, 2);
    assert.deepEqual(saved.sites, {});
    assert.deepEqual(saved.moduleDomains, {
      artifacts: { exports: 1, crossDirectoryImports: 1 },
      'artifact-zip-snapshots': { exports: 0, crossDirectoryImports: 0 },
      ...otherClosedDomains(),
    });
    assert.match(combinedOutput(refresh), /artifacts/);
    assert.match(combinedOutput(refresh), /artifact-zip-snapshots/);
    const after = run();
    assert.equal(after.status, 0);
    assert.match(combinedOutput(after), /artifacts/);
    assert.match(combinedOutput(after), /artifact-zip-snapshots/);
  });
});

test('CLI refresh refuses growth and leaves baseline bytes unchanged', () => {
  withTree(({ root, put, run, writeBaseline }) => {
    put(`${artifactsPath}/value.ts`, 'export const value = 1;\n');
    writeBaseline(ceilingsFor({ exports: 0, crossDirectoryImports: 0 }));
    const before = readFileSync(join(root, domainBaselinePath), 'utf8');
    const result = run('--refresh-shrink');
    assert.equal(result.status, 1);
    const text = combinedOutput(result);
    assert.match(text, /artifacts/);
    assert.match(text, /(?:exports|\bE\b)/);
    assert.equal(readFileSync(join(root, domainBaselinePath), 'utf8'), before);
  });
});

test('CLI refuses version 1 baselines', () => {
  withTree(({ root, put, run, writeBaseline }) => {
    put(`${artifactsPath}/inert.ts`, 'const value = 1;\nvoid value;\n');
    writeBaseline(zeroCeilings());
    assert.equal(run().status, 0);
    put(
      domainBaselinePath,
      `${JSON.stringify({ version: 1, sites: scanStorageAccess(root) }, null, 2)}\n`
    );
    const before = readFileSync(join(root, domainBaselinePath), 'utf8');
    const result = run();
    assert.equal(result.status, 1);
    assert.match(combinedOutput(result), /baseline|version/i);
    const refresh = run('--refresh-shrink');
    assert.equal(refresh.status, 1);
    assert.equal(readFileSync(join(root, domainBaselinePath), 'utf8'), before);
  });
});

test('CLI refuses a baseline missing a closed domain', () => {
  withTree(({ put, run, writeBaseline }) => {
    put(`${artifactsPath}/inert.ts`, 'const value = 1;\nvoid value;\n');
    writeBaseline(zeroCeilings());
    assert.equal(run().status, 0);
    writeBaseline({ artifacts: { exports: 0, crossDirectoryImports: 0 } });
    const result = run();
    assert.equal(result.status, 1);
    assert.match(combinedOutput(result), /artifact-zip-snapshots|module domain|domain/i);
  });
});

test('CLI refuses an unknown domain', () => {
  withTree(({ put, run, writeBaseline }) => {
    put(`${artifactsPath}/inert.ts`, 'const value = 1;\nvoid value;\n');
    writeBaseline(zeroCeilings());
    assert.equal(run().status, 0);
    const domains = zeroCeilings();
    domains.legacy = { exports: 0, crossDirectoryImports: 0 };
    writeBaseline(domains);
    const result = run();
    assert.equal(result.status, 1);
    assert.match(combinedOutput(result), /legacy|unknown domain|domain/i);
  });
});

test('CLI accepts zero ceilings when measurement is zero', () => {
  withTree(({ put, run, writeBaseline }) => {
    put(`${artifactsPath}/inert.ts`, 'const value = 1;\nvoid value;\n');
    writeBaseline(zeroCeilings());
    const result = run();
    assert.equal(result.status, 0);
    const text = combinedOutput(result);
    assert.match(text, /artifacts/);
    assert.match(text, /artifact-zip-snapshots/);
  });
});

test('CLI and measurement fail on an unparsable domain file', () => {
  withTree(({ root, put, run, writeBaseline }) => {
    put(`${artifactsPath}/broken.ts`, 'export const = ;\n');
    writeBaseline(zeroCeilings());
    const result = run();
    assert.equal(result.status, 1);
    assert.match(combinedOutput(result), /parse/i);
    assert.throws(() => measureDomains(root), /parse/i);
  });
});

/** All six closed domains at zero unless a caller overrides one ceiling. */
const allDomainCeilings = (overrides = {}) => ({
  artifacts: { exports: 0, crossDirectoryImports: 0 },
  'artifact-zip-snapshots': { exports: 0, crossDirectoryImports: 0 },
  catalog: { exports: 0, crossDirectoryImports: 0 },
  policy: { exports: 0, crossDirectoryImports: 0 },
  'scheduler-recurring': { exports: 0, crossDirectoryImports: 0 },
  'worker-runtime': { exports: 0, crossDirectoryImports: 0 },
  ...overrides,
});

test('catalog directory files count in the catalog domain', () => {
  withTree(({ root, put }) => {
    put(
      'apps/nanocore/src/catalog/entry.ts',
      `export const entry = 1;
export interface CatalogEntry { id: string }
`
    );
    put(
      `${consumersPath}/catalog-reader.ts`,
      "import { entry } from '../catalog/entry.js';\nvoid entry;\n"
    );
    assert.deepEqual(measureDomains(root).catalog, {
      exports: 2,
      crossDirectoryImports: 1,
      externalImporters: 1,
    });
  });
});

test('policy directory files count in the policy domain', () => {
  withTree(({ root, put }) => {
    put(
      'apps/nanocore/src/policy/entry.ts',
      `export const applyPolicy = 1;
export type PolicyDecision = string;
`
    );
    put(
      `${consumersPath}/policy-reader.ts`,
      "import { applyPolicy } from '../policy/entry.js';\nvoid applyPolicy;\n"
    );
    assert.deepEqual(measureDomains(root).policy, {
      exports: 2,
      crossDirectoryImports: 1,
      externalImporters: 1,
    });
  });
});

test('policy schema permission and server-settings files count in the policy domain', () => {
  withTree(({ root, put }) => {
    put(
      'apps/nanocore/src/storage/schema/permission-grants.ts',
      'export const permissionGrant = 1;\n'
    );
    put(
      `${consumersPath}/policy-reader.ts`,
      "import { permissionGrant } from '../storage/schema/permission-grants.js';\nvoid permissionGrant;\n"
    );
    assert.deepEqual(measureDomains(root).policy, {
      exports: 1,
      crossDirectoryImports: 1,
      externalImporters: 1,
    });
  });
});

test('policy-prefixed storage files count in the policy domain', () => {
  withTree(({ root, put }) => {
    put('apps/nanocore/src/storage/core-policy-decisions.ts', 'export const policyDecision = 1;\n');
    put(
      `${consumersPath}/policy-reader.ts`,
      "import { policyDecision } from '../storage/core-policy-decisions.js';\nvoid policyDecision;\n"
    );
    assert.deepEqual(measureDomains(root).policy, {
      exports: 1,
      crossDirectoryImports: 1,
      externalImporters: 1,
    });
  });
});

test('recurring-prefixed storage files count in the scheduler-recurring domain', () => {
  withTree(({ root, put }) => {
    put('apps/nanocore/src/storage/recurring-runs.ts', 'export const recurringRun = 1;\n');
    put(
      `${consumersPath}/scheduler-reader.ts`,
      "import { recurringRun } from '../storage/recurring-runs.js';\nvoid recurringRun;\n"
    );
    assert.deepEqual(measureDomains(root)['scheduler-recurring'], {
      exports: 1,
      crossDirectoryImports: 1,
      externalImporters: 1,
    });
  });
});

test('scheduler and external-trigger schema files count in the scheduler-recurring domain', () => {
  withTree(({ root, put }) => {
    put(
      'apps/nanocore/src/storage/schema/external-trigger-state.ts',
      'export const externalTrigger = 1;\n'
    );
    put(
      `${consumersPath}/scheduler-reader.ts`,
      "import { externalTrigger } from '../storage/schema/external-trigger-state.js';\nvoid externalTrigger;\n"
    );
    assert.deepEqual(measureDomains(root)['scheduler-recurring'], {
      exports: 1,
      crossDirectoryImports: 1,
      externalImporters: 1,
    });
  });
});

test('unmatched neighboring paths stay outside all three new domains', () => {
  withTree(({ root, put }) => {
    const negatives = [
      'apps/nanocore/src/storage/worker-scheduler-x.ts',
      'apps/nanocore/src/storage/schema/worker-scheduler.ts',
      'apps/nanocore/src/catalogue/x.ts',
      'apps/nanocore/src/storage/my-policy.ts',
    ];
    for (const name of negatives) put(name, 'export const value = 1;\n');
    put(
      `${consumersPath}/negative-reader.ts`,
      `import { value as a } from '../storage/worker-scheduler-x.js';
import { value as b } from '../storage/schema/worker-scheduler.js';
import { value as c } from '../catalogue/x.js';
import { value as d } from '../storage/my-policy.js';
void a; void b; void c; void d;
`
    );
    const domains = measureDomains(root);
    for (const domain of ['catalog', 'policy', 'scheduler-recurring'])
      assert.deepEqual(domains[domain], {
        exports: 0,
        crossDirectoryImports: 0,
        externalImporters: 0,
      });
  });
});

test('nested catalog and policy paths count at any depth', () => {
  withTree(({ root, put }) => {
    put(
      'apps/nanocore/src/catalog/nested/deep/item.ts',
      'export const deepCatalog = 1;\nexport type DeepCatalog = string;\n'
    );
    put(
      'apps/nanocore/src/policy/nested/deep/rule.ts',
      'export const deepPolicy = 1;\nexport type DeepPolicy = string;\n'
    );
    const domains = measureDomains(root);
    assert.deepEqual(domains.catalog, {
      exports: 2,
      crossDirectoryImports: 0,
      externalImporters: 0,
    });
    assert.deepEqual(domains.policy, {
      exports: 2,
      crossDirectoryImports: 0,
      externalImporters: 0,
    });
  });
});

test('CLI fails on catalog export growth alone', () => {
  withTree(({ put, run, writeBaseline }) => {
    put('apps/nanocore/src/catalog/growth.ts', 'export const a = 1;\nexport const b = 2;\n');
    writeBaseline(allDomainCeilings({ catalog: { exports: 1, crossDirectoryImports: 0 } }));
    const result = run();
    assert.equal(result.status, 1);
    const text = combinedOutput(result);
    assert.match(text, /catalog/);
    assert.match(text, /(?:exports|\bE\b)/);
  });
});

test('CLI fails on policy cross-directory import growth alone', () => {
  withTree(({ put, run, writeBaseline }) => {
    put('apps/nanocore/src/policy/target.ts', 'export const target = 1;\n');
    put(
      `${consumersPath}/policy-reader.ts`,
      "import { target } from '../policy/target.js';\nvoid target;\n"
    );
    writeBaseline(allDomainCeilings({ policy: { exports: 1, crossDirectoryImports: 0 } }));
    const result = run();
    assert.equal(result.status, 1);
    const text = combinedOutput(result);
    assert.match(text, /policy/);
    assert.match(text, /(?:crossDirectoryImports|\bI\b)/);
  });
});

test('CLI requires refresh for a scheduler-recurring shrink and lowers only that ceiling', () => {
  withTree(({ root, put, run, writeBaseline }) => {
    put('apps/nanocore/src/storage/recurring-runs.ts', 'export const recurringRun = 1;\n');
    writeBaseline(
      allDomainCeilings({
        'scheduler-recurring': { exports: 2, crossDirectoryImports: 0 },
      })
    );
    const result = run();
    assert.equal(result.status, 1);
    assert.match(combinedOutput(result), /--refresh-shrink/);
    const refresh = run('--refresh-shrink');
    assert.equal(refresh.status, 0);
    const saved = JSON.parse(readFileSync(join(root, domainBaselinePath), 'utf8'));
    assert.deepEqual(
      saved.moduleDomains,
      allDomainCeilings({
        'scheduler-recurring': { exports: 1, crossDirectoryImports: 0 },
      })
    );
    assert.equal(run().status, 0);
  });
});

test('CLI refuses a baseline missing the policy domain', () => {
  withTree(({ root, put, run, writeBaseline }) => {
    put('apps/nanocore/src/catalog/inert.ts', 'const value = 1;\nvoid value;\n');
    writeBaseline(allDomainCeilings());
    assert.equal(run().status, 0);
    const domains = allDomainCeilings();
    delete domains.policy;
    writeBaseline(domains);
    const before = readFileSync(join(root, domainBaselinePath), 'utf8');
    const result = run();
    assert.equal(result.status, 1);
    assert.match(combinedOutput(result), /policy|module domain|moduleDomains|baseline/i);
    assert.equal(readFileSync(join(root, domainBaselinePath), 'utf8'), before);
    assert.equal(run('--refresh-shrink').status, 1);
    assert.equal(readFileSync(join(root, domainBaselinePath), 'utf8'), before);
  });
});

test('worker-runtime selection honors storage prefixes and schema priority', () => {
  withTree(({ root, put }) => {
    const selected = [
      'apps/nanocore/src/storage/worker-runtime.ts',
      'apps/nanocore/src/storage/runtime-target.ts',
      'apps/nanocore/src/storage/harness-runner.ts',
      'apps/nanocore/src/storage/schema/worker-state.ts',
      'apps/nanocore/src/storage/schema/nanohost-state.ts',
      'apps/nanocore/src/storage/schema/worker-scheduler.ts',
    ];
    for (const name of selected) put(name, 'export const value = 1;\n');
    const excluded = [
      'apps/nanocore/src/storage/schema/vault-worker.ts',
      'apps/nanocore/src/storage/schema/permission-worker.ts',
      'apps/nanocore/src/storage/schema/server-settings-nanohost.ts',
      'apps/nanocore/src/storage/schema/workspace-worker.ts',
      'apps/nanocore/src/storage/schema/quarantine-nanohost.ts',
      'apps/nanocore/src/runtime/worker-host.ts',
    ];
    for (const name of excluded) put(name, 'export const value = 1;\n');
    const domains = measureDomains(root);
    assert.deepEqual(domains['worker-runtime'], {
      exports: selected.length,
      crossDirectoryImports: 0,
      externalImporters: 0,
    });
    assert.deepEqual(domains.policy, {
      exports: 2,
      crossDirectoryImports: 0,
      externalImporters: 0,
    });
  });
});

test('worker-runtime exports include signature-reachable private types', () => {
  withTree(({ root, put }) => {
    put(
      'apps/nanocore/src/storage/worker-runtime.ts',
      `interface WorkerHandle { id: string }
interface WorkerResult { handle: WorkerHandle }
export interface WorkerSnapshot { result: WorkerResult }
export function readWorker(): WorkerResult { return { handle: { id: 'x' } }; }
`
    );
    assert.deepEqual(measureDomains(root)['worker-runtime'], {
      exports: 4,
      crossDirectoryImports: 0,
      externalImporters: 0,
    });
  });
});

test('worker-runtime cross-directory imports count unique importer-target pairs', () => {
  withTree(({ root, put }) => {
    put('apps/nanocore/src/storage/worker-runtime.ts', 'export const target = 1;\n');
    put('apps/nanocore/src/storage/worker-helper.ts', 'export const helper = 2;\n');
    put(
      'apps/nanocore/src/storage/core-reader.ts',
      "import { target } from './worker-runtime.js';\nexport const read = target;\n"
    );
    put(
      'apps/nanocore/src/consumers/one.ts',
      `import { target } from '../storage/worker-runtime.js';
import { target as again } from '../storage/worker-runtime.js';
import { helper } from '../storage/worker-helper.js';
void target; void again; void helper;
`
    );
    put(
      'apps/nanocore/src/consumers/two.ts',
      "import { target } from '../storage/worker-runtime.js';\nvoid target;\n"
    );
    put(
      'apps/nanocore/src/consumers/test-support/setup.ts',
      "import { target } from '../../storage/worker-runtime.js';\nvoid target;\n"
    );
    put(
      'apps/nanocore/src/consumers/fixtures/sample.ts',
      "import { target } from '../../storage/worker-runtime.js';\nvoid target;\n"
    );
    put(
      'apps/nanocore/src/storage/worker-runtime.test.ts',
      "import { target } from './worker-runtime.js';\nvoid target;\n"
    );
    assert.deepEqual(measureDomains(root)['worker-runtime'], {
      exports: 2,
      crossDirectoryImports: 3,
      externalImporters: 3,
    });
  });
});

test('CLI fails on worker-runtime export and import growth alone', () => {
  withTree(({ put, run, writeBaseline }) => {
    put(
      'apps/nanocore/src/storage/worker-runtime.ts',
      'export const a = 1;\nexport const b = 2;\n'
    );
    writeBaseline(
      allDomainCeilings({ 'worker-runtime': { exports: 1, crossDirectoryImports: 0 } })
    );
    const result = run();
    assert.equal(result.status, 1);
    const text = combinedOutput(result);
    assert.match(text, /worker-runtime/);
    assert.match(text, /(?:exports|\bE\b)/);
  });
  withTree(({ put, run, writeBaseline }) => {
    put('apps/nanocore/src/storage/worker-runtime.ts', 'export const target = 1;\n');
    put(
      'apps/nanocore/src/consumers/one.ts',
      "import { target } from '../storage/worker-runtime.js';\nvoid target;\n"
    );
    writeBaseline(
      allDomainCeilings({ 'worker-runtime': { exports: 1, crossDirectoryImports: 0 } })
    );
    const result = run();
    assert.equal(result.status, 1);
    const text = combinedOutput(result);
    assert.match(text, /worker-runtime/);
    assert.match(text, /(?:crossDirectoryImports|\bI\b)/);
  });
});

test('CLI refresh lowers worker-runtime ceilings to measurement', () => {
  withTree(({ root, put, run, writeBaseline }) => {
    put('apps/nanocore/src/storage/worker-runtime.ts', 'export const value = 1;\n');
    writeBaseline(
      allDomainCeilings({
        'worker-runtime': { exports: 2, crossDirectoryImports: 1 },
      })
    );
    const first = run();
    assert.equal(first.status, 1);
    assert.match(combinedOutput(first), /--refresh-shrink/);
    const refresh = run('--refresh-shrink');
    assert.equal(refresh.status, 0);
    const saved = JSON.parse(readFileSync(join(root, domainBaselinePath), 'utf8'));
    assert.deepEqual(
      saved.moduleDomains,
      allDomainCeilings({ 'worker-runtime': { exports: 1, crossDirectoryImports: 0 } })
    );
    assert.match(combinedOutput(refresh), /worker-runtime/);
    assert.equal(run().status, 0);
  });
});

test('CLI refuses a baseline missing the worker-runtime domain', () => {
  withTree(({ root, put, run, writeBaseline }) => {
    put('apps/nanocore/src/storage/inert.ts', 'const value = 1;\nvoid value;\n');
    const domains = allDomainCeilings();
    delete domains['worker-runtime'];
    writeBaseline(domains);
    const before = readFileSync(join(root, domainBaselinePath), 'utf8');
    const result = run();
    assert.equal(result.status, 1);
    assert.match(combinedOutput(result), /worker-runtime|module domain|moduleDomains|baseline/i);
    assert.equal(readFileSync(join(root, domainBaselinePath), 'utf8'), before);
    assert.equal(run('--refresh-shrink').status, 1);
    assert.equal(readFileSync(join(root, domainBaselinePath), 'utf8'), before);
  });
});

test('handle-factory calls count outside Database only, not declarations or other names', () => {
  const source = `
    import { openCoreDb, getCoreDb } from './db.js';
    export function openCoreDbLocal() { return 1; }
    function openWorkspaceReadDb() { return 2; }
    openCoreDb(root); storage.getCoreDb(); withExistingAppRead(root, read); openThing(root);
  `;
  assert.deepEqual(
    Object.keys(storageAccessSites(path, source))
      .map((key) => key.split('\t')[1])
      .sort(),
    ['handle:getCoreDb', 'handle:openCoreDb', 'handle:withExistingAppRead']
  );
  assert.deepEqual(storageAccessSites(path, source, { databaseOwned: true }), {});
});

test('the owner map exempts only Database-owned files from handle-factory sites, and test support outside the perimeter is not counted', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'storage-access-owner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  write('apps/nanocore/src/db/open.ts', 'export function inner() { return openCoreDb(root); }\n');
  write('apps/nanocore/src/feature/use.ts', 'export function use() { return openCoreDb(root); }\n');
  const helper =
    "export function seed(db) { openCoreDb(root); return db.prepare('PRAGMA user_version').get(); }\n";
  write('apps/nanocore/src/feature/seed.test-support.ts', helper);
  mkdirSync(join(root, 'packages'));
  write(
    'docs/core/module-map.json',
    JSON.stringify({
      version: 2,
      perimeter: { roots: ['apps/nanocore/src'], exclude: ['\\.test-support\\.ts$'] },
      modules: [
        {
          id: 'Database',
          pathGlobs: ['apps/nanocore/src/db/**'],
          ports: [{ id: 'P01', path: 'apps/nanocore/src/db/open.ts', exports: ['inner'] }],
        },
        {
          id: 'Feature',
          pathGlobs: ['apps/nanocore/src/feature/**'],
          ports: [{ id: 'P02', path: 'apps/nanocore/src/feature/use.ts', exports: ['use'] }],
        },
      ],
      allowedDependencies: [],
    })
  );
  assert.deepEqual(
    Object.keys(scanStorageAccess(root)).map((key) => key.split('\t').slice(0, 2).join(' ')),
    ['apps/nanocore/src/feature/use.ts handle:openCoreDb']
  );
  write('apps/nanocore/src/feature/seed.ts', helper);
  assert.deepEqual(
    Object.keys(scanStorageAccess(root))
      .map((key) => key.split('\t').slice(0, 2).join(' '))
      .sort(),
    [
      'apps/nanocore/src/feature/seed.ts handle:openCoreDb',
      'apps/nanocore/src/feature/seed.ts query:prepare',
      'apps/nanocore/src/feature/use.ts handle:openCoreDb',
    ]
  );
});

test('a factory supplied as a default parameter is a handle site', () => {
  assert.deepEqual(
    Object.keys(
      storageAccessSites(
        path,
        'export function current(acquire = getCoreDb) { return acquire(); }\n'
      )
    ).map((key) => key.split('\t')[1]),
    ['handle:getCoreDb']
  );
});

test('literal ATTACH DATABASE SQL is a site in any production file, and other attach text is not', () => {
  const kinds = (text) =>
    Object.keys(storageAccessSites(path, text, { databaseOwned: true })).map(
      (key) => key.split('\t')[1]
    );
  assert.deepEqual(kinds("db.exec('ATTACH DATABASE ? AS other');"), ['query:exec', 'sql:attach']);
  assert.deepEqual(kinds('db.exec(`attach  database $' + '{file} as other`);'), [
    'query:exec',
    'sql:attach',
  ]);
  assert.deepEqual(kinds("const label = 'Attach a file'; attachment.attach(file);"), []);
});

test('factory aliases, renames, destructuring and parentheses still count as handle sites', () => {
  const kinds = Object.keys(
    storageAccessSites(
      path,
      `
      import { getCoreDb as acquire } from './db.js';
      import * as db from './db.js';
      const { openCoreDb: open } = db;
      const later = acquire;
      export function use(root) {
        return [acquire(), (getCoreDb)(), later(), open(root), db.openWorkspaceDb(root)];
      }
    `
    )
  )
    .map((key) => key.split('\t')[1])
    .sort();
  assert.deepEqual(kinds, [
    'handle:getCoreDb',
    'handle:getCoreDb',
    'handle:getCoreDb',
    'handle:openCoreDb',
    'handle:openWorkspaceDb',
  ]);
});

test('a direct SQLite open stays a sqlite site even under a factory name', () => {
  const kinds = Object.keys(
    storageAccessSites(path, "import openCoreDb from 'better-sqlite3';\nopenCoreDb(file);\n")
  ).map((key) => key.split('\t')[1]);
  assert.deepEqual(kinds, ['sqlite']);
});

test('a handle site key includes its enclosing operation', () => {
  const before = storageAccessSites(
    path,
    'export function consume() { return getCoreDb(); }\nexport function background() { return 1; }\n'
  );
  const swapped = storageAccessSites(
    path,
    'export function consume() { return 1; }\nexport function background() { return getCoreDb(); }\n'
  );
  assert.equal(Object.keys(before).length, 1);
  assert.notDeepEqual(Object.keys(before), Object.keys(swapped));
});

test('the storage scan refuses an owner map whose port sits outside its owner', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'storage-access-port-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  write('apps/nanocore/src/db/open.ts', 'export function inner() { return 1; }\n');
  write('apps/nanocore/src/feature/use.ts', 'export function use() { return getCoreDb(); }\n');
  mkdirSync(join(root, 'packages'));
  write(
    'docs/core/module-map.json',
    JSON.stringify({
      version: 2,
      perimeter: { roots: ['apps/nanocore/src'], exclude: [] },
      modules: [
        {
          id: 'Database',
          pathGlobs: ['apps/nanocore/src/db/**', 'apps/nanocore/src/feature/use.ts'],
          ports: [{ id: 'P01', path: 'apps/nanocore/src/db/open.ts', exports: ['inner'] }],
        },
        {
          id: 'Feature',
          pathGlobs: ['apps/nanocore/src/feature/**'],
          ports: [{ id: 'P02', path: 'apps/nanocore/src/feature/use.ts', exports: ['use'] }],
        },
      ],
      allowedDependencies: [],
    })
  );
  assert.throws(
    () => scanStorageAccess(root),
    /Cannot read owner map: port P02 path apps\/nanocore\/src\/feature\/use\.ts is owned by Database/
  );
});

test('a query candidate is a site keyed by owner and operation, also inside Database', () => {
  const text =
    'export function read(db) { return db.prepare("SELECT 1").get(); }\nexport function other(sqlite) { sqlite.exec("x"); cache.prepare(); }\n';
  const kinds = Object.keys(storageAccessSites(path, text))
    .map((key) => key.split('\t')[1])
    .sort();
  assert.deepEqual(kinds, ['query:exec', 'query:prepare']);
  const database = Object.keys(storageAccessSites(path, text, { owner: 'Database' }));
  assert.deepEqual(database.map((key) => key.split('\t')[1]).sort(), [
    'query:exec',
    'query:prepare',
  ]);
  assert.notDeepEqual(database, Object.keys(storageAccessSites(path, text, { owner: 'Feature' })));
  const moved = storageAccessSites(
    path,
    'export function write(db) { return db.prepare("SELECT 1").get(); }\n'
  );
  assert.notDeepEqual(
    Object.keys(moved),
    Object.keys(storageAccessSites(path, text)).filter((key) => key.includes('query:prepare'))
  );
});

test('a local alias resolves by lexical scope, so the order of unrelated functions does not change sites', () => {
  const head =
    "import * as fs from 'node:fs';\nimport { withExistingAppRead } from '../data/factories.js';\n";
  const file = 'function readManifest(file) { const read = fs.readFileSync; return read(file); }\n';
  const account =
    'function readAccount(key, fn) { const read = withExistingAppRead; return read(key, fn); }\n';
  const kinds = (text) =>
    Object.keys(storageAccessSites(path, text)).map((key) => key.split('\t')[1]);
  assert.deepEqual(kinds(head + file + account), ['handle:withExistingAppRead']);
  assert.deepEqual(
    storageAccessSites(path, head + file + account),
    storageAccessSites(path, head + account + file)
  );
  assert.deepEqual(
    kinds("import { open } from 'node:fs';\nfunction inspect(open) { return open('x', 'w'); }\n"),
    []
  );
});

test('moving a site between class fields or named functions changes its identity', () => {
  const fields = (a, b) =>
    `export class Table { preview = (db) => ${a}; archive = (db) => ${b}; }\n`;
  const query = 'db.prepare("SELECT 1").get()';
  assert.notDeepEqual(
    Object.keys(storageAccessSites(path, fields(query, 0))),
    Object.keys(storageAccessSites(path, fields(0, query)))
  );
  const open = (a, b) =>
    `import { DatabaseSync } from 'node:sqlite';\nexport function inspect(file) { return ${a}; }\nexport function archive(file) { return ${b}; }\n`;
  const opened = 'new DatabaseSync(file)';
  const before = Object.keys(storageAccessSites(path, open(opened, 0)));
  const after = Object.keys(storageAccessSites(path, open(0, opened)));
  assert.equal(before[0].split('\t')[1], 'sqlite');
  assert.notDeepEqual(before, after);
});
