// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import type { HostSandboxObjectSpec } from '@openkit/worker-protocol';
import { expect, it, onTestFinished, vi } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import { localCoreJournalIntent } from '../runtime/core-journal-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from '../runtime/execution-attempt-records.js';
import {
  CORE_WORKSPACE_RECOVERY_EXECUTION_DEFINITION,
  readExecutionJournalInvocation,
  retirementInspectionRef,
  writeRetirementInspectionStep,
} from '../runtime/execution-journal.js';
import { workerEnvironmentEffectRequestId } from '../runtime/nanohost-effect-identity.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { mutateAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import {
  acquire,
  build,
  imageDigest,
  objectId,
  openImageSession as open,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { writeOpenCoreIdleDeleteIntent } from '../test-support/open-core-idle-delete.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import { setTestNanoHostSandboxSlots } from '../test-support/sandbox-volume-fixture.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { commandInputHash } from './control-store-input.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { observeCoreWriteEntry } from './core-write-test-points.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import {
  host,
  physicalEpoch,
  receiptStoreId,
  targetId,
} from './core-write-witness-host.fixture.js';
import { journal, observe } from './core-write-witness-journal.fixture.js';
import type { CoreDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import {
  readNativeHandoffOutboxRow,
  readSandboxRuntimeBindingAndState,
} from './test-support/w1-u3-delta-b-acceptance.fixture.js';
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
async function makeAllocatedSpec(
  core: CoreDb,
  deleteRequestId = 'a'.repeat(64)
): Promise<HostSandboxObjectSpec> {
  const store = createTestStore({ dataRoot: core.dataRoot });
  const ownerUserId = ensureLocalUser(core);
  const triggerActor = { kind: 'user' as const, id: ownerUserId };
  const { id: workspaceId } = await store.createWorkspace('Allocated sandbox');
  recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId });
  const { id: threadId } = await store.createThread(workspaceId, 'Sandbox');
  const turnId = allocateEntityId('tu');
  const launchId = allocateEntityId('launch');
  const admission = createSchedulerAdmissionEntry(core, {
    workspaceId,
    threadId,
    turnId,
    queueEntryId: `queue-${turnId}`,
    backendId: 'nanohost',
    triggerActor,
    inputRef: {
      owner: { kind: 'workspace', workspaceId },
      inputId: `in_${turnId}`,
      digest: '1'.repeat(64),
    },
    requestedAgentId: 'agent_worker',
  });
  const { attemptId } = createSchedulerExecutionAttempt(core, {
    entry: admission,
    preparationInput: {},
  });
  const base = makeSpec(deleteRequestId);
  bindSchedulerExecutionAttemptSession(core, { attemptId, launchId });
  finalizeSchedulerExecutionAttemptInput(core, {
    attemptId,
    inputRef: base.packageSnapshotId,
    bindingRef: base.sandboxBindingRef,
  });
  return { ...base, attemptId, leaseId: attemptId };
}
const stop = ({
  incarnationId,
  sandboxId,
  originPhysicalEpoch,
  deleteRequestId,
}: HostSandboxObjectSpec) => ({ incarnationId, sandboxId, originPhysicalEpoch, deleteRequestId });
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

