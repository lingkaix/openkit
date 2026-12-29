import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  NANOHOST_OBJECT_BYTE_PATHS,
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
  NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS,
  NANOHOST_OBJECT_EXCHANGE_PATH,
  NANOHOST_OBJECTS_PER_SANDBOX_BUDGET,
} from '../packages/worker-protocol/dist/index.js';

const ROOT = new URL('..', import.meta.url);
const readText = (relPath) => readFileSync(new URL(relPath, ROOT), 'utf8');

function extractRustUsize(source, name) {
  const match = new RegExp(`pub const ${name}: usize = ([0-9_]+);`).exec(source);
  assert.ok(match, `Missing Rust constant ${name} in object_contract.rs.`);
  return Number(match[1].replaceAll('_', ''));
}

describe('NanoHost object-exchange contract parity', () => {
  it('keeps bounds, transportRevision, and TypeScript routes aligned with the JSON contract', () => {
    const contract = JSON.parse(readText('docs/core/nanohost-object-contract.json'));
    const revisionFile = Number(
      readText('apps/nanocore/src/hosts/nanohost-transport-revision.json').trim()
    );
    const rustSource = readText('apps/nanohost/src/contract/object_contract.rs');

    const contractObjects = contract.bounds.maxObjects;
    const contractBytes = contract.bounds.maxSnapshotBytes;
    const contractBudget = contract.bounds.objectsPerSandboxBudget;
    const expectedMaxSlots = Math.floor(contractObjects / contractBudget);

    assert.equal(contract.transportRevision, revisionFile);
    assert.ok(
      contract.transportRevision >= 6,
      `Expected bumped transportRevision >= 6 (got ${contract.transportRevision}).`
    );
    assert.equal(contractObjects, 256);
    assert.equal(contractBytes, 1024 * 1024);
    assert.equal(contractBudget, 4);
    assert.equal(expectedMaxSlots, 64);

    assert.equal(NANOHOST_OBJECT_EXCHANGE_PATH, contract.exchangePath);
    assert.deepEqual(NANOHOST_OBJECT_BYTE_PATHS, contract.byteTransferPaths);
    assert.equal(NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS, contractObjects);
    assert.equal(NANOHOST_OBJECT_EXCHANGE_MAX_BYTES, contractBytes);
    assert.equal(NANOHOST_OBJECTS_PER_SANDBOX_BUDGET, contractBudget);
    assert.equal(extractRustUsize(rustSource, 'MAX_OBJECTS'), contractObjects);
    assert.equal(extractRustUsize(rustSource, 'MAX_SNAPSHOT_BYTES'), contractBytes);
    assert.equal(extractRustUsize(rustSource, 'OBJECTS_PER_SANDBOX_BUDGET'), contractBudget);
    assert.match(
      rustSource,
      /pub const MAX_SANDBOX_SLOTS: usize = MAX_OBJECTS \/ OBJECTS_PER_SANDBOX_BUDGET;/
    );
    assert.equal(contract.resourcePools['exec:transfer'].capacity, 'clamp(configured_slots, 2, 8)');
  });
});
