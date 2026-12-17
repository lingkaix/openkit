// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import type { HostSandboxObjectSpec } from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import {
  localCoreJournalIntent,
  readCoreIdleDeleteReceipt,
} from '../runtime/core-journal-records.js';
import {
  CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
  encodeExecutionJournalValue,
  executionJournalProcessWitness,
  readExecutionJournalInvocation,
  retirementInspectionRef,
  writeRetirementInspectionStep,
} from '../runtime/execution-journal.js';
import { workerEnvironmentEffectRequestId } from '../runtime/nanohost-effect-identity.js';
import { NanoHostObjectExchangeError } from '../runtime/nanohost-object-exchange.js';
import { mutateAdmittedTestNanoHost, readTestEvidence } from '../test-support/admitted-nanohost.js';
import {
  acquire,
  build,
  identity,
  imageDigest,
  objectId,
  openImageSession as open,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { writeOpenCoreIdleDeleteIntent } from '../test-support/open-core-idle-delete.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import { setTestNanoHostSandboxSlots } from '../test-support/sandbox-volume-fixture.js';
import { commandInputHash } from './control-store-input.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { refuseIdleReceipt } from './core-write-idle-receipt.fixture.js';
import { observeCoreWriteEntry } from './core-write-test-points.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import {
  host,
  physicalEpoch,
  receiptStoreId,
  targetId,
} from './core-write-witness-host.fixture.js';
import { arm, journal, observe, within } from './core-write-witness-journal.fixture.js';
import { readNativeHandoffOutboxRow } from './test-support/w1-u3-delta-b-acceptance.fixture.js';
import { changeExecutionBinding } from './w1-b-facts.fixture.js';

const makeSpec = (deleteRequestId = 'a'.repeat(64)): HostSandboxObjectSpec => {
  const incarnationId = allocateEntityId('sbxi');
  const attemptId = allocateEntityId('attempt');
  return {
    incarnationId,
    sandboxId: incarnationId,
    attemptId,
    leaseId: attemptId,
    packageSnapshotId: 'pkg_ds',
    backendSessionId: incarnationId,
    originPhysicalEpoch: physicalEpoch,
    createRequestId: createHash('sha256').update(incarnationId).digest('hex'),
    deleteRequestId,
    imageDigest,
    sandboxBindingRef: `bind-${incarnationId}`,
    sandboxIntegrationBindingRef: `int-${incarnationId}`,
    policyIntent: { additionalNetworkEndpoints: [], additionalFilesystemGrants: [] },
    storage: {
      attachmentGeneration: 1,
      layoutDigest: imageDigest,
      scopeDigest: imageDigest,
      storageRef: `wst_${incarnationId}`,
      targets: [{ target: '/openkit/threads', volumeRef: `vol_${incarnationId}` }],
    },
  };
};
const exact = ({ incarnationId, sandboxId, originPhysicalEpoch }: HostSandboxObjectSpec) => ({
  kind: 'exact_stop',
  incarnationId,
  sandboxId,
  originPhysicalEpoch,
  observingPhysicalEpoch: physicalEpoch,
  writerObservation: {},
});
const image = {
  id: objectId,
  kind: 'image',
  want: 'run',
  spec: { operation: 'acquire', imageReference: imageDigest },
} as const;

it('BR1 R6: after client restart, a failed retry cannot provide proof of noncommit for the pruned original', async () => {
  await checkPrunedRetry(true);
});

it('C3 R6: a cold retry before any readback cannot move the original start past the prune horizon', async () => {
  await checkPrunedRetry(false);
});

async function checkPrunedRetry(readBeforeRetry: boolean) {
  const f = await host();
  let client = getControlStoreWorkerClient();
  await client.runtimePolicyPublication(f.core, { kind: 'inspect' });
  const databaseKey = `core:${f.core.sqlite.name}`;
  const originalKey = { kind: 'receipt' as const, scope: databaseKey, key: 'retry-pruned' };
  const digests: string[] = [];
  onTestFinished(
    observeCoreWriteEntry((e) => {
      if (e.kind === 'post' && e.originalKey.key === originalKey.key) digests.push(e.inputDigest);
    })
  );
  await client.write(databaseKey, [
    { mode: 'run', sql: 'CREATE TABLE retry_probe(n INTEGER UNIQUE)', parameters: [] },
  ]);
  const put = () =>
    client.write(
      databaseKey,
      [{ mode: 'run', sql: 'INSERT INTO retry_probe VALUES (1)', parameters: [] }],
      undefined,
      { originalKey, deadline: deadlineFromTimeoutMs(5000) }
    );
  expect((await put()).disposition).toBe('committed');
  await client.transition(databaseKey, {
    kind: 'command-receipt',
    stage: 'maintenance',
    scope: { coreId: 'server' },
    referenceTime: new Date(Date.now() + 90 * 86400000).toISOString(),
  });
  const read = () =>
    getCoreWriteTestSeams().readbackByOriginalKey({
      databaseKey,
      originalKey,
      inputDigest: digests[0]!,
    });
  expect(await read()).toMatchObject({ kind: 'still-unknown', reason: 'pruned-history' });
  await shutdownControlStoreWorkerClient();
  client = getControlStoreWorkerClient();
  await client.runtimePolicyPublication(f.core, { kind: 'inspect' });
  if (readBeforeRetry)
    expect(await read()).toMatchObject({ kind: 'still-unknown', reason: 'pruned-history' });
  expect((await observe(put())).ok).toBe(false);
  expect(digests).toEqual([digests[0], digests[0]]);
  expect(f.core.sqlite.prepare('SELECT count(*) FROM retry_probe').pluck().get()).toBe(1);
  const after = await read();
  expect(after).not.toMatchObject({ kind: 'proved-not-committed' });
  if (!readBeforeRetry)
    expect(after).toMatchObject({ kind: 'still-unknown', reason: 'pruned-history' });
}