// B-1: the public writer, not the pure decision, owns the exact receipt and conflict.
it.each(['image', 'sandbox', 'storage', 'transfer'] as const)(
  'B-1 R6: a discarded %s admission reply replays the original revision exactly once',
  async (kind) => {
    const f = await open();
    const spec = makeSpec();
    const objects = {
      image,
      sandbox: { id: spec.incarnationId, kind: 'sandbox', want: 'run', spec },
      storage: {
        id: objectId,
        kind: 'storage',
        want: 'run',
        spec: { operation: 'inspect', storageRef: 'wst_u4', attachmentGeneration: 1 },
      },
      transfer: {
        id: objectId,
        kind: 'transfer',
        want: 'run',
        spec: {
          operation: 'export',
          incarnationId: spec.incarnationId,
          sandboxId: spec.sandboxId,
          slot: 'workspace',
          relativePath: 'out.txt',
          presence: 'required',
          purpose: 'terminal',
          terminalBarrierProved: true,
          maxByteLength: 1024,
        },
      },
    } as const;
    const object = objects[kind];
    const posted: { originalKey: unknown; inputDigest: string }[] = [];
    onTestFinished(
      observeCoreWriteEntry((event) => {
        if (event.kind === 'post' && event.originalKey.key === object.id)
          posted.push({ originalKey: event.originalKey, inputDigest: event.inputDigest });
      })
    );
    const send = () => f.exchange.upsertDesiredObject(targetId, object);
    // Vary metadata only: a changed spec would exercise the distinct immutable-spec refusal.
    const changed = () =>
      object.kind === 'sandbox'
        ? f.exchange.upsertDesiredObject(targetId, object, { stopMode: 'idle' })
        : f.exchange.upsertDesiredObject(targetId, object, null, undefined, physicalEpoch);
    // Drop only the caller's answer. Obtain the expected revision from durable state.
    await send();
    const first = f.object(object.id)!;
    const receipt = () =>
      f.core.sqlite
        .prepare(
          'SELECT scope_json,input_hash,response_kind,receipt_seq FROM idempotency_requests WHERE request_id=?'
        )
        .all(object.id) as {
        scope_json: string;
        input_hash: string;
        response_kind: string;
        receipt_seq: number;
      }[];
    const original = receipt();
    expect(original).toHaveLength(1);
    const row = original[0]!;
    expect(row.response_kind).toBe('product-committed');
    expect(posted[0]).toEqual({
      originalKey: JSON.parse(row.scope_json),
      inputDigest: row.input_hash,
    });
    const later = await f.exchange.upsertDesiredObject(targetId, { ...image, id: '9'.repeat(64) });
    expect(later).toBeGreaterThan(first.desiredRevision);
    expect(await send()).toBe(first.desiredRevision);
    expect(posted[1]).toEqual(posted[0]);
    const conflict = await observe(changed());
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect([String(conflict.error), JSON.stringify(conflict.error)].join(' ')).toMatch(
        /input[-_ ]?conflict/i
      );
    }
    expect(posted[2]?.originalKey).toEqual(posted[0]!.originalKey);
    expect(posted[2]?.inputDigest).not.toBe(row.input_hash);
    expect(f.object(object.id)).toStrictEqual(first);
    expect((await f.exchange.readDesiredSet(targetId)).revision).toBe(later);
    expect(receipt()).toStrictEqual(original);
  }
);

it('UB1 R6: the replay reply limit is in bytes, not JS characters', async () => {
  const f = await host();
  const client = getControlStoreWorkerClient();
  await client.runtimePolicyPublication(f.core, { kind: 'inspect' });
  const db = `core:${f.core.sqlite.name}`;
  const originalKey = { kind: 'receipt' as const, scope: db, key: 'byte-count' };
  const write = () =>
    client.write(
      db,
      [
        { mode: 'run', sql: 'INSERT INTO u3_probe VALUES (1)', parameters: [] },
        { mode: 'get', sql: 'SELECT ? AS n', parameters: ['界'.repeat(7000)] },
      ],
      undefined,
      { originalKey, deadline: deadlineFromTimeoutMs(5000) }
    );
  await client.write(db, [
    { mode: 'run', sql: 'CREATE TABLE u3_probe(n INTEGER)', parameters: [] },
  ]);
  expect((await write()).disposition).toBe('committed');
  const replay = await write();
  expect(f.core.sqlite.prepare('SELECT count(*) FROM u3_probe').pluck().get()).toBe(1);
  const bytes = f.core.sqlite
    .prepare(
      "SELECT length(CAST(json_extract(response_json,'$.replayReply') AS BLOB)) FROM idempotency_requests WHERE request_id='byte-count'"
    )
    .pluck()
    .get();
  expect({ bytes, notRetained: replay.replyNotRetained }).toEqual({
    bytes: null,
    notRetained: true,
  });
});

