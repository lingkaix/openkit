// openkit-test-platform: posix
// Class A reproduction. Each test asserts the expected result from verify2-findings.md.
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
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
import {
  imageDigest,
  objectId,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { writeOpenCoreIdleDeleteIntent } from '../test-support/open-core-idle-delete.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { commandInputHash } from './control-store-input.js';
import { physicalEpoch, receiptStoreId, targetId } from './core-write-witness-host.fixture.js';
import { serverStoragePath } from './fs-layout.js';
import {
  acquireInput,
  admitImageIntent,
  buildInput,
  failed,
  owner,
  sandboxSpec,
} from './w1-b-owner.fixture.js';

type Fixture = Awaited<ReturnType<typeof owner>>;
const otherId = '2'.repeat(64);
const storageId = '5'.repeat(64);

function lastSent(f: Fixture) {
  return (
    f.core.sqlite
      .prepare('SELECT last_sent_revision AS n FROM host_desired_revisions WHERE target_id=?')
      .get(targetId) as { n: number }
  ).n;
}
function blobCount(f: Fixture, digest: string) {
  return f.core.sqlite
    .prepare('SELECT COUNT(*) AS n FROM host_object_blobs WHERE digest=?')
    .get(digest) as { n: number };
}
function outbox(f: Fixture, id = objectId) {
  return f.core.sqlite
    .prepare(
      'SELECT handoff_kind, state, result_digest FROM host_native_handoff_outbox WHERE object_id=?'
    )
    .get(id) as { handoff_kind: string; state: string; result_digest: string } | undefined;
}
function tables(f: Fixture) {
  return {
    objects: f.core.sqlite
      .prepare('SELECT * FROM host_desired_objects ORDER BY target_id, object_id')
      .all(),
    revisions: f.core.sqlite
      .prepare('SELECT * FROM host_desired_revisions ORDER BY target_id')
      .all(),
    outbox: f.core.sqlite
      .prepare('SELECT * FROM host_native_handoff_outbox ORDER BY handoff_id')
      .all(),
    blobs: f.core.sqlite.prepare('SELECT digest FROM host_object_blobs ORDER BY digest').all(),
  };
}
async function expectRefusal(f: Fixture, input: object, code = 'nanohost_object_protocol_fault') {
  const before = tables(f);
  const result = await f.request(input);
  expect(result.ok).toBe(false);
  expect(result.code).toBe(code);
  expect(result.changes).toBe(0);
  expect(tables(f)).toEqual(before);
  return result;
}
function stop(id: string, sandboxId = id) {
  return {
    id,
    kind: 'sandbox' as const,
    phase: 'absent' as const,
    proof: {
      kind: 'exact_stop' as const,
      sandboxId,
      incarnationId: sandboxId,
      originPhysicalEpoch: physicalEpoch,
      observingPhysicalEpoch: physicalEpoch,
      writerObservation: {},
    },
  };
}
const neverStarted = (id: string, kind: 'image' | 'sandbox' | 'storage' = 'image') => ({
  id,
  kind,
  phase: 'absent' as const,
  proof: { kind: 'never_started' as const },
});
const queued = (id: string, kind: 'image' | 'sandbox' = 'image') => ({
  id,
  kind,
  phase: 'queued' as const,
  waitsFor: [],
});

it('A-1 a shared dockerfile blob survives Forget on another target', async () => {
  const f = await owner();
  await f.send(buildInput);
  const sent = await f.sync(0);
  await f.sync(sent.revision, success({ digest: imageDigest }));
  expect((await f.pump(true)).ok).toBe(true);
  expect(f.object(objectId)?.want).toBe('forget');
  const digest = buildInput.object.spec.dockerfileDigest;
  expect(blobCount(f, digest).n).toBe(1);
  f.core.sqlite
    .prepare(
      `INSERT INTO host_desired_objects (
        target_id, object_id, kind, want, spec_json, spec_digest, desired_revision,
        ever_contacted, origin_epoch_id, settlement_meta_json, created_at, updated_at, schema_version
      ) VALUES (?, ?, 'image', 'run', ?, ?, 1, 0, ?, ?, datetime('now'), datetime('now'), 1)`
    )
    .run(
      'host-2',
      otherId,
      JSON.stringify(buildInput.object.spec),
      sha256CanonicalJson(buildInput.object.spec),
      physicalEpoch,
      JSON.stringify({
        runSentRevision: null,
        absentSentRevision: null,
        forgetSentRevision: null,
        refusedEvidence: [],
      })
    );
  const emitted = await f.sync(lastSent(f), success({ digest: imageDigest }));
  const closed = await f.sync(emitted.revision);
  expect(closed.objects ?? []).toEqual([]);
  expect(f.object(objectId)?.forgottenAt).toEqual(expect.any(String));
  expect(blobCount(f, digest).n).toBe(1);
});

it('A-1 the same target keeps a blob a sibling still references', async () => {
  const f = await owner();
  await f.send(buildInput);
  const sibling = {
    ...buildInput,
    object: { ...buildInput.object, id: otherId },
  };
  await f.send(sibling);
  const sent = await f.sync(0);
  await f.sync(sent.revision, success({ digest: imageDigest }), queued(otherId));
  expect((await f.pump(true)).ok).toBe(true);
  const emitted = await f.sync(lastSent(f), success({ digest: imageDigest }), queued(otherId));
  await f.sync(emitted.revision, queued(otherId));
  expect(blobCount(f, buildInput.object.spec.dockerfileDigest).n).toBe(1);
  expect(f.object(otherId)?.want).toBe('run');
});

it('A-2 a new physical Epoch cannot prove the first Epoch never started', async () => {
  const f = await owner();
  await f.send(acquireInput);
  await f.sync(0);
  await f.advance();
  expect(f.object(objectId)).toMatchObject({ want: 'absent', contactLevel: 1 });
  f.current.physicalEpoch = 'hepoch_01950000-0000-7000-8000-000000000002';
  f.current.connectionGeneration += 1;
  const emitted = await f.sync(0);
  expect(emitted.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'absent' }));
  await f.sync(emitted.revision, neverStarted(objectId));
  expect(f.object(objectId)?.want).toBe('absent');
  expect(f.object(objectId)?.forgottenAt ?? null).toBeNull();
});