it('BR2 R6: an advance cannot occupy a sibling admission key', async () => {
  const f = await open();
  const wire = journal(f, f.authority.connectionId!(f.peer.physical)!);
  await f.exchange.upsertDesiredObject(targetId, image);
  const sibling = '2'.repeat(64);
  const { options } = wire.admission(sibling);
  const advanced = await observe(
    publishCoreJournal(
      f.core,
      {
        kind: 'host-desired-objects',
        mutation: {
          kind: 'advance-want',
          advanceRequestId: 'advance-A',
          targetId,
          objectId,
          want: 'absent',
        },
      },
      options
    )
  );
  const admitted = await observe(
    f.exchange.upsertDesiredObject(targetId, { ...image, id: sibling })
  );
  expect(
    { advanced: advanced.ok, sibling: admitted.ok },
    admitted.ok ? 'sibling admitted' : String(admitted.error)
  ).toEqual({
    advanced: false,
    sibling: true,
  });
});
it('BR3 R6: large replay is not a protocol fault at the public exchange', async () => {
  const f = await open();
  const spec = { ...makeSpec(), environment: { NOTE: 'a'.repeat(20_000) } };
  const id = spec.incarnationId;
  const object = { id, kind: 'sandbox' as const, want: 'run' as const, spec };
  const revision = await f.exchange.upsertDesiredObject(targetId, object);
  const stored = f.object(id);
  const steps = () =>
    f.core.sqlite.prepare('SELECT count(*) FROM control_execution_steps').pluck().get();
  const stepsBefore = steps();
  const replay = await observe(f.exchange.upsertDesiredObject(targetId, object));
  expect(replay.ok, replay.ok ? 'replay retained a body' : String(replay.error)).toBe(false);
  if (!replay.ok)
    expect(replay.error).toMatchObject({ status: 409, code: 'nanohost_object_reply_not_retained' });
  expect(f.object(id)).toEqual(stored);
  expect(f.object(id)?.desiredRevision).toBe(revision);
  expect(steps()).toBe(stepsBefore);
  const advanced = await f.exchange.advanceDesiredWant(targetId, id, 'absent');
  const withdrawn = f.object(id);
  const advanceReplay = await observe(f.exchange.advanceDesiredWant(targetId, id, 'absent'));
  expect(
    advanceReplay.ok,
    advanceReplay.ok ? 'advance retained a body' : String(advanceReplay.error)
  ).toBe(false);
  if (!advanceReplay.ok) {
    expect(advanceReplay.error).toMatchObject({
      status: 409,
      code: 'nanohost_object_reply_not_retained',
    });
  }
  expect(f.object(id)).toEqual(withdrawn);
  expect(f.object(id)?.desiredRevision).toBe(advanced);
  expect(steps()).toBe(stepsBefore);
});
it('BR4 R7: a backup cannot acquire its cut while a W8 receipt readback is in flight', async () => {
  const f = await open();
  let digest = '';
  onTestFinished(
    observeCoreWriteEntry((e) => {
      if (e.kind === 'post' && e.originalKey.key === objectId) digest = e.inputDigest;
    })
  );
  await f.exchange.upsertDesiredObject(targetId, image);
  const db = `core:${f.core.sqlite.name}`;
  expect(digest).not.toBe('');
  await checkReadbackDrain(
    { databaseKey: db, originalKey: journal(f).target(objectId).originalKey, inputDigest: digest },
    db
  );
});

it('C5 R7: a root backup also drains SQL receipt readback', async () => {
  const f = await host();
  const client = getControlStoreWorkerClient();
  await client.runtimePolicyPublication(f.core, { kind: 'inspect' });
  const databaseKey = `core:${f.core.sqlite.name}`;
  const originalKey = { kind: 'receipt', scope: databaseKey, key: 'sql-drain' } as const;
  let inputDigest = '';
  onTestFinished(
    observeCoreWriteEntry((e) => {
      if (e.kind === 'post' && e.originalKey.key === originalKey.key) inputDigest = e.inputDigest;
    })
  );
  const result = await client.write(
    databaseKey,
    [{ mode: 'run', sql: 'CREATE TABLE drain_probe(n INTEGER)', parameters: [] }],
    undefined,
    { originalKey, deadline: deadlineFromTimeoutMs(5000) }
  );
  expect(result.disposition).toBe('committed');
  expect(inputDigest).not.toBe('');
  await checkReadbackDrain({ databaseKey, originalKey, inputDigest });
});