it('UB2 R6: replaying an advance must not eat the previous successful ACK', async () => {
  const f = await open();
  await f.exchange.upsertDesiredObject(targetId, image);
  const withdraw = () => f.exchange.advanceDesiredWant(targetId, objectId, 'absent');
  const first = await withdraw();
  expect(f.object(objectId)?.want).toBe('forget');
  const sibling = '2'.repeat(64);
  await f.exchange.upsertDesiredObject(targetId, { ...image, id: sibling });
  expect(await withdraw()).toBe(first);
  await f.exchange.upsertDesiredObject(targetId, { ...image, id: '3'.repeat(64) });
  const acks = f.core.sqlite
    .prepare(
      'SELECT request_id,acknowledged_at,expires_at FROM idempotency_requests WHERE request_id=?'
    )
    .all(sibling);
  expect(acks).toMatchObject([
    { acknowledged_at: expect.any(String), expires_at: expect.any(String) },
  ]);
});

it('UB9 R6: a large journal result still reports a committed replay without a body', async () => {
  const f = await open();
  await f.sync(1, 0);
  const client = getControlStoreWorkerClient();
  const wire = journal(f, f.authority.connectionId!(f.peer.physical)!);
  const spec = { ...makeSpec(), environment: { NOTE: 'a'.repeat(20000) } };
  const { options } = wire.admission(spec.incarnationId);
  const call = () =>
    client.coreJournal(
      wire.database,
      {
        kind: 'host-desired-objects',
        mutation: {
          kind: 'upsert',
          targetId,
          object: { id: spec.incarnationId, kind: 'sandbox', want: 'run', spec },
        },
      },
      options
    );
  const first = await call();
  expect(first.disposition).toBe('product-committed');
  expect(first.result!.length).toBeGreaterThan(16384);
  const replay = await observe(call());
  if (!replay.ok && replay.error instanceof Error) {
    const { name, code, commit } = replay.error as Error & { code?: string; commit?: string };
    expect.fail(`expected exact-replay without a body; got ${name} ${code}/${commit}`);
  }
  expect(replay).toMatchObject({
    ok: true,
    value: { disposition: 'exact-replay', productWritten: false, replyNotRetained: true },
  });
});

it('UB10 R6: a failed retry cannot provide proof of noncommit for the pruned original', async () => {
  const f = await host();
  const client = getControlStoreWorkerClient();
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
  expect((await observe(put())).ok).toBe(false);
  expect(digests).toEqual([digests[0], digests[0]]);
  expect(f.core.sqlite.prepare('SELECT count(*) FROM retry_probe').pluck().get()).toBe(1);
  expect(await read()).not.toMatchObject({ kind: 'proved-not-committed' });
});

it('UB11 R6: expiry does not turn the original admission key into an advance key', async () => {
  const f = await open();
  const wire = journal(f, f.authority.connectionId!(f.peer.physical)!);
  await f.exchange.upsertDesiredObject(targetId, image);
  await f.sync(1, 0);
  const client = getControlStoreWorkerClient();
  const rows = () =>
    f.core.sqlite
      .prepare(
        "SELECT count(*) FROM idempotency_requests WHERE command_name='core-write.receipt' AND request_id=?"
      )
      .pluck()
      .get(objectId);
  expect(rows()).toBe(1);
  await client.transition(wire.database, {
    kind: 'command-receipt',
    stage: 'maintenance',
    scope: { coreId: 'server' },
    referenceTime: new Date(Date.now() + 90 * 86400000).toISOString(),
  });
  expect(rows()).toBe(0);
  const { options } = wire.admission(objectId);
  expect(options.originalKey.key).toBe(objectId);
  const outcome = await observe(
    publishCoreJournal(
      f.core,
      {
        kind: 'host-desired-objects',
        mutation: {
          kind: 'advance-want',
          advanceRequestId: 'advance-after-prune',
          targetId,
          objectId,
          want: 'absent',
        },
      },
      options
    )
  );
  expect({ accepted: outcome.ok, rows: rows(), want: f.object(objectId)?.want }).toEqual({
    accepted: false,
    rows: 0,
    want: 'run',
  });
});