it('A-2 the same Epoch accepts never_started after a generation change', async () => {
  const f = await owner();
  await f.send(acquireInput);
  await f.sync(0);
  await f.advance();
  expect(f.object(objectId)).toMatchObject({ want: 'absent', contactLevel: 1 });
  f.current.connectionGeneration += 1;
  const emitted = await f.sync(0);
  expect(emitted.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'absent' }));
  await f.sync(emitted.revision, neverStarted(objectId));
  expect(f.object(objectId)?.want).toBe('forget');
});

it('A-3 an open idle-delete receipt survives a verified epoch replacement', async () => {
  const f = await owner();
  const spec = sandboxSpec();
  await writeOpenCoreIdleDeleteIntent(f.core, {
    ...spec,
    targetId,
    physicalEpoch,
    deploymentId: f.deploymentId,
  });
  await f.send({
    kind: 'upsert',
    targetId,
    object: { id: spec.incarnationId, kind: 'sandbox', want: 'absent', spec },
  });
  await f.sync(0);
  const next = 'hepoch_01950000-0000-7000-8000-000000000002';
  const native = new Database(serverStoragePath(f.core.dataRoot, 'nanohost'));
  expect(
    native
      .prepare(
        'UPDATE nanohost_physical_epochs SET fenced_by_epoch=?, fence_proof_ref=? WHERE physical_epoch=?'
      )
      .run(next, 'fence-1', physicalEpoch).changes
  ).toBe(1);
  native.close();
  f.current.physicalEpoch = next;
  f.current.connectionGeneration += 1;
  const emitted = await f.sync(0);
  await f.sync(emitted.revision, {
    id: spec.incarnationId,
    kind: 'sandbox',
    phase: 'absent',
    proof: {
      kind: 'epoch_replacement',
      originPhysicalEpoch: physicalEpoch,
      observingPhysicalEpoch: next,
      fenceRef: 'fence-1',
    },
  });
  expect(f.object(spec.incarnationId)?.want).not.toBe('forget');
  expect(
    f.core.sqlite
      .prepare('SELECT state FROM control_execution_steps WHERE execution_id=?')
      .get(`idle-cleanup:${spec.deleteRequestId}`)
  ).toEqual({ state: 'intent' });
});