async function checkReadbackDrain(
  request: Parameters<ReturnType<typeof getCoreWriteTestSeams>['readbackByOriginalKey']>[0],
  pauseKey?: string
) {
  const client = getControlStoreWorkerClient();
  const db = request.databaseKey;
  const entered = Promise.withResolvers<void>();
  const post = Worker.prototype.postMessage;
  let resume: (() => void) | undefined;
  let resumed = false;
  const releaseHeld = () => {
    if (resumed) return;
    resumed = true;
    resume?.();
  };
  const hook = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    ...args
  ) {
    if (!resume && args[0]?.kind === 'read-product-readback' && args[0].databaseKey === db) {
      resume = () => post.apply(this, args);
      entered.resolve();
      return;
    }
    post.apply(this, args);
  });
  try {
    const read = getCoreWriteTestSeams().readbackByOriginalKey(request);
    const active = await Promise.race([entered.promise.then(() => true), delay(3000, false)]);
    expect(active).toBe(true);
    const hold = client.pauseForDataRootBackup(pauseKey);
    const before = await Promise.race([hold.then(() => 'held'), delay(100, 'draining')]);
    releaseHeld();
    const snapshot = await read;
    const release = await hold;
    release();
    expect(snapshot.kind).toBe('committed');
    expect(before).toBe('draining');
  } finally {
    hook.mockRestore();
    releaseHeld();
  }
}

it('BR5 R8: a zero-row revision update rolls back the bound cancellation and revision', async () => {
  const f = await open();
  const a = await acquire(f);
  await a.send();
  expect(a.steps()).toMatchObject([{ state: 'intent' }]);
  expect(f.object(objectId)).toMatchObject({ want: 'run', contactLevel: 0 });
  const rev = () =>
    f.core.sqlite
      .prepare('SELECT revision FROM host_desired_revisions WHERE target_id=?')
      .pluck()
      .get(targetId);
  const before = rev();
  f.core.sqlite.exec(
    'CREATE TRIGGER miss_row BEFORE UPDATE OF revision ON host_desired_revisions BEGIN SELECT RAISE(IGNORE); END'
  );
  try {
    const result = await observe(f.exchange.withdrawImageObject(objectId, targetId));
    const evidence = {
      accepted: result.ok,
      revision: rev(),
      step: a.steps(),
      want: f.object(objectId)?.want,
    };
    expect(evidence, JSON.stringify(evidence)).toMatchObject({
      accepted: false,
      revision: before,
      step: [{ state: 'intent' }],
      want: 'run',
    });
  } finally {
    f.core.sqlite.exec('DROP TRIGGER miss_row');
  }
});

it('BR6 R8: failed is not a release proof for an exposed storage object', async () => {
  const f = await open();
  await f.exchange.admitStorageObject({
    operation: 'storage.inspect',
    objectId,
    spec: { operation: 'inspect', storageRef: 'wst_u4', attachmentGeneration: 1 },
  });
  const sent = await f.sync(1, 0);
  await f.exchange.withdrawStorageObject(objectId, targetId);
  expect(f.object(objectId)).toMatchObject({ want: 'absent', contactLevel: 1 });
  await f.sync(2, sent.revision, {
    id: objectId,
    kind: 'storage',
    phase: 'failed',
    cause: 'effect_failed',
    residue: 'present',
    attempt: 1,
  });
  expect(f.object(objectId)?.want).toBe('absent');
});
it('BR7 R8: an object returned by the Sync handoff is exposed, even if admitted during delivery', async () => {
  const sibling = '3'.repeat(64);
  let admittedDuringDelivery = false;
  const f = await open(async () => {
    await f.exchange.upsertDesiredObject(targetId, { ...image, id: sibling });
    admittedDuringDelivery = true;
  });
  await build(f);
  const sent = await f.sync(1, 0);
  expect(sent.objects.some((o) => o.id === objectId && o.want === 'run')).toBe(true);
  const reported = await f.sync(2, sent.revision, success({ digest: imageDigest }));
  expect(admittedDuringDelivery).toBe(true);
  expect(reported.objects.some((o) => o.id === sibling)).toBe(false);
  const follow = await f.sync(3, reported.revision, success({ digest: imageDigest }));
  expect(follow.objects.some((o) => o.id === sibling && o.want === 'run')).toBe(true);
  expect(f.object(sibling)?.contactLevel).toBe(1);
  await f.exchange.advanceDesiredWant(targetId, sibling, 'absent');
  expect({ contact: f.object(sibling)?.contactLevel, want: f.object(sibling)?.want }).toEqual({
    contact: 1,
    want: 'absent',
  });
});
it('BR8 R10: refuse a build whose complete handoff projection cannot be constructed', async () => {
  const f = await open();
  const body = Buffer.from('FROM scratch\n');
  const admitted = await observe(
    f.exchange.admitImageObject({
      objectId,
      operation: 'image.build',
      dockerfileBody: body,
      spec: buildSpec(body),
    })
  );
  if (!admitted.ok) {
    expect(admitted.error).toMatchObject({
      status: 409,
      code: 'nanohost_object_protocol_fault',
    });
    expect(f.object(objectId)).toBeFalsy();
    return;
  }
  const sent = await f.sync(1, 0);
  await f.sync(2, sent.revision, success({ digest: imageDigest }));
  const outbox = f.core.sqlite
    .prepare(
      'SELECT state,projection_json AS projection FROM host_native_handoff_outbox WHERE object_id=?'
    )
    .get(objectId) as { state: string; projection: string };
  expect(outbox, 'accepted build requires a durable projection').toMatchObject({
    state: 'pending',
  });
  const projection = JSON.parse(outbox.projection);
  expect(projection, outbox.projection).toMatchObject({
    operation: 'image.build',
    inputDigest: expect.any(String),
  });
});
it('BR9 R10: Native does not accept the correct acquisition digest for a different execution owner', async () => {
  const other = { executionId: randomUUID(), stepId: randomUUID() };
  let setupFailure: unknown;
  let refused = false;
  const f = await open(async (input) => {
    try {
      expect(input).not.toHaveProperty('originalExecution');
      changeExecutionBinding(f.core.sqlite, objectId, (ref) => {
        expect(ref).toMatchObject({
          executionId: expect.any(String),
          stepId: expect.any(String),
        });
        return other;
      });
      const projection = JSON.parse(imageOutbox(f.core.sqlite).projection) as {
        originalExecutionRef?: unknown;
        acquisitionDecisionDigest?: unknown;
      };
      expect(projection.originalExecutionRef).toEqual(other);
      expect(projection.acquisitionDecisionDigest).toEqual(expect.any(String));
    } catch (error) {
      setupFailure = error;
      throw error;
    }
    const delivery = await observe(
      settlePreparedNanoHostImage(f.core, { state: 'ready', value: f.storage }, input)
    );
    refused = !delivery.ok;
    if (!delivery.ok) throw new Error('stop the original delivery');
  });
  const a = await acquire(f);
  await a.send();
  const sent = await f.sync(1, 0);
  const settled = await observe(f.sync(2, sent.revision, success({ digest: imageDigest })));
  expect(setupFailure, String(setupFailure)).toBeUndefined();
  expect(refused).toBe(true);
  expect(settled.ok).toBe(false);
  await expectImageReceiptUnpublished(f);
});