it('UB12 R7: a backup cannot acquire its cut while a registered Core snapshot is in flight', async () => {
  const f = await open();
  await f.exchange.upsertDesiredObject(targetId, image);
  const db = `core:${f.core.sqlite.name}`;
  const client = getControlStoreWorkerClient();
  const entered = Promise.withResolvers<void>();
  const post = Worker.prototype.postMessage;
  let resume: (() => void) | undefined;
  const hook = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    ...args
  ) {
    if (!resume && args[0]?.kind === 'read-snapshot' && args[0].request?.databaseKey === db) {
      resume = () => post.apply(this, args);
      entered.resolve();
      return;
    }
    post.apply(this, args);
  });
  const read = f.exchange.readDesiredObject(targetId, objectId);
  const active = await Promise.race([entered.promise.then(() => true), delay(3000, false)]);
  hook.mockRestore();
  expect(active).toBe(true);
  const hold = client.pauseForDataRootBackup(db);
  const before = await Promise.race([hold.then(() => 'held'), delay(100, 'draining')]);
  resume!();
  const snapshot = await read;
  const release = await hold;
  release();
  expect(snapshot?.want).toBe('run');
  expect(before).toBe('draining');
});

it('UB3 R8: public metadata is not an authenticated exact Stop proof', async () => {
  const f = await open();
  const spec = await makeAllocatedSpec(f.core);
  const id = spec.incarnationId;
  await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);
  expect(f.object(id)).toMatchObject({ want: 'run', contactLevel: 1 });
  const patch = await observe(
    f.exchange.advanceDesiredWant(targetId, id, 'run', { retainedExactStopProof: exact(spec) })
  );
  if (!patch.ok) return;
  expect(f.object(id)?.lastStatus).toBeNull();
  const answer = await observe(
    f.exchange.stopSandboxObject({ ...stop(spec), signal: AbortSignal.timeout(1500) })
  );
  expect(answer).not.toMatchObject({ ok: true, value: { state: 'deleted', proofKind: 'exact' } });
});

it('UB4 R8: a zero-row desired update rolls back the bound cancellation and revision', async () => {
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
    "CREATE TRIGGER miss_row BEFORE UPDATE OF want ON host_desired_objects WHEN NEW.want='forget' BEGIN SELECT RAISE(IGNORE); END"
  );
  try {
    const result = await observe(f.exchange.withdrawImageObject(objectId, targetId));
    expect({
      accepted: result.ok,
      revision: rev(),
      step: a.steps(),
      want: f.object(objectId)?.want,
    }).toMatchObject({
      accepted: false,
      revision: before,
      step: [{ state: 'intent' }],
      want: 'run',
    });
  } finally {
    f.core.sqlite.exec('DROP TRIGGER miss_row');
  }
});

it('UB5 R8: an unrelated idle delete cannot hold a sibling with valid never_started', async () => {
  const f = await open();
  const a = makeSpec();
  const b = makeSpec(a.deleteRequestId);
  await writeOpenCoreIdleDeleteIntent(f.core, {
    ...a,
    targetId,
    deploymentId: readDataRootLayoutMarker(f.core.dataRoot).deploymentId,
    physicalEpoch,
  });
  await f.exchange.upsertDesiredObject(targetId, {
    kind: 'sandbox',
    id: a.incarnationId,
    want: 'absent',
    spec: a,
  });
  const admitted = await observe(f.exchange.admitSandboxObject({ spec: b }));
  if (!admitted.ok) return;
  await f.sync(1, 0);
  expect(f.object(b.incarnationId)).toMatchObject({ want: 'run', contactLevel: 1 });
  const rev = await f.exchange.advanceDesiredWant(targetId, b.incarnationId, 'absent');
  await f.sync(
    2,
    rev,
    { kind: 'sandbox', id: a.incarnationId, phase: 'absent', proof: { kind: 'never_started' } },
    { kind: 'sandbox', id: b.incarnationId, phase: 'absent', proof: { kind: 'never_started' } }
  );
  expect(
    readExecutionJournalInvocation(f.core, {
      execution: { owner: { kind: 'server' }, executionId: `idle-cleanup:${a.deleteRequestId}` },
      stepId: `effect:${a.deleteRequestId}`,
    }).state
  ).toBe('intent');
  expect(f.object(b.incarnationId)?.want).toBe('forget');
});