it('A-4 a Run sandbox that reports its own exact_stop is a non-proof', async () => {
  const f = await owner();
  const spec = sandboxSpec();
  await f.send({
    kind: 'upsert',
    targetId,
    object: { id: spec.incarnationId, kind: 'sandbox', want: 'run', spec },
  });
  const sent = await f.sync(0);
  await f.sync(sent.revision, stop(spec.incarnationId));
  expect(f.object(spec.incarnationId)?.want).toBe('run');
});

it('A-4 a late failure after an unexposed Forget is ignored', async () => {
  const f = await owner();
  await f.send(buildInput);
  await f.advance();
  const sent = await f.sync(0);
  expect(sent.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'forget' }));
  await f.sync(sent.revision, { ...failed, id: objectId });
  expect(f.object(objectId)).toMatchObject({ want: 'forget', contactLevel: 0 });
  expect(outbox(f)).toBeUndefined();
});

it('A-5 a pending handoff is not completed by a substituted never_started status', async () => {
  const f = await owner();
  await f.send(buildInput);
  const sent = await f.sync(0);
  await f.sync(sent.revision, failed);
  expect(outbox(f)?.state).toBe('pending');
  f.core.sqlite
    .prepare(
      'UPDATE host_desired_objects SET last_status_json=?, ever_contacted=2 WHERE object_id=?'
    )
    .run(JSON.stringify(neverStarted(objectId)), objectId);
  await expectRefusal(f, {
    kind: 'pump',
    targetId,
    objectId,
    handoffKind: 'image-prepared',
  });
  expect(f.object(objectId)?.want).toBe('absent');
});

it('A-6 SQL NULL settlement_meta_json refuses the next sync', async () => {
  const f = await owner();
  await f.send(acquireInput);
  const sent = await f.sync(0);
  expect(
    f.core.sqlite
      .prepare('UPDATE host_desired_objects SET settlement_meta_json=NULL WHERE object_id=?')
      .run(objectId).changes
  ).toBe(1);
  await expectRefusal(f, f.inventory(sent.revision));
});

it('A-6 a missing revision row refuses the first sync', async () => {
  const f = await owner();
  await f.send(acquireInput);
  expect(f.core.sqlite.prepare('DELETE FROM host_desired_revisions').run().changes).toBeGreaterThan(
    0
  );
  await expectRefusal(f, f.inventory(0));
  expect(f.object(objectId)?.contactLevel).toBe(0);
});

it('A-7 a bogus pending outbox state refuses the exchange', async () => {
  const f = await owner();
  await f.send(buildInput);
  const sent = await f.sync(0);
  await f.sync(sent.revision, failed);
  f.core.sqlite.exec(`
    CREATE TABLE host_native_handoff_outbox_bogus (
      handoff_id text PRIMARY KEY NOT NULL,
      target_id text NOT NULL,
      object_id text NOT NULL,
      handoff_kind text NOT NULL,
      original_key text NOT NULL,
      result_digest text NOT NULL,
      projection_json text NOT NULL,
      state text NOT NULL,
      created_at text NOT NULL,
      completed_at text,
      schema_version integer NOT NULL
    );
    INSERT INTO host_native_handoff_outbox_bogus SELECT * FROM host_native_handoff_outbox;
    DROP TABLE host_native_handoff_outbox;
    ALTER TABLE host_native_handoff_outbox_bogus RENAME TO host_native_handoff_outbox;
  `);
  expect(
    f.core.sqlite
      .prepare("UPDATE host_native_handoff_outbox SET state='bogus' WHERE object_id=?")
      .run(objectId).changes
  ).toBe(1);
  await expectRefusal(f, f.inventory(0));
});