it('BR10 R10: stopped on the same binding without this stop occurrence is not the receipt for this idle Delete', async () => {
  await checkForeignStop(false);
});

it('C9 R10: an explicit different Native stop id cannot discharge a failed idle Delete', async () => {
  await checkForeignStop(true);
});

async function checkForeignStop(explicitStop: boolean) {
  const f = await open();
  const original = makeSpec();
  const spec = { ...original, sandboxBindingRef: `binding-${original.incarnationId}` };
  const id = spec.incarnationId;
  const intent = await writeOpenCoreIdleDeleteIntent(f.core, {
    ...spec,
    targetId,
    deploymentId: f.deploymentId,
    physicalEpoch,
  });
  await f.exchange.upsertDesiredObject(targetId, {
    id,
    kind: 'sandbox',
    want: 'absent',
    spec,
  });
  const sent = await f.sync(1, 0);
  const refusal = refuseIdleReceipt(f.core, spec.deleteRequestId);
  const proof = await f.sync(2, sent.revision, {
    id,
    kind: 'sandbox',
    phase: 'absent',
    proof: exact(spec),
  });
  expect(proof.revision).toBe(sent.revision);
  refusal.pending();
  refusal.release();
  expect(readNativeHandoffOutboxRow(f.core, targetId, id, 'sandbox-runtime')).toMatchObject({
    state: 'pending',
    originalKey: spec.deleteRequestId,
  });
  await mutateAdmittedTestNanoHost(f.core, (db) => setTestNanoHostSandboxSlots(db, targetId, 5));
  await publishCoreJournal(f.core, {
    kind: 'idle-settle',
    intentJson: encodeExecutionJournalValue(intent),
    state: 'failed',
    processWitness: executionJournalProcessWitness(),
  });
  const busy = allocateEntityId('sbxi');
  const now = new Date().toISOString();
  sandboxFixture(f.core)('census', {
    targetId,
    physicalEpoch,
    now,
    observedAt: now,
    busy,
    participantId: allocateEntityId('sp'),
    sandboxes: [
      [busy, 'open', 'ready', 'accepting'],
      [id, explicitStop ? 'open' : 'stopped', explicitStop ? 'ready' : 'unknown', 'draining'],
    ],
  });
  const stopRequestId = 'f'.repeat(64);
  if (explicitStop) {
    const stop = {
      sandboxRuntimeId: id,
      sandboxBindingRef: spec.sandboxBindingRef,
      timestamp: now,
      stopRequestId,
    };
    sandboxFixture(f.core)('stopMember', {
      begin: stop,
      complete: {
        ...stop,
        originPhysicalEpoch: physicalEpoch,
        workspaceCleanupReadbackVerified: true,
        proofKind: 'stopped_ack',
        receiptDigest: 'e'.repeat(64),
      },
    });
  }
  const other = readTestEvidence(f.core, (db) =>
    db
      .prepare(
        'SELECT sandbox_binding_ref AS binding,lifecycle_state AS state,stop_request_id AS occurrence FROM sandbox_runtime_records WHERE sandbox_runtime_id=?'
      )
      .get(id)
  );
  expect(other).toMatchObject({ state: 'stopped', binding: spec.sandboxBindingRef });
  if (explicitStop) expect(other).toMatchObject({ occurrence: stopRequestId });
  expect(other).not.toMatchObject({ occurrence: spec.deleteRequestId });
  const pumped = await observe(
    getControlStoreWorkerClient().pumpNativeHandoffOutbox({
      databaseKey: `core:${f.core.sqlite.name}`,
      targetId,
      objectId: id,
      handoffKind: 'sandbox-runtime',
    })
  );
  const invocation = readExecutionJournalInvocation(f.core, {
    execution: { owner: { kind: 'server' }, executionId: `idle-cleanup:${spec.deleteRequestId}` },
    stepId: `effect:${spec.deleteRequestId}`,
  });
  expect(invocation.state).toBe('failed');
  expect(readCoreIdleDeleteReceipt(f.core, invocation)).toBeNull();
  expect(readNativeHandoffOutboxRow(f.core, targetId, id, 'sandbox-runtime')).toMatchObject({
    state: 'pending',
    originalKey: spec.deleteRequestId,
  });
  expect(pumped, pumped.ok ? 'pump returned a completion' : String(pumped.error)).toEqual({
    ok: true,
    value: null,
  });
}