it('UB6 R8: a failed Create report does not release an exposed, withdrawn sandbox', async () => {
  const f = await open();
  const spec = await makeAllocatedSpec(f.core);
  await f.exchange.admitSandboxObject({ spec });
  await f.sync(1, 0);
  const rev = await f.exchange.advanceDesiredWant(targetId, spec.incarnationId, 'absent');
  const withdrawn = await f.sync(2, 0);
  expect(withdrawn.revision).toBe(rev);
  await f.sync(3, rev, {
    id: spec.incarnationId,
    kind: 'sandbox',
    phase: 'failed',
    cause: 'create_failed',
    residue: 'none',
    attempt: 1,
  });
  expect(f.object(spec.incarnationId)?.want).toBe('absent');
});

it('UB13 R8: a standalone handoff retry cannot expose another object without Sync', async () => {
  const f = await open(async (input) => {
    await settlePreparedNanoHostImage(f.core, { state: 'ready', value: f.storage }, input);
    throw new Error('lose the Native ACK after delivery');
  });
  const admitted = await build(f);
  const sent = await f.sync(1, 0);
  expect(sent.revision).toBe(admitted.revision);
  await expect(f.sync(2, sent.revision, success({ digest: imageDigest }))).rejects.toThrow(
    'lose the Native ACK after delivery'
  );
  expect(await f.receipt()).toMatchObject({ outcome: { kind: 'success', imageDigest } });
  expect(readNativeHandoffOutboxRow(f.core, targetId, objectId, 'image-prepared')).toMatchObject({
    state: 'pending',
    originalKey: objectId,
    resultDigest: imageDigest,
  });
  const sibling = '4'.repeat(64);
  await f.exchange.upsertDesiredObject(targetId, { ...image, id: sibling });
  expect(f.object(sibling)?.contactLevel).toBe(0);
  await getControlStoreWorkerClient().pumpNativeHandoffOutbox({
    databaseKey: `core:${f.core.sqlite.name}`,
    targetId,
    objectId,
    handoffKind: 'image-prepared',
  });
  expect(readNativeHandoffOutboxRow(f.core, targetId, objectId, 'image-prepared')).toMatchObject({
    state: 'completed',
    completedAt: expect.any(String),
  });
  const contact = f.object(sibling)?.contactLevel;
  await f.exchange.advanceDesiredWant(targetId, sibling, 'absent');
  expect({ contact, want: f.object(sibling)?.want }).toEqual({ contact: 0, want: 'forget' });
});

it('UB14 R8: mark-zero withdrawal cannot forget a retirement inspection and strand its bound intent', async () => {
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
      targetId,
      identityId: targetId,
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
  await f.exchange.upsertDesiredObject(
    targetId,
    {
      id: requestId,
      kind: 'storage',
      want: 'run',
      spec: { operation: 'inspect', storageRef, attachmentGeneration: 1 },
    },
    { retirementInspection: true },
    undefined,
    physicalEpoch
  );
  expect(f.object(requestId)?.contactLevel).toBe(0);
  const state = () => readExecutionJournalInvocation(f.core, ref).state;
  expect(state()).toBe('intent');
  await f.exchange.withdrawStorageObject(requestId, targetId);
  expect({ want: f.object(requestId)?.want, step: state() }).toEqual({
    want: 'forget',
    step: 'cancelled',
  });
});

it('UB7 R10: an accepted image.build cannot bypass the handoff by omitting optional metadata', async () => {
  const f = await open();
  const body = Buffer.from('FROM scratch\n');
  const admitted = await observe(
    f.exchange.admitImageObject({
      objectId,
      operation: 'image.build',
      dockerfileBody: body,
      spec: {
        operation: 'build',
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
      },
    })
  );
  if (!admitted.ok) return;
  await f.sync(1, admitted.value.revision, success({ digest: imageDigest }));
  expect(await f.receipt()).toBeNull();
  const outbox = f.core.sqlite
    .prepare('SELECT state FROM host_native_handoff_outbox WHERE object_id=?')
    .pluck()
    .get(objectId);
  expect({ want: f.object(objectId)?.want, outbox }).toMatchObject({
    want: expect.not.stringMatching(/^forget$/),
    outbox: 'pending',
  });
});