it('A-8 a rewritten sandbox spec digest still refuses an identity change', async () => {
  const f = await owner();
  const spec = sandboxSpec();
  await f.send({
    kind: 'upsert',
    targetId,
    object: { id: spec.incarnationId, kind: 'sandbox', want: 'run', spec },
  });
  await f.sync(0);
  const changed = { ...spec, backendSessionId: 'sbxi_01950000-0000-7000-8000-000000000099' };
  f.core.sqlite
    .prepare('UPDATE host_desired_objects SET spec_json=?, spec_digest=? WHERE object_id=?')
    .run(JSON.stringify(changed), sha256CanonicalJson(changed), spec.incarnationId);
  await expectRefusal(f, f.inventory(0, queued(spec.incarnationId, 'sandbox')));
});

it('A-8 a corrupt historical spec refuses a later report of that id', async () => {
  const f = await owner();
  await f.send(acquireInput);
  await f.advance();
  const sent = await f.sync(0);
  await f.sync(sent.revision, neverStarted(objectId));
  const closed = await f.sync(f.object(objectId)!.desiredRevision);
  expect(f.object(objectId)?.forgottenAt).toEqual(expect.any(String));
  f.core.sqlite
    .prepare('UPDATE host_desired_objects SET spec_json=\'{"operation":"nope"}\' WHERE object_id=?')
    .run(objectId);
  await expectRefusal(f, f.inventory(closed.revision, neverStarted(objectId)));
});

it('A-9 advance-want with an explicit undefined patch refuses before any write', async () => {
  const f = await owner();
  await f.send(acquireInput);
  const input = {
    kind: 'advance-want',
    targetId,
    objectId,
    want: 'absent',
    advanceRequestId: 'advance-undefined',
    settlementMetaPatch: { bogus: null },
  };
  await expectRefusal(f, input, 'nanohost_object_spec_conflict');
  expect(f.object(objectId)?.want).toBe('run');
});

it('A-9 a missing object with a bogus advance patch refuses at the entry', async () => {
  const f = await owner();
  await expectRefusal(f, {
    kind: 'advance-want',
    targetId,
    objectId: 'missing-object',
    want: 'absent',
    advanceRequestId: 'missing-object',
    settlementMetaPatch: { decidedStepOutcome: 'x' },
  });
});

it('A-10 a second upsert cannot change inputDigest of a sent build', async () => {
  const f = await owner();
  await f.send(buildInput);
  await f.sync(0);
  const before = f.object(objectId);
  await expectRefusal(
    f,
    {
      ...buildInput,
      object: { ...buildInput.object, want: 'absent' },
      settlementMeta: { ...buildInput.settlementMeta, inputDigest: `sha256:${'c'.repeat(64)}` },
    },
    'nanohost_object_spec_conflict'
  );
  expect(f.object(objectId)?.want).toBe(before?.want);
});

it('A-11 an export staged without path and slot is a contradictory final', async () => {
  const f = await owner();
  const spec = sandboxSpec();
  const transferId = '6'.repeat(64);
  await f.send({
    kind: 'upsert',
    targetId,
    object: {
      id: transferId,
      kind: 'transfer',
      want: 'run',
      spec: {
        operation: 'export',
        incarnationId: spec.incarnationId,
        sandboxId: spec.sandboxId,
        slot: 'result',
        relativePath: 'out.txt',
        presence: 'required',
        purpose: 'terminal',
        maxByteLength: 100,
        finalStatusAccepted: true,
      },
    },
  });
  const sent = await f.sync(0);
  await f.send({
    kind: 'advance-want',
    targetId,
    objectId: transferId,
    want: 'run',
    advanceRequestId: 'stage-export',
    settlementMetaPatch: {
      stagedExport: {
        stagingPath: '/tmp/out',
        byteLength: 4,
        sha256: imageDigest,
      },
    },
  });
  await f.sync(sent.revision, {
    id: transferId,
    kind: 'transfer',
    phase: 'succeeded',
    attempt: 1,
    result: { state: 'exported', byteLength: 4, sha256: imageDigest },
  });
  expect(f.object(transferId)?.want).toBe('absent');
  expect(f.object(transferId)?.lastStatus?.phase).toBe('failed');
});