it('BR11 R6: a failed carrier post cannot drop an ACK already returned to a prior caller', async () => {
  const f = await host();
  const client = getControlStoreWorkerClient();
  const db = `core:${f.core.sqlite.name}`;
  await client.runtimePolicyPublication(f.core, { kind: 'inspect' });
  const send = (key: string) =>
    client.write(
      db,
      [{ mode: 'run', sql: 'INSERT INTO ack_probe VALUES (?)', parameters: [key] }],
      undefined,
      { originalKey: { kind: 'receipt', scope: db, key }, deadline: deadlineFromTimeoutMs(5000) }
    );
  await client.write(db, [{ mode: 'run', sql: 'CREATE TABLE ack_probe(v TEXT)', parameters: [] }]);
  expect((await send('ack-first')).disposition).toBe('committed');
  const post = Worker.prototype.postMessage;
  let carried = false;
  const hook = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    ...args
  ) {
    if (args[0]?.operation === 'write' && args[0].originalKey?.key === 'carrier') {
      carried =
        args[0].acknowledgedReceipts?.some((s: { requestKey: string }) =>
          s.requestKey.includes('ack-first')
        ) === true;
      throw new Error('failed transport post');
    }
    post.apply(this, args);
  });
  const lost = await observe(send('carrier'));
  hook.mockRestore();
  expect(lost.ok).toBe(false);
  expect(carried).toBe(true);
  await send('after');
  await send('after-2');
  expect(
    f.core.sqlite
      .prepare(
        "SELECT acknowledged_at AS ack,expires_at AS expiry FROM idempotency_requests WHERE request_id='ack-first'"
      )
      .get()
  ).toEqual({ ack: expect.any(String), expiry: expect.any(String) });
});
it('BR12 R8: mark-zero withdrawal must not cancel an inspection bound to a different target', async () => {
  await checkUnrelatedInspection('target');
});

it('BR18 R8: mark-zero withdrawal cannot cancel a different storage binding', async () => {
  await checkUnrelatedInspection('storage');
});

it('C6 R8: matching storage and target cannot cancel another attachment generation', async () => {
  await checkUnrelatedInspection('generation');
});

async function checkUnrelatedInspection(mismatch: 'target' | 'storage' | 'generation') {
  const f = await open();
  // S7 persisted fixture from desired-settle-witness-exchange.test.ts:openInspection.
  const incarnationId = allocateEntityId('sbxi');
  const requestId = workerEnvironmentEffectRequestId(incarnationId, 'storage.inspect');
  const storageRef = 'wst_ds_retire';
  const intent = {
    requestId,
    workspaceId: 'ws_01950000-0000-7000-8000-000000000309',
    incarnationId,
    target: {
      targetId: mismatch === 'target' ? 'host-other' : targetId,
      identityId: mismatch === 'target' ? 'host-other' : targetId,
      deploymentId: f.deploymentId,
      physicalEpoch,
      connectionGeneration: 1,
      receiptStoreId,
    },
    storageRef,
    attachmentGeneration: 1,
    revision: 1,
    scopeDigest: imageDigest,
    layoutDigest: imageDigest,
    targets: [{ target: '/openkit/threads', volumeRef: 'vol_ds_retire' }],
    detachedStopDigest: imageDigest,
  };
  const ref = retirementInspectionRef(requestId);
  f.core.sqlite.transaction(() =>
    writeRetirementInspectionStep(
      f.core,
      localCoreJournalIntent({
        definitionVersion: CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
        executionId: ref.execution.executionId,
        stepId: ref.stepId,
        workId: requestId,
        fingerprint: commandInputHash(intent),
        kind: 'inspect-cleanup',
        actorId: 'system:nanohost-storage-inspect',
        inputRefs: [canonicalJsonText(intent)],
        authorityRefs: [imageDigest],
        carriage: {
          operation: 'storage.inspect',
          requestId,
          sequence: null,
          bindingRef: storageRef,
        },
        timestamp: '2026-12-14T00:00:00.000Z',
      })
    )
  )();
  const admitted = await observe(
    f.exchange.upsertDesiredObject(
      targetId,
      {
        id: requestId,
        kind: 'storage',
        want: 'run',
        spec: {
          operation: 'inspect',
          storageRef: mismatch === 'storage' ? 'wst_other' : storageRef,
          attachmentGeneration: mismatch === 'generation' ? 2 : 1,
        },
      },
      { retirementInspection: true },
      undefined,
      physicalEpoch
    )
  );
  const state = () => readExecutionJournalInvocation(f.core, ref).state;
  expect(admitted.ok).toBe(false);
  if (!admitted.ok) {
    expect(admitted.error).toBeInstanceOf(NanoHostObjectExchangeError);
    expect(admitted.error).toMatchObject({
      status: 409,
      code: 'nanohost_object_protocol_fault',
    });
    expect(String(admitted.error)).toContain('conflicts with its original retirement inspection');
  }
  expect(f.object(requestId)).toBeNull();
  expect(state()).toBe('intent');
  const controlIncarnation = allocateEntityId('sbxi');
  const controlRequestId = workerEnvironmentEffectRequestId(controlIncarnation, 'storage.inspect');
  const controlStorage = 'wst_ds_match';
  const controlRef = persistRetirementInspection(f.core, controlRequestId, {
    ...intent,
    requestId: controlRequestId,
    incarnationId: controlIncarnation,
    target: {
      targetId,
      identityId: targetId,
      deploymentId: f.deploymentId,
      physicalEpoch,
      connectionGeneration: 1,
      receiptStoreId,
    },
    storageRef: controlStorage,
    attachmentGeneration: 1,
  });
  const control = await observe(
    f.exchange.upsertDesiredObject(
      targetId,
      {
        id: controlRequestId,
        kind: 'storage',
        want: 'run',
        spec: { operation: 'inspect', storageRef: controlStorage, attachmentGeneration: 1 },
      },
      { retirementInspection: true },
      undefined,
      physicalEpoch
    )
  );
  expect(control.ok, control.ok ? 'matched inspection stored' : String(control.error)).toBe(true);
  expect(f.object(controlRequestId)?.contactLevel).toBe(0);
  const withdrawn = await observe(f.exchange.withdrawStorageObject(controlRequestId, targetId));
  expect(withdrawn.ok, withdrawn.ok ? 'withdrawn' : String(withdrawn.error)).toBe(true);
  expect(state()).toBe('intent');
  expect(f.object(requestId)).toBeNull();
  expect(readExecutionJournalInvocation(f.core, controlRef).state).toBe('cancelled');
}

