// openkit-test-platform: posix
// Install the SQLite attempt counter before any owner imports Worker.
import './w1-b-store.fixture.js';
// SUP-W1-TESTS-B-1215 B-4 / R10. Exercise both public producers, not the receiver's parser.
import { createHash, randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import {
  acquire,
  identity,
  imageDigest,
  objectId,
  openImageSession as open,
} from '../test-support/core-write-witness-image.fixture.js';
import { writeOpenCoreIdleDeleteIntent } from '../test-support/open-core-idle-delete.js';
import { physicalEpoch, targetId } from './core-write-witness-host.fixture.js';
import { journal, observe } from './core-write-witness-journal.fixture.js';
import { serverStoragePath } from './db.js';
import { substituteFact } from './w1-b-facts.fixture.js';
import {
  atReceiptLookup,
  coreTables,
  countWrites,
  removeCounters,
  type Session,
  snapshot,
} from './w1-b-store.fixture.js';

const writes = coreTables.flatMap((table) =>
  ['INSERT', 'UPDATE', 'DELETE'].map((op) => `${op} ON ${table}`)
);
const body = Buffer.from('FROM scratch\n');
const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
const blob = { digest, byteLength: body.length, contentBase64: body.toString('base64') };
const buildObject = {
  id: objectId,
  kind: 'image' as const,
  want: 'run' as const,
  spec: {
    operation: 'build' as const,
    contextRef: 'source',
    contextDigest: imageDigest,
    dockerfileDigest: digest,
    dockerfileByteLength: body.length,
    arguments: {},
    argumentsDigest: imageDigest,
    egress: [],
    layerLimit: 4,
    outputLimitBytes: 1048576,
    timeLimitSeconds: 60,
  },
};
const acquireObject = {
  id: objectId,
  kind: 'image',
  want: 'run',
  spec: { operation: 'acquire', imageReference: imageDigest },
} as const;
type Ref = { executionId: string; stepId: string };

// Leave a real server-owned intent, without its prior Run or its deciding receipt.
// No invented execution rows; each substitution below changes one admission fact.
async function existingStep(f: Session) {
  const a = await acquire(f);
  await a.send();
  const meta = f.object(objectId)!.settlementMeta!;
  const ref = meta.originalExecutionRef as Ref;
  expect(a.steps()).toEqual([{ state: 'intent', work: a.turn.id }]);
  const db = f.core.sqlite;
  expect(
    db.prepare('DELETE FROM host_desired_objects WHERE object_id=?').run(objectId).changes
  ).toBe(1);
  expect(
    db.prepare('DELETE FROM idempotency_requests WHERE request_id=?').run(objectId).changes
  ).toBe(1);
  return { meta, ref };
}

async function admission(f: Session, fault: string) {
  const buildMeta = { ...identity, operation: 'image.build' };
  if (fault === 'valid build' || fault === 'bad digest') {
    return {
      object: buildObject,
      blob,
      meta: fault === 'bad digest' ? { ...buildMeta, inputDigest: 'not-a-digest' } : buildMeta,
    };
  }
  if (fault === 'wrong operation') {
    await writeOpenCoreIdleDeleteIntent(f.core, {
      physicalEpoch,
      targetId,
      deploymentId: f.deploymentId,
      incarnationId: allocateEntityId('sbxi'),
      attemptId: allocateEntityId('attempt'),
      deleteRequestId: objectId,
      sandboxBindingRef: 'bind-w1-b',
    });
    const ref = { executionId: `idle-cleanup:${objectId}`, stepId: `effect:${objectId}` };
    expect(
      f.core.sqlite
        .prepare('SELECT state FROM control_execution_steps WHERE execution_id=? AND step_id=?')
        .pluck()
        .get(ref.executionId, ref.stepId)
    ).toBe('intent');
    return {
      object: acquireObject,
      meta: { ...identity, operation: 'image.acquire', originalExecutionRef: ref },
    };
  }
  const { meta, ref } = await existingStep(f);
  const db = f.core.sqlite;
  switch (fault) {
    case 'build with real step':
      return { object: buildObject, blob, meta: { ...buildMeta, originalExecutionRef: ref } };
    case 'missing root':
      return {
        object: acquireObject,
        meta: { ...meta, originalExecutionRef: { ...ref, executionId: randomUUID() } },
      };
    case 'missing step':
      return {
        object: acquireObject,
        meta: { ...meta, originalExecutionRef: { ...ref, stepId: randomUUID() } },
      };
    case 'wrong owner':
      return {
        object: acquireObject,
        meta: {
          ...meta,
          originalExecutionRef: {
            ...ref,
            owner: { kind: 'workspace', workspaceId: allocateEntityId('ws') },
          },
        },
      };
    case 'wrong work':
      substituteFact(db, 'control_executions', 'work_id', () => allocateEntityId('tu'));
      break;
    case 'wrong definition':
      substituteFact(db, 'control_executions', 'definition_version', () => 'core-idle-cleanup/v1');
      break;
    case 'wrong target':
      substituteFact(db, 'control_execution_steps', 'control_json', (value) => {
        const control = JSON.parse(value);
        control.target.targetId = 'host-other';
        return JSON.stringify(control);
      });
      break;
    case 'wrong request':
      return { object: { ...acquireObject, id: '3'.repeat(64) }, meta };
    default:
      throw new Error(fault);
  }
  return { object: acquireObject, meta };
}

const cases = ['exchange', 'journal'].flatMap((path) =>
  [
    'bad digest',
    'missing root',
    'missing step',
    'wrong operation',
    'wrong owner',
    'wrong work',
    'wrong definition',
    'wrong request',
    'wrong target',
    'build with real step',
    'valid build',
  ].map((fault) => ({ path, fault }))
);

it('[B-1] refuse Run when stored Ready diverges from pinned Ready before decide', async () => {
  const f = await open();
  const connectionId = f.authority.connectionId!(f.peer.physical)!;
  const { send, options } = journal(f, connectionId).admission(objectId);
  const pinned = options.expectedTenure;
  const otherStore = 'b'.repeat(64);
  expect(pinned.receiptStoreId).not.toBe(otherStore);
  const db = f.core.sqlite;
  const before = snapshot(db);
  const hits = countWrites(db, writes);
  const result = await atReceiptLookup(send, () => {
    // Change one stored coordinate only, after live tenure succeeded. Keep
    // connection, target, generation and physical epoch exactly as pinned.
    expect(f.target()).toMatchObject({
      ready: true,
      receiptStoreId: pinned.receiptStoreId,
      connectionGeneration: pinned.connectionGeneration,
      physicalEpoch: pinned.physicalEpoch,
    });
    const native = new Database(serverStoragePath(f.core.dataRoot, 'nanohost'), {
      fileMustExist: true,
    });
    try {
      expect(
        native
          .prepare(
            'UPDATE nanohost_runtime_targets SET receipt_store_id=? WHERE target_id=? AND receipt_store_id=?'
          )
          .run(otherStore, targetId, pinned.receiptStoreId).changes
      ).toBe(1);
    } finally {
      native.close();
    }
    expect(f.target()?.receiptStoreId).toBe(otherStore);
  }).finally(() => removeCounters(db, writes));
  expect.soft(result.ok).toBe(false);
  expect.soft(hits()).toBe(0);
  expect.soft(f.object(objectId)).toBeNull();
  expect(snapshot(db)).toStrictEqual(before);
});

it.each(cases)('[B-4] $path: $fault', async ({ path, fault }) => {
  const f = await open();
  const { object, meta, blob: inputBlob } = await admission(f, fault);
  const db = f.core.sqlite;
  const before = snapshot(db);
  const hits = countWrites(db, writes);
  const wire = journal(f, f.authority.connectionId!(f.peer.physical)!);
  const { options } = wire.admission(object.id);
  const submit = (): Promise<unknown> =>
    path === 'exchange'
      ? f.exchange.upsertDesiredObject(targetId, object, meta, inputBlob)
      : publishCoreJournal(
          f.core,
          {
            kind: 'host-desired-objects',
            mutation: {
              kind: 'upsert',
              targetId,
              object,
              settlementMeta: meta,
              ...(inputBlob ? { blob: inputBlob } : {}),
            },
          },
          options
        );
  const result = await observe(Promise.resolve().then(submit)).finally(() =>
    removeCounters(db, writes)
  );
  const after = snapshot(db);
  if (fault === 'valid build') {
    const sync = await f.sync(1, 0);
    expect(result.ok).toBe(true);
    expect(hits()).toBeGreaterThan(0);
    expect(sync.objects).toStrictEqual([buildObject]);
    return;
  }
  expect.soft(result.ok).toBe(false);
  expect.soft(hits(), 'even rolled-back writes count').toBe(0);
  expect.soft(after).toStrictEqual(before);
  const sync = await f.sync(1, 0);
  expect(sync.objects).toEqual([]);
});