it('A-12 a failed sandbox with an illegal storage evidence kind is contradictory', async () => {
  const f = await owner();
  const spec = sandboxSpec();
  await f.send({
    kind: 'upsert',
    targetId,
    object: { id: spec.incarnationId, kind: 'sandbox', want: 'run', spec },
  });
  const sent = await f.sync(0);
  await f.sync(sent.revision, {
    id: spec.incarnationId,
    kind: 'sandbox',
    phase: 'failed',
    attempt: 1,
    cause: 'effect_failed',
    residue: 'present',
    detail: {
      failureCode: 'effect_failed',
      outcomeDigest: imageDigest,
      storageEvidence: { state: 'prior_available', kind: 'bad' },
    },
  });
  expect(f.object(spec.incarnationId)?.lastStatus).toMatchObject({
    phase: 'failed',
    cause: 'contradictory_final',
  });
});

it('A-13 an empty sync refuses an acquire step whose reference was cleared', async () => {
  const f = await owner();
  await admitImageIntent(f);
  await f.sync(0);
  const cleared = { operation: 'acquire', imageReference: null };
  f.core.sqlite
    .prepare(`UPDATE host_desired_objects SET spec_json=?, spec_digest=? WHERE object_id=?`)
    .run(JSON.stringify(cleared), sha256CanonicalJson(cleared), objectId);
  await expectRefusal(f, f.inventory(0));
});

async function admittedAllocation(f: Fixture) {
  const store = createTestStore({ dataRoot: f.core.dataRoot });
  const ownerUserId = ensureLocalUser(f.core);
  const { id: workspaceId } = await store.createWorkspace('Allocation witness');
  recordWorkspaceOwnerMembership({ coreDb: f.core, workspaceId, ownerUserId });
  const { id: threadId } = await store.createThread(workspaceId, 'Withdrawal');
  const entry = createSchedulerAdmissionEntry(f.core, {
    workspaceId,
    threadId,
    turnId: allocateEntityId('tu'),
    queueEntryId: 'queue-witness',
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: ownerUserId },
    inputRef: {
      owner: { kind: 'workspace', workspaceId },
      inputId: 'in_witness',
      digest: '1'.repeat(64),
    },
    requestedAgentId: 'agent_worker',
  });
  const { attemptId } = createSchedulerExecutionAttempt(f.core, { entry, preparationInput: {} });
  const spec = { ...sandboxSpec(), attemptId, leaseId: attemptId };
  bindSchedulerExecutionAttemptSession(f.core, {
    attemptId,
    launchId: 'launch_01950000-0000-7000-8000-000000000015',
  });
  finalizeSchedulerExecutionAttemptInput(f.core, {
    attemptId,
    inputRef: spec.packageSnapshotId,
    bindingRef: spec.sandboxBindingRef,
  });
  await f.send({ kind: 'admit-sandbox-allocation', targetId, spec });
  return spec;
}

it('A-14 withdrawal refuses when the scheduler attempt was deleted', async () => {
  const f = await owner();
  const spec = await admittedAllocation(f);
  expect(
    f.core.sqlite
      .prepare("UPDATE scheduler_execution_attempts SET phase='closed' WHERE attempt_id=?")
      .run(spec.attemptId).changes
  ).toBe(1);
  expect(
    f.core.sqlite
      .prepare('SELECT state FROM control_execution_steps WHERE execution_id=?')
      .get(`sandbox-allocation:${spec.createRequestId}`)
  ).toEqual({ state: 'intent' });
  await expectRefusal(f, {
    kind: 'advance-want',
    targetId,
    objectId: spec.incarnationId,
    want: 'absent',
    advanceRequestId: 'lost-attempt',
  });
  expect(f.object(spec.incarnationId)?.want).toBe('run');
});