it('BR13 R10: a failed outbox insert rolls back the build decision', async () => {
  const f = await open();
  await build(f);
  const sent = await f.sync(1, 0);
  f.core.sqlite.exec(
    'CREATE TRIGGER miss_outbox BEFORE INSERT ON host_native_handoff_outbox BEGIN SELECT RAISE(IGNORE); END'
  );
  const result = await observe(f.sync(2, sent.revision, success({ digest: imageDigest })));
  f.core.sqlite.exec('DROP TRIGGER miss_outbox');
  const record = f.object(objectId);
  const evidence = {
    accepted: result.ok,
    settled: !!record?.settledAt,
    native: !!(await f.receipt()),
  };
  expect(evidence, JSON.stringify(evidence)).toEqual({
    accepted: false,
    settled: false,
    native: false,
  });
});
it('BR14 R10: a missing outbox completion update may not forget a pending build', async () => {
  const f = await open();
  await build(f);
  const sent = await f.sync(1, 0);
  f.core.sqlite.exec(
    "CREATE TRIGGER miss_outbox BEFORE UPDATE ON host_native_handoff_outbox WHEN NEW.state='completed' BEGIN SELECT RAISE(IGNORE); END"
  );
  const result = await observe(f.sync(2, sent.revision, success({ digest: imageDigest })));
  f.core.sqlite.exec('DROP TRIGGER miss_outbox');
  const record = f.object(objectId);
  const outbox = f.core.sqlite
    .prepare('SELECT state FROM host_native_handoff_outbox WHERE object_id=?')
    .pluck()
    .get(objectId);
  expect(outbox).toBe('pending');
  expect({ accepted: result.ok, want: record?.want }).toEqual({ accepted: false, want: 'run' });
});
it('BR15 R8: image metadata cannot authorize cancellation of a Sandbox idle step', async () => {
  const f = await open();
  const spec = makeSpec(objectId);
  await writeOpenCoreIdleDeleteIntent(f.core, {
    ...spec,
    targetId,
    deploymentId: f.deploymentId,
    physicalEpoch,
  });
  const ref = { executionId: `idle-cleanup:${objectId}`, stepId: `effect:${objectId}` };
  const state = () =>
    readExecutionJournalInvocation(f.core, {
      execution: { owner: { kind: 'server' }, executionId: ref.executionId },
      stepId: ref.stepId,
    }).state;
  expect(state()).toBe('intent');
  const upsert = await observe(
    f.exchange.upsertDesiredObject(targetId, image, {
      ...identity,
      operation: 'image.acquire',
      originalExecutionRef: ref,
    })
  );
  if (!upsert.ok) return;
  expect(f.object(objectId)?.contactLevel).toBe(0);
  await observe(f.exchange.advanceDesiredWant(targetId, objectId, 'absent'));
  expect(state()).toBe('intent');
});
it('BR16 R6: a replay whose worker exits after commit cannot lose a previous successful ACK', async () => {
  const f = await open();
  const wire = journal(f, f.authority.connectionId!(f.peer.physical)!);
  const id = 'replay';
  const older = 'committed';
  const post = wire.observePosts();
  expect(await wire.submit(id)).toMatchObject({ ok: true });
  expect(await wire.submit(older)).toMatchObject({ ok: true });
  const kill = arm((seams) => seams.armKillAfterCommitBeforeReply(wire.target(id)));
  const pending = wire.submit(id);
  try {
    const killed = await within(kill.killed);
    await within(pending);
    await vi.waitFor(() => expect(post.writer(id).threadId).toBe(-1));
    await getCoreWriteTestSeams().awaitWorkerExit(killed.hostIncarnation);
    await vi.waitFor(
      () => expect(getCoreWriteTestSeams().isHostIsolated(killed.hostIndex)).toBe(false),
      { timeout: 5000 }
    );
    await vi.waitFor(
      async () => expect(await post.readback(id)).toMatchObject({ kind: 'committed' }),
      { timeout: 5000 }
    );
    await carryAckBatch(wire.database, 'after-restart');
    expect(
      f.core.sqlite
        .prepare('SELECT acknowledged_at AS ack FROM idempotency_requests WHERE request_id=?')
        .get(older)
    ).toEqual({ ack: expect.any(String) });
  } finally {
    kill.disarm();
    await within(pending);
  }
});
it('BR17 R10: Native refuses a spurious execution on a committed build', async () => {
  const spurious = { executionId: randomUUID(), stepId: randomUUID() };
  let setupFailure: unknown;
  let refused = false;
  const f = await open(async (input) => {
    try {
      expect(input).not.toHaveProperty('originalExecution');
      changeExecutionBinding(f.core.sqlite, objectId, (ref) => {
        expect(ref).toBeNull();
        return spurious;
      });
      const projection = JSON.parse(imageOutbox(f.core.sqlite).projection) as {
        originalExecutionRef?: unknown;
      };
      expect(projection.originalExecutionRef).toEqual(spurious);
    } catch (error) {
      setupFailure = error;
      throw error;
    }
    const delivery = await observe(
      settlePreparedNanoHostImage(f.core, { state: 'ready', value: f.storage }, input)
    );
    refused = !delivery.ok;
    if (!delivery.ok) throw new Error('stop the original delivery');
  });
  await build(f);
  const sent = await f.sync(1, 0);
  const settled = await observe(f.sync(2, sent.revision, success({ digest: imageDigest })));
  expect(setupFailure, String(setupFailure)).toBeUndefined();
  expect(refused).toBe(true);
  expect(settled.ok).toBe(false);
  await expectImageReceiptUnpublished(f);
});

