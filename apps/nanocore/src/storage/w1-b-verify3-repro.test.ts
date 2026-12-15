// openkit-test-platform: posix
// Contract outcomes from W1-B-VERIFY3. Each case asserts the required result, not the current commit.
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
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
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { commandInputHash } from './control-store-input.js';
import { physicalEpoch, receiptStoreId, targetId } from './core-write-witness-host.fixture.js';
import {
  acquireInput,
  admitImageIntent,
  buildInput,
  failed,
  owner,
  sandboxSpec,
} from './w1-b-owner.fixture.js';

type Fixture = Awaited<ReturnType<typeof owner>>;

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
  };
}
async function expectRefusal(
  f: Fixture,
  input: object,
  options?: { native?: boolean; stalePin?: boolean }
) {
  const before = tables(f);
  const result = await f.request(input, options);
  expect(result.ok).toBe(false);
  expect(tables(f)).toEqual(before);
  return result;
}
function rawDesired(f: Fixture, id = objectId) {
  return f.core.sqlite
    .prepare('SELECT want, last_status_json FROM host_desired_objects WHERE object_id=?')
    .get(id) as { want: string; last_status_json: string | null } | undefined;
}
function lastSent(f: Fixture) {
  return (
    f.core.sqlite
      .prepare('SELECT last_sent_revision AS n FROM host_desired_revisions WHERE target_id=?')
      .get(targetId) as { n: number }
  ).n;
}
function outbox(f: Fixture, id = objectId) {
  return f.core.sqlite
    .prepare(
      'SELECT state, result_digest, projection_json FROM host_native_handoff_outbox WHERE object_id=?'
    )
    .get(id) as { state: string; result_digest: string; projection_json: string } | undefined;
}
function stepState(f: Fixture, executionId: string) {
  return f.core.sqlite
    .prepare('SELECT state FROM control_execution_steps WHERE execution_id=?')
    .get(executionId) as { state: string } | undefined;
}

