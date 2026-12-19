import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  checkLifecycleTable,
  measureLifecycleSource,
} from '../scripts/check-lifecycle-contract.mjs';
import { storageAccessSites } from '../scripts/validate-storage-access.mjs';

test('v3.1 rejects same-count edge drift', () => {
  const contract = JSON.parse(
    readFileSync(new URL('../docs/core/lifecycle-contract.json', import.meta.url))
  );
  assert.deepEqual(checkLifecycleTable(contract), contract.counts);
  contract.transitions.find(({ id }) => id === 'W1').to = 'Archiving';
  assert.throws(() => checkLifecycleTable(contract), /differs from the frozen v3.1 graph/);
});

test('gate literals and production callers are counted independently', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'state-write-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  put('packages/gate.ts', 'export function verifyLifecycleGate(_input: unknown) {}');
  put(
    'packages/helper.ts',
    `import { verifyLifecycleGate as gate } from './gate.js';
    export const used = () => gate({ edgeId: 'W1', object: 'Workspace', currentState: 'Restoring', nextState: 'Active' });
    export function unused() { gate({ edgeId: 'W1', object: 'Workspace', currentState: 'Restoring', ['nextState']: 'Archived' } as const); }
    gate({ edgeId: 'W1', ...input });`
  );
  put('apps/caller.ts', `import { used as run } from '../packages/helper.js'; run();`);
  put('apps/helper.test.ts', `import { unused } from '../packages/helper.js'; unused();`);
  const result = measureLifecycleSource(root);
  assert.equal(result.literals, 2);
  assert.equal(result.nonliteral, 1);
  assert.equal(result.mismatches.length, 1);
  assert.match(result.mismatches[0], /helper\.ts:3 gate literals/);
  assert.deepEqual(
    result.unused.map(({ key }) => key),
    ['packages/helper.ts:unused']
  );
});

test('a file-local as const edge map is checked against the frozen edge', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'state-write-const-edge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  put('packages/gate.ts', 'export function verifyLifecycleGate(_input: unknown) {}');
  put(
    'packages/helper.ts',
    `import { verifyLifecycleGate as gate } from './gate.js';
    export const used = () => gate({
      edgeId: 'G_2',
      object: 'Gate',
      currentState: ({G_2:'Approved'} as const).G_2,
      nextState: 'Denied',
    });`
  );
  put('apps/caller.ts', `import { used as run } from '../packages/helper.js'; run();`);
  const pad = `${'//\n'.repeat(19)}export const bad = ({G_2:'Approved'} as const);\n`;
  put(
    'apps/nanocore/src/storage/work-lifecycle-native.ts',
    `${pad}export const run = () => verifyLifecycleGate({
      edgeId: 'G_2', object: 'Gate', currentState: bad.G_2, nextState: 'Denied' });`
  );
  const result = measureLifecycleSource(root);
  assert.ok(result.mismatches.some((item) => item.includes('G_2 Gate Approved Denied')));
  assert.equal(
    result.mismatches.some((item) => item.includes('work-lifecycle-native')),
    false
  );
});

test('only SQL mutations outside the mapped owner count', () => {
  const sites = [];
  const stateWrites = new Map([['workspace_registry', { owner: 'Workspace', sites }]]);
  const sql = `const table = 'workspace_registry';
    db.exec(\`UPDATE "main"."\${table}" SET value = \${value}; DELETE FROM [workspace_registry]\`);
    db.exec('SELECT * FROM workspace_registry');`;
  storageAccessSites('owner.ts', sql, { owner: 'Workspace', stateWrites });
  storageAccessSites('bridge.ts', sql, { stateWrites });
  assert.deepEqual(sites, [
    'bridge.ts:2 UPDATE workspace_registry',
    'bridge.ts:2 DELETE workspace_registry',
  ]);
});

test('V1 checks the registered Volume writer even when a transition field is dynamic', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'volume-writer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (path) => {
    const target = join(root, 'apps/nanocore/src', path);
    mkdirSync(dirname(target), { recursive: true });
    const source = readFileSync(new URL(`../apps/nanocore/src/${path}`, import.meta.url), 'utf8');
    writeFileSync(target, source);
    return { target, source };
  };
  file('storage/worker-storage-binding-native.ts');
  const { target, source } = file('runtime/worker-storage-binding-records.ts');
  const control = measureLifecycleSource(root);
  assert.deepEqual(control.unused, []);
  assert.deepEqual(control.mismatches, []);
  const probe = (variant) => {
    assert.notEqual(variant, source);
    writeFileSync(target, variant);
    return measureLifecycleSource(root).mismatches;
  };
  // Keep the product caller and writer. Change only the V1 gate input.
  const wrongOwner = source.replace(
    /ownerModule: 'Execution',(?=\s*object: 'Volume',\s*edgeId: 'V1')/,
    "ownerModule: 'History',"
  );
  await t.test('rejects a different registered module for the same edge', () => {
    const wrong = probe(wrongOwner);
    assert.equal(wrong.length, 1);
    assert.match(wrong[0], /Volume.*History.*Execution/);
  });
  await t.test('rejects an unregistered edge independently of the state expression', () => {
    const dynamic = source.replace("nextState: 'Attached'", "nextState: String('Attached')");
    assert.deepEqual(probe(dynamic), []);
    const unknown = probe(dynamic.replace("edgeId: 'V1'", "edgeId: 'V99'"));
    assert.equal(unknown.length, 1);
    assert.match(unknown[0], /V99.*known edge/);
  });
  await t.test('does not flag a writer overridden by a later spread', () => {
    const overridden = wrongOwner.replace(
      "edgeId: 'V1'",
      "edgeId: 'V1', ...{ ownerModule: 'Execution' }"
    );
    assert.deepEqual(probe(overridden), []);
  });
});