function buildSpec(body: Buffer) {
  return {
    operation: 'build' as const,
    contextRef: 'source',
    contextDigest: imageDigest,
    dockerfileDigest: `sha256:${createHash('sha256').update(body).digest('hex')}`,
    dockerfileByteLength: body.length,
    arguments: {},
    argumentsDigest: imageDigest,
    egress: [],
    layerLimit: 4,
    outputLimitBytes: 1048576,
    timeLimitSeconds: 60,
  };
}

it('C8 R10: direct build upsert refuses an incomplete handoff identity before publishing Run', async () => {
  const f = await open();
  const body = Buffer.from('FROM scratch\n');
  const admitted = await observe(
    f.exchange.upsertDesiredObject(
      targetId,
      {
        id: objectId,
        kind: 'image',
        want: 'run',
        spec: buildSpec(body),
      },
      null,
      {
        digest: buildSpec(body).dockerfileDigest,
        byteLength: body.byteLength,
        contentBase64: body.toString('base64'),
      }
    )
  );
  expect({ accepted: admitted.ok, stored: !!f.object(objectId) }).toEqual({
    accepted: false,
    stored: false,
  });
  await build(f);
  expect(f.object(objectId)?.want).toBe('run');
});

it('C1 R6: losing the writer before dequeue returns the batch carried by a fresh journal write', async () => {
  const f = await open();
  const wire = journal(f, f.authority.connectionId!(f.peer.physical)!);
  const posts = wire.observePosts();
  const older = 'ack-before-exit';
  const carrier = 'unexecuted-carrier';
  expect(await wire.submit(older)).toMatchObject({ ok: true });
  const pause = arm((s) => s.pauseWorkerAt('before-dequeue', wire.target(carrier)));
  const pending = wire.submit(carrier);
  let held: Awaited<typeof pause.reached> | undefined;
  try {
    held = await within(pause.reached);
    const [posted] = posts.posted(carrier);
    expect(posted?.acknowledgedReceipts?.some((r) => r.requestKey.includes(older))).toBe(true);
    const worker = posts.writer(carrier);
    await within(worker.terminate());
    expect(worker.threadId).toBe(-1);
  } finally {
    pause.release();
    pause.disarm();
    await within(pending);
  }
  expect(f.object(carrier)).toBeNull();
  if (!held) return;
  await getCoreWriteTestSeams().awaitWorkerExit(held.hostIncarnation);
  await vi.waitFor(
    () => expect(getCoreWriteTestSeams().isHostIsolated(held.hostIndex)).toBe(false),
    { timeout: 5000 }
  );
  await vi.waitFor(
    async () => expect(await posts.readback(older)).toMatchObject({ kind: 'committed' }),
    { timeout: 5000 }
  );
  await carryAckBatch(wire.database, 'replacement-write');
  expect(
    f.core.sqlite
      .prepare(
        'SELECT acknowledged_at AS ack, expires_at AS expiry FROM idempotency_requests WHERE request_id=?'
      )
      .get(older)
  ).toEqual({ ack: expect.any(String), expiry: expect.any(String) });
});

it('C4 R6: the typed journal rejects an unused alias instead of advancing under a different request id', async () => {
  const f = await open();
  await f.exchange.upsertDesiredObject(targetId, image);
  const wire = journal(f, f.authority.connectionId!(f.peer.physical)!);
  const { options } = wire.admission('unused-advance-alias');
  const result = await observe(
    getControlStoreWorkerClient().coreJournal(
      wire.database,
      {
        kind: 'host-desired-objects',
        mutation: {
          kind: 'advance-want',
          advanceRequestId: 'advance-only',
          targetId,
          objectId,
          want: 'absent',
        },
      },
      options
    )
  );
  expect({
    accepted: result.ok,
    want: f.object(objectId)?.want,
    receipts: f.core.sqlite
      .prepare('SELECT count(*) FROM idempotency_requests WHERE request_id=?')
      .pluck()
      .get(options.originalKey.key),
  }).toEqual({ accepted: false, want: 'run', receipts: 0 });
});