async function prepareAttempt(f: Fixture, queueEntryId: string) {
  const store = createTestStore({ dataRoot: f.core.dataRoot });
  const ownerUserId = ensureLocalUser(f.core);
  const { id: workspaceId } = await store.createWorkspace('Allocation witness');
  recordWorkspaceOwnerMembership({ coreDb: f.core, workspaceId, ownerUserId });
  const { id: threadId } = await store.createThread(workspaceId, 'Withdrawal');
  const entry = createSchedulerAdmissionEntry(f.core, {
    workspaceId,
    threadId,
    turnId: allocateEntityId('tu'),
    queueEntryId,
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
  return spec;
}

const imageStop = {
  id: objectId,
  kind: 'image' as const,
  phase: 'absent' as const,
  proof: {
    kind: 'exact_stop' as const,
    incarnationId: 'sbxi_01950000-0000-7000-8000-000000000041',
    sandboxId: 'sbxi_01950000-0000-7000-8000-000000000041',
    originPhysicalEpoch: physicalEpoch,
    observingPhysicalEpoch: physicalEpoch,
    writerObservation: {},
  },
};

it('A-5 a stored image exact_stop cannot release a failed image handoff', async () => {
  const f = await owner();
  await f.send(buildInput);
  const sent = await f.sync(0);
  await f.sync(sent.revision, failed);
  expect(outbox(f)?.state).toBe('pending');
  f.core.sqlite
    .prepare(
      'UPDATE host_desired_objects SET last_status_json=?, ever_contacted=2 WHERE object_id=?'
    )
    .run(JSON.stringify(imageStop), objectId);
  await expectRefusal(
    f,
    { kind: 'pump', targetId, objectId, handoffKind: 'image-prepared' },
    { native: true }
  );
  expect(rawDesired(f)?.want).toBe('absent');
});

it('A-6 a contacted row with JSON null runSentRevision refuses the next empty sync', async () => {
  const f = await owner();
  await f.send(acquireInput);
  const sent = await f.sync(0);
  expect(
    f.core.sqlite
      .prepare(
        `UPDATE host_desired_objects
         SET settlement_meta_json=json_set(settlement_meta_json, '$.runSentRevision', json('null'))
         WHERE object_id=?`
      )
      .run(objectId).changes
  ).toBe(1);
  await expectRefusal(f, f.inventory(sent.revision));
});

it('A-7 a pending acquire projection digest of BAD refuses the next sync', async () => {
  const f = await owner();
  await admitImageIntent(f);
  const sent = await f.sync(0);
  await f.sync(sent.revision, failed);
  expect(outbox(f)?.state).toBe('pending');
  expect(
    f.core.sqlite
      .prepare(
        `UPDATE host_native_handoff_outbox
         SET projection_json=json_set(projection_json, '$.acquisitionDecisionDigest', 'BAD')
         WHERE object_id=?`
      )
      .run(objectId).changes
  ).toBe(1);
  await expectRefusal(f, f.inventory(lastSent(f), failed));
});

it('A-7 a completed success refuses a stored conflicting failed status', async () => {
  const f = await owner();
  await f.send(buildInput);
  const sent = await f.sync(0);
  await f.sync(sent.revision, success({ digest: imageDigest }));
  expect((await f.pump(true)).ok).toBe(true);
  expect(outbox(f)?.state).toBe('completed');
  f.core.sqlite
    .prepare('UPDATE host_desired_objects SET last_status_json=? WHERE object_id=?')
    .run(JSON.stringify(failed), objectId);
  await expectRefusal(f, f.inventory(lastSent(f)));
});

it('A-7 a cleared failure status refuses a later success', async () => {
  const f = await owner();
  await f.send(acquireInput);
  const sent = await f.sync(0);
  await f.sync(sent.revision, failed);
  expect(f.object(objectId)?.lastStatus?.phase).toBe('failed');
  expect(f.object(objectId)?.contactLevel).toBe(2);
  f.core.sqlite
    .prepare('UPDATE host_desired_objects SET last_status_json=NULL WHERE object_id=?')
    .run(objectId);
  await expectRefusal(f, f.inventory(lastSent(f), success({ digest: imageDigest })));
  expect(rawDesired(f)?.last_status_json).toBeNull();
});

it('A-10 a Sandbox replay cannot clear deleteObligationRegistered', async () => {
  const f = await owner();
  const spec = sandboxSpec();
  const admitted = {
    kind: 'upsert',
    targetId,
    object: { id: spec.incarnationId, kind: 'sandbox', want: 'run', spec },
    settlementMeta: { deleteObligationRegistered: true },
  };
  await f.send(admitted);
  await expectRefusal(f, { ...admitted, settlementMeta: { deleteObligationRegistered: false } });
  expect(f.object(spec.incarnationId)?.settlementMeta?.deleteObligationRegistered).toBe(true);
});

it('A-10 advance-want Absent after a local Forget is refused', async () => {
  const f = await owner();
  await f.send(acquireInput);
  await f.advance();
  expect(f.object(objectId)?.want).toBe('forget');
  await expectRefusal(f, {
    kind: 'advance-want',
    targetId,
    objectId,
    want: 'absent',
    advanceRequestId: 'advance-after-forget',
  });
  expect(f.object(objectId)?.want).toBe('forget');
});

it('A-10 upsert Absent after a local Forget is refused with zero writes', async () => {
  const f = await owner();
  await f.send(acquireInput);
  await f.advance();
  expect(f.object(objectId)?.want).toBe('forget');
  await expectRefusal(f, {
    kind: 'upsert',
    targetId,
    object: {
      id: objectId,
      kind: 'image',
      want: 'absent',
      spec: { operation: 'acquire', imageReference: imageDigest },
    },
  });
  expect(f.object(objectId)?.want).toBe('forget');
});

it('A-14 withdraw-core-sandbox-allocation refuses an orphan allocation step', async () => {
  const f = await owner();
  const spec = await prepareAttempt(f, 'queue-orphan');
  await f.send({ kind: 'admit-sandbox-allocation', targetId, spec });
  const executionId = `sandbox-allocation:${spec.createRequestId}`;
  expect(stepState(f, executionId)).toEqual({ state: 'intent' });
  f.core.sqlite.pragma('foreign_keys = OFF');
  expect(
    f.core.sqlite
      .prepare('DELETE FROM host_desired_objects WHERE object_id=?')
      .run(spec.incarnationId).changes
  ).toBe(1);
  expect(
    f.core.sqlite.prepare('DELETE FROM control_executions WHERE id=?').run(executionId).changes
  ).toBe(1);
  f.core.sqlite.pragma('foreign_keys = ON');
  expect(stepState(f, executionId)).toEqual({ state: 'intent' });
  await expectRefusal(f, {
    kind: 'withdraw-core-sandbox-allocation',
    targetId,
    createRequestId: spec.createRequestId,
  });
  expect(stepState(f, executionId)).toEqual({ state: 'intent' });
});

it('A-new an unresolved originalExecutionRef is refused on admission', async () => {
  const f = await owner();
  const spec = sandboxSpec();
  const result = await f.request({
    kind: 'upsert',
    targetId,
    object: { id: spec.incarnationId, kind: 'sandbox', want: 'run', spec },
    settlementMeta: {
      originalExecutionRef: {
        executionId: `sandbox-allocation:${spec.createRequestId}`,
        stepId: `admit:${spec.incarnationId}`,
      },
    },
  });
  expect(result.ok).toBe(false);
  expect(f.object(spec.incarnationId)).toBeNull();
});

it('A-new a conflicting allocation inputRefs[2] refuses the first sync', async () => {
  const f = await owner();
  const spec = await prepareAttempt(f, 'queue-binding');
  await f.send({ kind: 'admit-sandbox-allocation', targetId, spec });
  const executionId = `sandbox-allocation:${spec.createRequestId}`;
  f.core.sqlite.exec('DROP TRIGGER IF EXISTS control_execution_steps_settle_once');
  const row = f.core.sqlite
    .prepare('SELECT control_json FROM control_execution_steps WHERE execution_id=?')
    .get(executionId) as { control_json: string };
  const control = JSON.parse(row.control_json) as { inputRefs: string[] };
  control.inputRefs[2] = 'other-binding';
  expect(
    f.core.sqlite
      .prepare('UPDATE control_execution_steps SET control_json=? WHERE execution_id=?')
      .run(JSON.stringify(control), executionId).changes
  ).toBe(1);
  expect(
    JSON.parse(
      (
        f.core.sqlite
          .prepare('SELECT control_json FROM control_execution_steps WHERE execution_id=?')
          .get(executionId) as { control_json: string }
      ).control_json
    ).inputRefs[2]
  ).toBe('other-binding');
  await expectRefusal(f, f.inventory(0));
});

it('B-R5 an undecodable scheduler attempt is not treated as missing', async () => {
  const f = await owner();
  const spec = await prepareAttempt(f, 'queue-version');
  expect(
    f.core.sqlite
      .prepare('UPDATE scheduler_execution_attempts SET schema_version=2 WHERE attempt_id=?')
      .run(spec.attemptId).changes
  ).toBe(1);
  const result = await f.request({
    kind: 'upsert',
    targetId,
    object: { id: spec.incarnationId, kind: 'sandbox', want: 'run', spec },
  });
  expect(result.ok).toBe(false);
  expect(f.object(spec.incarnationId)).toBeNull();
});

it('B-R5 a mismatched retirement storage keeps the original receipt duty', async () => {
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
  let conflictRefused = false;
  try {
    await f.exchange.upsertDesiredObject(
      targetId,
      {
        id: requestId,
        kind: 'storage',
        want: 'run',
        spec: { operation: 'inspect', storageRef: 'wst_y', attachmentGeneration: 1 },
      },
      { retirementInspection: true },
      undefined,
      physicalEpoch
    );
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : '';
    if (!code.startsWith('nanohost_object_')) throw error;
    conflictRefused = true;
  }
  if (!conflictRefused) {
    const sent = await f.sync(0);
    await f.sync(sent.revision, {
      id: requestId,
      kind: 'storage',
      phase: 'succeeded',
      attempt: 1,
      result: {
        state: 'available',
        storageRef: 'wst_y',
        attachment: null,
        layoutDigest: null,
        scopeDigest: null,
        targets: [],
        capacity: { availableBytes: 1, totalBytes: 2 },
      },
    });
  }
  expect(conflictRefused).toBe(true);
  expect(readExecutionJournalInvocation(f.core, ref).state).toBe('intent');
  expect(f.object(requestId)?.want).not.toBe('forget');
  expect(f.object(requestId)?.spec).toMatchObject({ storageRef });
});