it('A-15 the first allocation admission plans its journal write inside the decision', async () => {
  const f = await owner();
  const beforeSteps = f.core.sqlite
    .prepare('SELECT COUNT(*) AS n FROM control_execution_steps')
    .get() as {
    n: number;
  };
  const spec = await admittedAllocation(f);
  const admitted = f.object(spec.incarnationId);
  expect(admitted).toMatchObject({ want: 'run' });
  const steps = f.core.sqlite
    .prepare('SELECT COUNT(*) AS n FROM control_execution_steps')
    .get() as {
    n: number;
  };
  expect(steps.n).toBeGreaterThan(beforeSteps.n);
  expect(f.object(spec.incarnationId)?.want).toBe('run');
  const refused = await f.request({
    kind: 'admit-sandbox-allocation',
    targetId,
    spec: { ...spec, incarnationId: 'not-an-id', sandboxId: 'not-an-id' },
  });
  expect(refused.ok).toBe(false);
  expect(
    (
      f.core.sqlite.prepare('SELECT COUNT(*) AS n FROM control_execution_steps').get() as {
        n: number;
      }
    ).n
  ).toBe(steps.n);
});

it('A-16 one contradictory sandbox failure does not roll back a healthy image', async () => {
  const f = await owner();
  const spec = sandboxSpec();
  await writeOpenCoreIdleDeleteIntent(f.core, {
    ...spec,
    targetId,
    physicalEpoch,
    deploymentId: f.deploymentId,
  });
  f.core.sqlite
    .prepare(
      `UPDATE scheduler_execution_attempts
       SET binding_ref=?, input_ref=?, deadline=NULL
       WHERE attempt_id=?`
    )
    .run(spec.sandboxBindingRef, spec.packageSnapshotId, spec.attemptId);
  await f.send({
    kind: 'upsert',
    targetId,
    object: { id: spec.incarnationId, kind: 'sandbox', want: 'run', spec },
  });
  await f.send(acquireInput);
  const sent = await f.sync(0);
  let result: Awaited<ReturnType<Fixture['request']>>;
  try {
    result = await f.request(
      f.inventory(
        sent.revision,
        {
          id: spec.incarnationId,
          kind: 'sandbox',
          phase: 'failed',
          attempt: 1,
          cause: 'effect_failed',
          residue: 'present',
          detail: { failureCode: 'effect_failed', outcomeDigest: imageDigest, storageEvidence: {} },
        },
        success({ digest: imageDigest })
      )
    );
  } catch (error) {
    result = {
      ok: false,
      value: null,
      calls: { native: 0, unsettled: 0 },
      changes: 0,
      error: String(error),
    };
  }
  expect(result.ok).toBe(true);
  expect(f.object(objectId)?.want).not.toBe('run');
  expect(f.object(spec.incarnationId)?.want).toBe('absent');
});

it('A-17 a failed inspection settles its receipt-required step', async () => {
  const f = await owner();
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
      connectionGeneration: f.current.connectionGeneration,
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
  const sent = await f.sync(0);
  await f.sync(sent.revision, {
    id: requestId,
    kind: 'storage',
    phase: 'failed',
    attempt: 1,
    cause: 'inspect_failed',
    residue: 'none',
  });
  expect(readExecutionJournalInvocation(f.core, ref).state).not.toBe('intent');
});