it('C7 R8: a zero-row Dockerfile blob insert must roll back the desired build', async () => {
  const f = await open();
  const blobCount = () =>
    f.core.sqlite.prepare('SELECT count(*) FROM host_object_blobs').pluck().get();
  expect(blobCount()).toBe(0);
  f.core.sqlite.exec(
    'CREATE TRIGGER missing_blob BEFORE INSERT ON host_object_blobs BEGIN SELECT RAISE(IGNORE); END'
  );
  try {
    const admitted = await observe(build(f));
    expect(blobCount()).toBe(0);
    expect({ accepted: admitted.ok, stored: !!f.object(objectId) }).toEqual({
      accepted: false,
      stored: false,
    });
  } finally {
    f.core.sqlite.exec('DROP TRIGGER missing_blob');
  }
  await build(f);
  expect(blobCount()).toBe(1);
});

it('C9 control R10: a prepared acquisition cannot lose its original execution at the settlement boundary', async () => {
  let setupFailure: unknown;
  let refused = false;
  const f = await open(async (input) => {
    try {
      expect(input).not.toHaveProperty('originalExecution');
      changeExecutionBinding(f.core.sqlite, objectId, (ref) => {
        expect(ref).toMatchObject({
          executionId: expect.any(String),
          stepId: expect.any(String),
        });
        return undefined;
      });
      const projection = JSON.parse(imageOutbox(f.core.sqlite).projection) as {
        acquisitionDecisionDigest?: unknown;
      };
      expect(projection).not.toHaveProperty('originalExecutionRef');
      expect(projection.acquisitionDecisionDigest).toEqual(expect.any(String));
    } catch (error) {
      setupFailure = error;
      throw error;
    }
    const delivery = await observe(
      settlePreparedNanoHostImage(f.core, { state: 'ready', value: f.storage }, input)
    );
    refused = !delivery.ok;
    if (!delivery.ok) throw new Error('stop original delivery');
  });
  const a = await acquire(f);
  await a.send();
  const sent = await f.sync(1, 0);
  const settled = await observe(f.sync(2, sent.revision, success({ digest: imageDigest })));
  expect(setupFailure, String(setupFailure)).toBeUndefined();
  expect(refused).toBe(true);
  expect(settled.ok).toBe(false);
  await expectImageReceiptUnpublished(f);
});

function imageOutbox(sqlite: Database) {
  const row = sqlite
    .prepare(
      `SELECT state, projection_json AS projection
         FROM host_native_handoff_outbox
        WHERE object_id=? AND handoff_kind='image-prepared'`
    )
    .get(objectId) as { state: string; projection: string } | undefined;
  expect(row, 'image handoff row').toBeDefined();
  return row!;
}

async function expectImageReceiptUnpublished(f: {
  core: { sqlite: Database };
  receipt: () => Promise<unknown>;
}) {
  const pumped = await observe(
    getControlStoreWorkerClient().pumpNativeHandoffOutbox({
      databaseKey: `core:${f.core.sqlite.name}`,
      targetId,
      objectId,
      handoffKind: 'image-prepared',
    })
  );
  expect(pumped).toMatchObject({
    ok: false,
    error: {
      commit: 'not-committed',
      domain: {
        code: 'core_journal_refused',
        reasonCode: 'nanohost_object_protocol_fault',
        status: 409,
      },
    },
  });
  expect(await f.receipt()).toBeFalsy();
  expect(imageOutbox(f.core.sqlite).state).toBe('pending');
}

async function carryAckBatch(databaseKey: string, key: string) {
  const carried = await observe(
    getControlStoreWorkerClient().write(
      databaseKey,
      [{ mode: 'run', sql: 'CREATE TABLE ack_carrier(n INTEGER)', parameters: [] }],
      undefined,
      {
        originalKey: { kind: 'receipt', scope: databaseKey, key },
        deadline: deadlineFromTimeoutMs(5000),
      }
    )
  );
  expect(carried.ok, carried.ok ? key : String(carried.error)).toBe(true);
  if (carried.ok) expect(carried.value).toMatchObject({ disposition: 'committed' });
}

function persistRetirementInspection(
  core: Parameters<typeof writeRetirementInspectionStep>[0],
  requestId: string,
  body: {
    requestId: string;
    workspaceId: string;
    incarnationId: string;
    target: {
      targetId: string;
      identityId: string;
      deploymentId: string;
      physicalEpoch: string;
      connectionGeneration: number;
      receiptStoreId: string;
    };
    storageRef: string;
    attachmentGeneration: number;
    revision: number;
    scopeDigest: string;
    layoutDigest: string;
    targets: { target: string; volumeRef: string }[];
    detachedStopDigest: string;
  }
) {
  const ref = retirementInspectionRef(requestId);
  core.sqlite.transaction(() =>
    writeRetirementInspectionStep(
      core,
      localCoreJournalIntent({
        definitionVersion: CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
        executionId: ref.execution.executionId,
        stepId: ref.stepId,
        workId: requestId,
        fingerprint: commandInputHash(body),
        kind: 'inspect-cleanup',
        actorId: 'system:nanohost-storage-inspect',
        inputRefs: [canonicalJsonText(body)],
        authorityRefs: [imageDigest],
        carriage: {
          operation: 'storage.inspect',
          requestId,
          sequence: null,
          bindingRef: body.storageRef,
        },
        timestamp: '2026-12-14T00:00:00.000Z',
      })
    )
  )();
  return ref;
}