it('UB8 R10: Native does not accept the correct acquisition digest for a different execution', async () => {
  let forwarded = false;
  const f = await open(async (input) => {
    expect.soft(input).not.toHaveProperty('originalExecution');
    changeExecutionBinding(f.core.sqlite, objectId, (ref) => {
      expect(ref).toBeDefined();
      return { ...ref, stepId: randomUUID() };
    });
    const delivery = await observe(
      settlePreparedNanoHostImage(f.core, { state: 'ready', value: f.storage }, input)
    );
    expect.soft(delivery.ok).toBe(false);
    forwarded = true;
    throw new Error('stop the original delivery');
  });
  const a = await acquire(f);
  const admitted = await a.send();
  const sent = await f.sync(1, 0);
  expect(sent.revision).toBe(admitted.revision);
  await expect(f.sync(2, sent.revision, success({ digest: imageDigest }))).rejects.toThrow(
    'stop the original delivery'
  );
  expect(forwarded).toBe(true);
  // The handoff lives in host_native_handoff_outbox, not in the desired-object metadata.
  const handoff = () =>
    f.core.sqlite
      .prepare(
        `SELECT handoff_kind AS handoffKind, state FROM host_native_handoff_outbox
         WHERE object_id=?`
      )
      .all(objectId);
  expect(handoff()).toEqual([{ handoffKind: 'image-prepared', state: 'pending' }]);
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
      },
    },
  });
  expect.soft((await f.receipt())?.requestId).toBeUndefined();
  // Native refused the other execution, so the handoff did not complete.
  expect(handoff()).toEqual([
    { handoffKind: 'image-prepared', state: expect.not.stringMatching(/^completed$/) },
  ]);
});

it('UB15 R10: stopped on another binding is not the receipt for this idle Delete', async () => {
  const f = await open();
  const spec = makeSpec();
  const id = spec.incarnationId;
  await writeOpenCoreIdleDeleteIntent(f.core, {
    ...spec,
    targetId,
    deploymentId: f.deploymentId,
    physicalEpoch,
  });
  const rev = await f.exchange.upsertDesiredObject(targetId, {
    id,
    kind: 'sandbox',
    want: 'absent',
    spec,
  });
  const sent = await f.sync(1, 0);
  expect(sent.revision).toBe(rev);
  await f.sync(2, sent.revision, { id, kind: 'sandbox', phase: 'absent', proof: exact(spec) });
  expect(readNativeHandoffOutboxRow(f.core, targetId, id, 'sandbox-runtime')).toMatchObject({
    state: 'pending',
    originalKey: spec.deleteRequestId,
  });
  expect(
    readExecutionJournalInvocation(f.core, {
      execution: { owner: { kind: 'server' }, executionId: `idle-cleanup:${spec.deleteRequestId}` },
      stepId: `effect:${spec.deleteRequestId}`,
    }).state
  ).toBe('intent');
  await mutateAdmittedTestNanoHost(f.core, (db) => setTestNanoHostSandboxSlots(db, targetId, 5));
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
      [id, 'stopped', 'unknown', 'draining'],
    ],
  });
  const other = readSandboxRuntimeBindingAndState(f.core, id);
  expect(other).toMatchObject({ state: 'stopped', binding: expect.not.stringMatching(/^bind-/) });
  await getControlStoreWorkerClient().pumpNativeHandoffOutbox({
    databaseKey: `core:${f.core.sqlite.name}`,
    targetId,
    objectId: id,
    handoffKind: 'sandbox-runtime',
  });
  const step = readExecutionJournalInvocation(f.core, {
    execution: { owner: { kind: 'server' }, executionId: `idle-cleanup:${spec.deleteRequestId}` },
    stepId: `effect:${spec.deleteRequestId}`,
  }).state;
  const completed =
    readNativeHandoffOutboxRow(f.core, targetId, id, 'sandbox-runtime')?.state === 'completed';
  expect({ step, completed }).not.toEqual({ step: 'intent', completed: true });
});