it('A-18 a new generation accepts seq 1 after the previous generation used seq 8', async () => {
  const f = await owner();
  await f.send(acquireInput);
  await f.sync(0);
  const generation = f.current.connectionGeneration;
  const session = {
    physicalEpoch: f.current.physicalEpoch,
    connectionGeneration: generation,
    receiptStoreId: f.current.receiptStoreId,
  };
  const observer = {
    identityId: targetId,
    deploymentId: f.deploymentId,
    receiptStoreId: f.current.receiptStoreId,
  };
  await f.send({
    kind: 'apply-sync',
    targetId,
    observer,
    inventory: {
      schemaVersion: 1,
      session,
      seq: 8,
      appliedRevision: 0,
      health: { status: 'healthy', ownerReviewLagMs: 10 },
      objects: [queued(objectId)],
    },
  });
  f.current.connectionGeneration = generation + 1;
  const succeeded = await f.send({
    kind: 'apply-sync',
    targetId,
    observer,
    inventory: {
      schemaVersion: 1,
      session: { ...session, connectionGeneration: generation + 1 },
      seq: 1,
      appliedRevision: 0,
      health: { status: 'healthy', ownerReviewLagMs: 10 },
      objects: [success({ digest: imageDigest })],
    },
  });
  expect(succeeded.objects).toContainEqual(expect.objectContaining({ id: objectId }));
  expect(f.object(objectId)?.lastStatus?.phase).toBe('succeeded');
});

it('A-19 an image exact_stop is a per-object non-proof and the sibling proceeds', async () => {
  const f = await owner();
  await f.send(acquireInput);
  await f.send({ ...acquireInput, object: { ...acquireInput.object, id: otherId } });
  const sent = await f.sync(0);
  const result = await f.request(
    f.inventory(
      sent.revision,
      {
        id: objectId,
        kind: 'image',
        phase: 'absent',
        proof: {
          kind: 'exact_stop',
          sandboxId: 'sbxi_01950000-0000-7000-8000-000000000041',
          incarnationId: 'sbxi_01950000-0000-7000-8000-000000000041',
          originPhysicalEpoch: physicalEpoch,
          observingPhysicalEpoch: physicalEpoch,
          writerObservation: {},
        },
      },
      { ...success({ digest: imageDigest }), id: otherId }
    )
  );
  expect(result.ok).toBe(true);
  expect(f.object(objectId)?.want).toBe('run');
  expect(f.object(otherId)?.want).not.toBe('run');
});

it('A-19 an unexposed sandbox exact_stop with a foreign id refuses the exchange', async () => {
  const f = await owner();
  const spec = sandboxSpec();
  await f.send({
    kind: 'upsert',
    targetId,
    object: { id: spec.incarnationId, kind: 'sandbox', want: 'run', spec },
  });
  await expectRefusal(
    f,
    f.inventory(0, stop(spec.incarnationId, 'sbxi_01950000-0000-7000-8000-000000000099'))
  );
  expect(f.object(spec.incarnationId)?.contactLevel).toBe(0);
});

it('A-20 a bad image digest locks failed and starts the failure handoff', async () => {
  const f = await owner();
  await f.send(buildInput);
  const sent = await f.sync(0);
  const result = await f.sync(sent.revision, success({ digest: 'bad' }));
  expect(f.object(objectId)).toMatchObject({ want: 'absent' });
  expect(f.object(objectId)?.lastStatus?.phase).toBe('failed');
  expect(result.pendingNativeHandoffs ?? outbox(f)).toBeTruthy();
  expect(outbox(f)?.state).toBe('pending');
});

it('A-21 an available result for a different storageRef is not success', async () => {
  const f = await owner();
  await f.send({
    kind: 'upsert',
    targetId,
    object: {
      id: storageId,
      kind: 'storage',
      want: 'run',
      spec: { operation: 'inspect', storageRef: 'wst_x', attachmentGeneration: 1 },
    },
  });
  const sent = await f.sync(0);
  await f.sync(sent.revision, {
    id: storageId,
    kind: 'storage',
    phase: 'succeeded',
    attempt: 1,
    result: {
      state: 'available',
      storageRef: 'wst_y',
      attachment: null,
      targets: [],
      used: 1,
      capacity: 2,
    },
  });
  expect(f.object(storageId)?.want).toBe('run');
  expect(f.object(storageId)?.lastStatus?.phase).not.toBe('succeeded');
});
