import { createHash } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { filesSyncStorageOperations } from '../files/files-storage-operations.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { CORE_CALLER } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

/*
 * What the files of a Worker leave behind when Core takes them, through the operations of Files. The
 * anchors are A-FLT-48 and A-FLT-50 in docs/core/fault-tolerance.md.
 */

const EMPTY = { tree: '0'.repeat(40), manifest: '1'.repeat(40) };
const CHANGED = { tree: '2'.repeat(40), manifest: '3'.repeat(40) };
const BYTES = Buffer.from('the archive of the changed files');
const { baselinePublish, capturePublish, captureRead } = filesSyncStorageOperations.ops;

let fixture: StorageFixture;
// biome-ignore lint/suspicious/noExplicitAny: The operation checks the identity.
let identity: any;

beforeEach(async () => {
  fixture = createStorageFixture([allocateEntityId('usr')]);
  const { workspaceId } = fixture;
  identity = {
    workspaceId,
    storageRef: allocateEntityId('wst'),
    scopeDigest: `sha256:${'a'.repeat(64)}`,
    workSlot: 'slot_1',
    attachmentGeneration: 1,
    sandboxId: allocateEntityId('sbxi'),
    collectionId: 'col_baseline',
    launchId: allocateEntityId('launch'),
    threadId: allocateEntityId('th'),
    turnId: allocateEntityId('tu'),
    packageSnapshotId: 'pkg_1',
  };
  const baseline = { action: 'accept', identity, head: EMPTY, expectedTree: EMPTY.tree };
  await write(baselinePublish, { baseline: { action: 'initialize', identity } });
  await write(baselinePublish, { baseline: { ...baseline, acceptedCommit: null } });
});
afterEach(() => fixture.close());

// biome-ignore lint/suspicious/noExplicitAny: Each case calls its own registered operation.
async function write(op: any, input: object): Promise<any> {
  const { dataRoot, workspaceId } = fixture;
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const call = { workspaceId, caller: CORE_CALLER, ...input };
  return getCoreStorageClient(dataRoot).write(target, op, call);
}
const publish = (collectionId: string, result: object, bytes: Buffer | null = null) =>
  write(capturePublish, {
    capture: {
      action: 'accept',
      identity: { ...identity, collectionId },
      source: null,
      result,
      idleAnchor: null,
    },
    candidateBytes: bytes,
  });
async function receiptOf(collectionId: string) {
  const { dataRoot, workspaceId } = fixture;
  const { storageRef, workSlot } = identity;
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(target, captureRead, {
    workspaceId,
    caller: CORE_CALLER,
    query: { kind: 'collection', storageRef, workSlot, collectionId },
  });
}
const auditOf = (collectionId: string) =>
  fixture.workspace
    .prepare('SELECT action, outcome, turn_id, summary FROM audit_events WHERE resource = ?')
    .all(collectionId);

const candidate = {
  outcome: 'candidate',
  head: CHANGED,
  previousHead: EMPTY,
  acceptedBase: EMPTY,
  unstable: false,
  byteLength: BYTES.length,
  sha256: `sha256:${createHash('sha256').update(BYTES).digest('hex')}`,
};

it('accepts an empty capture only from the current head back to the accepted tree and permissions', async () => {
  await publish('col_changed', candidate, BYTES);

  const empty = {
    outcome: 'empty',
    previousHead: CHANGED,
    acceptedBase: EMPTY,
    head: EMPTY,
    unstable: false,
  };
  const differentPermissions = { ...EMPTY, manifest: CHANGED.manifest };

  for (const [collectionId, patch] of [
    ['col_wrong_previous', { previousHead: EMPTY }],
    ['col_wrong_previous_permissions', { previousHead: { ...CHANGED, manifest: EMPTY.manifest } }],
    ['col_wrong_base', { acceptedBase: CHANGED }],
    [
      'col_wrong_base_permissions',
      { acceptedBase: differentPermissions, head: differentPermissions },
    ],
    ['col_wrong_head', { head: CHANGED }],
    ['col_wrong_head_permissions', { head: differentPermissions }],
  ] as const) {
    await expect(publish(collectionId, { ...empty, ...patch })).rejects.toThrow();
    expect(await receiptOf(collectionId)).toBeNull();
  }

  await publish('col_returned', empty);
  expect(await receiptOf('col_returned')).toMatchObject({
    result: empty,
    hasCandidate: false,
  });

  await expect(publish('col_unchanged_empty', { ...empty, previousHead: EMPTY })).rejects.toThrow();
  expect(await receiptOf('col_unchanged_empty')).toBeNull();
});

it('leaves one Audit event with every receipt, whatever the Worker changed and however often Core repeats it', async () => {
  const { outcome: _, byteLength: _length, sha256: _sha256, ...pairs } = candidate;
  const reverted = { ...pairs, outcome: 'empty', head: EMPTY, previousHead: CHANGED };
  for (const [collectionId, result, bytes] of [
    ['col_changed', candidate, BYTES],
    ['col_reverted', reverted, null],
    ['col_unchanged', { outcome: 'no_new_head', unstable: false }, null],
  ] as const) {
    await publish(collectionId, result, bytes);
    await publish(collectionId, result, bytes);
    expect(await receiptOf(collectionId)).toMatchObject({ result: { outcome: result.outcome } });
    expect(auditOf(collectionId)).toEqual([
      {
        action: 'files.capture.published',
        outcome: 'succeeded',
        turn_id: identity.turnId,
        summary: expect.stringContaining(result.outcome),
      },
    ]);
  }
});

it('takes no receipt as proof when its Audit event is missing or tells something else', async () => {
  await publish('col_changed', candidate, BYTES);
  const audit = fixture.workspace.prepare('UPDATE audit_events SET summary = ? WHERE resource = ?');
  const [{ summary }] = auditOf('col_changed') as [{ summary: string }];
  audit.run('Something else.', 'col_changed');
  await expect(receiptOf('col_changed')).rejects.toMatchObject({ code: 'recovery_required' });
  audit.run(summary, 'col_changed');
  await receiptOf('col_changed');

  fixture.workspace.prepare('DELETE FROM audit_events WHERE resource = ?').run('col_changed');
  await expect(receiptOf('col_changed')).rejects.toMatchObject({ code: 'recovery_required' });
  // The repeat neither trusts the receipt nor repairs it.
  await expect(publish('col_changed', candidate, BYTES)).rejects.toMatchObject({
    code: 'recovery_required',
  });
  expect(auditOf('col_changed')).toEqual([]);
});
