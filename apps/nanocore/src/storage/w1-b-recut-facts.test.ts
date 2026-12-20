// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from '../runtime/execution-attempt-records.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  identity,
  imageDigest,
  objectId,
  success,
} from '../test-support/core-write-witness-image.fixture.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { commandInputHash } from './control-store-input.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { formatCoreWriteReceiptKey } from './core-write-original-key.js';
import { targetId } from './core-write-witness-host.fixture.js';
import { observe } from './core-write-witness-journal.fixture.js';
import {
  type DesiredObjectDecideEvent,
  decideDesiredObjectTransition,
} from './desired-object-decide.js';
import { ControlNanoHostDesiredObjectsInputSchema } from './nanohost-desired-objects-codecs.js';
import { acquireInput, buildInput, sandboxSpec } from './w1-b-inputs.fixture.js';
import { type Journal, openJournal, snapshot } from './w1-b-recut.fixture.js';

function rawText(f: Journal, sql: string) {
  return f.db.prepare(sql).pluck().get(objectId);
}
function rawWant(f: Journal) {
  return rawText(f, 'SELECT want FROM host_desired_objects WHERE object_id=?');
}
function expectJournalRefusal(result: { ok: boolean; error?: unknown }, message?: string) {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatchObject({
    code: 'precondition',
    commit: 'not-committed',
    domain: {
      code: 'core_journal_refused',
      reasonCode: 'nanohost_object_protocol_fault',
      ...(message === undefined ? {} : { message: expect.stringContaining(message) }),
    },
  });
}

async function allocation(f: Journal) {
  const { core } = f;
  const store = createTestStore({ dataRoot: core.dataRoot });
  const ownerUserId = ensureLocalUser(core);
  const { id: workspaceId } = await store.createWorkspace('Allocation witness');
  recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId });
  const { id: threadId } = await store.createThread(workspaceId, 'Withdrawal');
  const entry = createSchedulerAdmissionEntry(core, {
    workspaceId,
    threadId,
    turnId: allocateEntityId('tu'),
    queueEntryId: `queue-${randomUUID()}`,
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: ownerUserId },
    inputRef: {
      owner: { kind: 'workspace', workspaceId },
      inputId: 'in_witness',
      digest: '1'.repeat(64),
    },
    requestedAgentId: 'agent_worker',
  });
  const { attemptId } = createSchedulerExecutionAttempt(core, { entry, preparationInput: {} });
  const spec = { ...sandboxSpec(), attemptId, leaseId: attemptId };
  bindSchedulerExecutionAttemptSession(core, {
    attemptId,
    launchId: allocateEntityId('launch'),
  });
  finalizeSchedulerExecutionAttemptInput(core, {
    attemptId,
    inputRef: spec.packageSnapshotId,
    bindingRef: spec.sandboxBindingRef,
  });
  return spec;
}

it.each([false, true])(
  '[B-R5] withdrawal checks the open allocation root (missing step: %s)',
  async (lost) => {
    const f = await openJournal();
    const { core } = f;
    const spec = await allocation(f);
    await f.send({ kind: 'admit-sandbox-allocation', targetId, spec });
    const objectId = spec.incarnationId;
    const executionId = `sandbox-allocation:${spec.createRequestId}`;
    expect(f.object(objectId)).toMatchObject({
      want: 'run',
      contactLevel: 0,
      settlementMeta: { originalExecutionRef: { executionId } },
    });
    const step = () =>
      core.sqlite
        .prepare('SELECT state FROM control_execution_steps WHERE execution_id=?')
        .get(executionId);
    expect(step()).toEqual({ state: 'intent' });
    if (lost)
      expect(
        core.sqlite
          .prepare('DELETE FROM control_execution_steps WHERE execution_id=?')
          .run(executionId).changes
      ).toBe(1);
    expect(
      core.sqlite.prepare('SELECT phase FROM control_executions WHERE id=?').get(executionId)
    ).toEqual({ phase: 'open' });
    if (lost) {
      await f.refuse({
        kind: 'advance-want',
        targetId,
        objectId,
        want: 'absent',
        advanceRequestId: 'withdraw-test',
      });
      expect(f.object(objectId)?.want).toBe('run');
    } else {
      await f.withdraw(objectId);
      expect(step()).toEqual({ state: 'cancelled' });
      expect(f.object(objectId)?.want).toBe('forget');
    }
  }
);

it('[V-5] admitAllocation is a decision field, not a caller wire field', async () => {
  const spec = sandboxSpec();
  const supplied = ControlNanoHostDesiredObjectsInputSchema.safeParse({
    kind: 'admit-sandbox-allocation',
    targetId,
    spec,
    admitAllocation: false,
  });
  expect(supplied.success).toBe(false);
  const epoch = 'hepoch_01950000-0000-7000-8000-000000000010';
  const executionId = `sandbox-allocation:${spec.createRequestId}`;
  const stepId = `admit:${spec.incarnationId}`;
  const state = {
    targetId,
    targetRevision: { exists: true, revision: 0, lastSync: null },
    activeObjects: [],
    historicalObjectIds: [],
    pendingOutbox: [],
    subject: null,
    authoritativeReady: {
      targetId,
      deploymentId: 'deployment-1',
      identityId: targetId,
      physicalEpoch: epoch,
      connectionGeneration: 1,
      receiptStoreId: 'store-1',
      connectionId: 'connection-1',
    },
  };
  const event = {
    kind: 'admit' as const,
    replyKind: 'admit-sandbox-allocation' as const,
    object: {
      id: spec.incarnationId,
      kind: 'sandbox' as const,
      want: 'run' as const,
      spec,
    },
    specDigest: 'sandbox-digest',
    resolvedOriginEpochId: epoch,
    pinnedReady: state.authoritativeReady,
    callerMeta: {
      runSentRevision: null,
      absentSentRevision: null,
      forgetSentRevision: null,
      refusedEvidence: [],
      metaKind: 'sandbox' as const,
      originalExecutionRef: { executionId, stepId },
      attemptId: spec.attemptId,
      createRequestId: spec.createRequestId,
      stopMode: null,
      idleDeleteReceiptRequired: false,
      bridgeCloseObligationRegistered: false,
      deleteObligationRegistered: false,
      retainedExactStopProof: null,
    },
    initialObligations: [],
    admitAllocation: true,
    sandboxAllocation: { executionId, stepId },
    blobInsert: null,
    observedAt: '2026-01-01T00:00:00.000Z',
  };
  const opened = decideDesiredObjectTransition(state, event);
  expect(opened.disposition).toBe('mutated');
  expect(opened.objectOps[0]?.record).toMatchObject({
    kind: 'sandbox',
    allocationState: 'open',
    meta: { originalExecutionRef: { executionId, stepId } },
  });
  const { admitAllocation: _absent, ...missingAllocation } = event;
  const absent = decideDesiredObjectTransition(
    state,
    missingAllocation as DesiredObjectDecideEvent
  );
  expect(absent.disposition).toBe('refused');
  expect(absent.refusalError).toMatchObject({
    code: 'invalid_event_input',
    wireCode: 'nanohost_object_protocol_fault',
  });
  expect(absent.objectOps).toEqual([]);
});

it('[V-5] an initial sandbox admit without a scheduler attempt refuses', async () => {
  const f = await openJournal();
  const spec = sandboxSpec();
  const result = await observe(f.raw({ kind: 'admit-sandbox-allocation', targetId, spec }));
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toMatchObject({ code: 'nanohost_object_protocol_fault' });
    expect(String(result.error)).toContain('resolved no allocation step');
  }
  expect(
    f.db
      .prepare('SELECT object_id FROM host_desired_objects WHERE object_id=?')
      .get(spec.incarnationId)
  ).toBeUndefined();
});

it.each(['named', 'upsert', 'missing step'])(
  '[B-R5] retained allocation intent: %s',
  async (path) => {
    const f = await openJournal();
    const spec = await allocation(f);
    await f.send({ kind: 'admit-sandbox-allocation', targetId, spec });
    const id = spec.incarnationId;
    expect(f.object(id)).toMatchObject({
      want: 'run',
      settlementMeta: { originalExecutionRef: expect.any(Object) },
    });
    expect(f.db.prepare('DELETE FROM host_desired_objects WHERE object_id=?').run(id).changes).toBe(
      1
    );
    // Leave an open execution without a replayable admission or desired object.
    f.db.prepare('DELETE FROM idempotency_requests WHERE instr(request_id, ?) > 0').run(id);
    if (path === 'missing step') {
      expect(
        f.db
          .prepare('DELETE FROM control_execution_steps WHERE execution_id=?')
          .run('sandbox-allocation:' + spec.createRequestId).changes
      ).toBe(1);
      expect(
        f.db
          .prepare('SELECT phase FROM control_executions WHERE id=?')
          .get('sandbox-allocation:' + spec.createRequestId)
      ).toEqual({ phase: 'open' });
      await f.refuse({ kind: 'admit-sandbox-allocation', targetId, spec });
      return;
    }
    expect(
      f.db
        .prepare('DELETE FROM scheduler_execution_attempts WHERE attempt_id=?')
        .run(spec.attemptId).changes
    ).toBe(1);
    expect(
      f.db
        .prepare('SELECT state FROM control_execution_steps WHERE execution_id=?')
        .get('sandbox-allocation:' + spec.createRequestId)
    ).toEqual({ state: 'intent' });
    await f.refuse(
      path === 'named'
        ? { kind: 'admit-sandbox-allocation', targetId, spec }
        : { kind: 'upsert', targetId, object: { id, kind: 'sandbox', want: 'run', spec } }
    );
    expect(f.object(id)).toBeNull();
  }
);

const prepared = {
  ...identity,
  operation: 'image.acquire' as const,
  inputDigest: commandInputHash({ kind: 'reference', pullPolicy: 'never', ref: imageDigest }),
};
async function admit(f: Journal) {
  const actor = { kind: 'user' as const, id: ensureLocalUser(f.core) };
  const { physicalEpoch, identityId, deploymentId, connectionGeneration } = f.readiness;
  await f.journal({
    kind: 'image-intent',
    actor,
    workId: allocateEntityId('tu'),
    objectId,
    imageReference: imageDigest,
    target: { targetId, physicalEpoch, identityId, deploymentId, connectionGeneration },
    settlementMeta: prepared,
  });
  const meta = f.object(objectId)!.settlementMeta!;
  expect(meta).toMatchObject({
    ...prepared,
    originalExecutionRef: { executionId: expect.any(String), stepId: expect.any(String) },
  });
  return meta;
}
it.each(['generation', 'different Epoch', 'build', 'no reference', 'same authority'])(
  '[B-R5] real acquisition intent: %s',
  async (change) => {
    const f = await openJournal();
    const meta = await admit(f);
    const original = snapshot(f.db);
    const { connectionGeneration, physicalEpoch, deploymentId } = f.readiness;
    const ref = meta.originalExecutionRef as { executionId: string; stepId: string };
    if (!ref) throw new Error('Expected the original image execution.');
    expect(original.control_executions).toMatchObject([{ id: ref.executionId, phase: 'open' }]);
    expect(original.control_execution_steps).toMatchObject([
      { execution_id: ref.executionId, step_id: ref.stepId, state: 'intent' },
    ]);
    const binding = [
      'nanohost-target/v1',
      deploymentId,
      targetId,
      connectionGeneration,
      physicalEpoch,
    ].join(':');
    expect(
      f.db
        .prepare(
          "SELECT json_extract(invocation_json,'$.carriage.bindingRef') FROM control_execution_steps WHERE execution_id=? AND step_id=?"
        )
        .pluck()
        .get(ref.executionId, ref.stepId)
    ).toBe(binding);
    expect(
      f.db.prepare('DELETE FROM host_desired_objects WHERE object_id=?').run(objectId).changes
    ).toBe(1);
    const input = { ...acquireInput, settlementMeta: meta };
    const receiptKey = formatCoreWriteReceiptKey({
      kind: 'host-desired-object',
      scope: targetId,
      key: objectId,
    });
    // The product stores this receipt. Drop it so the next command is not an idempotency replay.
    expect(
      f.db
        .prepare('SELECT request_key FROM idempotency_requests WHERE request_key=?')
        .get(receiptKey)
    ).toEqual({ request_key: receiptKey });
    expect(
      f.db.prepare('DELETE FROM idempotency_requests WHERE request_key=?').run(receiptKey).changes
    ).toBe(1);
    if (change === 'generation' || change === 'different Epoch') {
      const epoch =
        change === 'generation' ? physicalEpoch : 'hepoch_01950000-0000-7000-8000-000000000002';
      if (change === 'different Epoch') expect(epoch).not.toBe(physicalEpoch);
      await f.reconnect(epoch);
      const session = { physicalEpoch: epoch, connectionGeneration: connectionGeneration + 1 };
      expect(f.target()).toMatchObject({ ...session, ready: true });
      expect(f.report(1).inventory.session).toMatchObject(session);
    }
    if (change === 'same authority' || change === 'generation') {
      await f.send(input);
      const restored = snapshot(f.db);
      expect(restored.host_desired_objects).toMatchObject([
        { target_id: targetId, object_id: objectId, want: 'run' },
      ]);
      expect(f.object(objectId)).toMatchObject({
        want: 'run',
        spec: acquireInput.object.spec,
        settlementMeta: meta,
      });
      expect(restored.control_execution_steps).toStrictEqual(original.control_execution_steps);
      expect(restored.control_executions).toStrictEqual(original.control_executions);
    } else {
      const mutation =
        change === 'build'
          ? buildInput
          : change === 'no reference'
            ? { ...acquireInput, settlementMeta: prepared }
            : input;
      const before = snapshot(f.db);
      const result = await observe(f.raw(mutation));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        if (change === 'different Epoch') {
          expect(result.error).toMatchObject({
            code: 'nanohost_object_protocol_fault',
            message: expect.stringContaining(
              'authorityRefs disagree with current authoritative Ready'
            ),
          });
        }
        const text = JSON.stringify(result.error);
        expect(text).not.toContain('input-conflict');
        expect(text).not.toContain('different input digest');
        expect(result.error).toMatchObject({
          code: expect.stringMatching(/^(nanohost_object_|invalid-request|precondition)/),
        });
      }
      expect(snapshot(f.db)).toStrictEqual(before);
      expect(f.object(objectId)).toBeNull();
    }
  }
);

const succeeded = success({ digest: imageDigest });
it('[B-R5] prepared acquire missing stored inputDigest refuses success without Forget', async () => {
  const f = await openJournal();
  await f.send({ ...acquireInput, settlementMeta: prepared });
  expect(await f.sync(1)).toMatchObject({ revision: 1, objects: [{ want: 'run' }] });
  expect(f.object(objectId)?.settlementMeta).toMatchObject(prepared);
  expect(
    f.db
      .prepare(
        "UPDATE host_desired_objects SET settlement_meta_json=json_remove(settlement_meta_json,'$.inputDigest') WHERE object_id=?"
      )
      .run(objectId).changes
  ).toBe(1);
  await f.refuse(f.report(2, 1, succeeded));
  expect(rawWant(f)).toBe('run');
});

function pump(f: Journal) {
  return getControlStoreWorkerClient().pumpNativeHandoffOutbox({
    databaseKey: f.databaseKey,
    targetId,
    objectId,
    handoffKind: 'image-prepared',
  });
}
async function receipt(f: Journal) {
  const settled = await f.storage.owner.readSnapshot('nanohost.image-settlement', {
    requestId: objectId,
  });
  if (settled.state !== 'ready') {
    throw new Error(`NanoHost image settlement read is ${settled.state}`);
  }
  return settled.value;
}
async function pending(f: Journal, kind: 'build' | 'acquire') {
  if (kind === 'acquire') await admit(f);
  else await f.send(buildInput);
  expect(await f.sync(1)).toMatchObject({ revision: 1, objects: [{ want: 'run' }] });
  await f.sync(2, 1, succeeded);
  const row = f.db
    .prepare(
      "SELECT projection_json FROM host_native_handoff_outbox WHERE object_id=? AND state='pending'"
    )
    .pluck()
    .get(objectId);
  expect(row).toEqual(expect.any(String));
  const projection = JSON.parse(String(row));
  const status = JSON.parse(
    String(rawText(f, 'SELECT last_status_json FROM host_desired_objects WHERE object_id=?'))
  );
  expect(status).toMatchObject({ phase: 'succeeded', result: { digest: imageDigest } });
  expect(projection.resultDigest).toBe(imageDigest);
  expect(await receipt(f)).toBeNull();
  const { identityId, deploymentId, physicalEpoch, connectionGeneration } = f.readiness;
  const settlement = {
    ...(kind === 'acquire' ? prepared : { ...identity, operation: 'image.build' as const }),
    requestId: objectId,
    outcome: { kind: 'success' as const, imageDigest },
  };
  return {
    projection,
    deliver: () =>
      settlePreparedNanoHostImage(
        f.core,
        { state: 'ready', value: f.storage },
        {
          target: { identityId, deploymentId, physicalEpoch, connectionGeneration, targetId },
          settlement,
          coreSettled: true,
          ...(kind === 'acquire'
            ? { acquisitionDecisionDigest: projection.acquisitionDecisionDigest }
            : {}),
        }
      ),
  };
}

it.each(['imageDigest', 'stop proof'])(
  '[B-R5] refuse malformed stored %s at completion without Forget',
  async (field) => {
    const f = await openJournal();
    const { deliver } = await pending(f, 'build');
    await deliver();
    expect((await receipt(f))?.outcome).toEqual({ kind: 'success', imageDigest });
    if (field === 'stop proof') {
      await f.withdraw(objectId);
      expect(rawWant(f)).toBe('absent');
    }
    if (field === 'imageDigest') {
      const attempt = JSON.parse(
        String(rawText(f, 'SELECT last_status_json FROM host_desired_objects WHERE object_id=?'))
      ).attempt;
      expect(attempt).toBe(1);
      expect(
        f.db
          .prepare(
            "UPDATE host_desired_objects SET last_status_json=json_remove(last_status_json,'$.result.digest') WHERE object_id=?"
          )
          .run(objectId).changes
      ).toBe(1);
      const stored = JSON.parse(
        String(rawText(f, 'SELECT last_status_json FROM host_desired_objects WHERE object_id=?'))
      );
      expect(stored.result).not.toHaveProperty('digest');
      expect(stored.attempt).toBe(attempt);
    } else {
      expect(
        f.db
          .prepare(
            "UPDATE host_desired_objects SET settlement_meta_json=json_set(settlement_meta_json,'$.retainedExactStopProof',json('{}')) WHERE object_id=?"
          )
          .run(objectId).changes
      ).toBe(1);
      expect(
        rawText(
          f,
          "SELECT json_extract(settlement_meta_json,'$.retainedExactStopProof') FROM host_desired_objects WHERE object_id=?"
        )
      ).toBe('{}');
    }
    const before = snapshot(f.db);
    expectJournalRefusal(
      await observe(pump(f)),
      field === 'imageDigest' ? undefined : 'Unrecognized key: "retainedExactStopProof"'
    );
    expect(rawWant(f)).not.toBe('forget');
    expect(snapshot(f.db)).toStrictEqual(before);
  }
);

it.each(['Native', 'Core'])(
  '[B-R6] %s refuses removed binding keys in projection_json',
  async (boundary) => {
    const f = await openJournal();
    const { projection, deliver } = await pending(f, 'acquire');
    const { originalExecutionRef, acquisitionDecisionDigest, ...rest } = projection;
    expect(originalExecutionRef.stepId).toBeTruthy();
    expect(acquisitionDecisionDigest).toBeTruthy();
    const meta = JSON.parse(
      String(rawText(f, 'SELECT settlement_meta_json FROM host_desired_objects WHERE object_id=?'))
    );
    expect(meta.originalExecutionRef).toEqual(originalExecutionRef);
    expect(meta).not.toHaveProperty('pendingNativeHandoff');
    if (boundary === 'Core') await deliver();
    const nativeBefore = await receipt(f);
    if (boundary === 'Core')
      expect(nativeBefore?.outcome).toEqual({ kind: 'success', imageDigest });
    expect(
      f.db
        .prepare('UPDATE host_native_handoff_outbox SET projection_json=? WHERE object_id=?')
        .run(JSON.stringify(rest), objectId).changes
    ).toBe(1);
    const before = snapshot(f.db);
    if (boundary === 'Native') {
      const native = await observe(deliver());
      expect(native.ok).toBe(false);
      if (!native.ok) expect(native.error).toMatchObject({ code: 'recovery_required' });
    } else {
      expectJournalRefusal(await observe(pump(f)), 'projection_json is invalid');
    }
    expect(await receipt(f)).toStrictEqual(nativeBefore);
    expect(rawWant(f)).not.toBe('forget');
    expect(snapshot(f.db)).toStrictEqual(before);
  }
);

it('[B-R6] Core refuses a valid unbound projection that disagrees with desired image metadata', async () => {
  const f = await openJournal();
  const { projection, deliver } = await pending(f, 'acquire');
  expect(projection.originalExecutionRef.stepId).toBeTruthy();
  expect(projection.acquisitionDecisionDigest).toBeTruthy();
  await deliver();
  const nativeBefore = await receipt(f);
  expect(nativeBefore?.outcome).toEqual({ kind: 'success', imageDigest });
  expect(
    f.db.prepare('UPDATE host_native_handoff_outbox SET projection_json=? WHERE object_id=?').run(
      JSON.stringify({
        ...projection,
        originalExecutionRef: null,
        acquisitionDecisionDigest: null,
      }),
      objectId
    ).changes
  ).toBe(1);
  const before = snapshot(f.db);
  expectJournalRefusal(
    await observe(pump(f)),
    'disagrees with the desired prepared-image metadata'
  );
  expect(await receipt(f)).toStrictEqual(nativeBefore);
  expect(rawWant(f)).not.toBe('forget');
  expect(snapshot(f.db)).toStrictEqual(before);
});

it('[V-5] a missing Native receipt stays pending and does not complete', async () => {
  const f = await openJournal();
  const { deliver } = await pending(f, 'build');
  expect(await receipt(f)).toBeNull();
  const before = snapshot(f.db);
  const pendingResult = await observe(pump(f));
  // The pump command carries target, object, and handoff kind. It has no receiverDecision.
  // No receipt stays pending: a null result is that no-op, and it is not a refusal.
  expect(pendingResult.ok).toBe(true);
  if (!pendingResult.ok) return;
  expect(pendingResult.value).toBeNull();
  expect(snapshot(f.db)).toStrictEqual(before);
  expect(rawWant(f)).not.toBe('forget');
  const decisionState = {
    targetId,
    targetRevision: { exists: true, revision: 1 },
    activeObjects: [],
    historicalObjectIds: [],
    pendingOutbox: [],
    subject: null,
    authoritativeReady: null,
  };
  const handoff = {
    kind: 'complete-handoff' as const,
    objectId,
    handoffId: `${targetId}:${objectId}:image-prepared`,
    handoffKind: 'image-prepared' as const,
    originalKey: objectId,
    resultDigest: imageDigest,
    receiverDecision: 'pending' as const,
    refusalReason: null,
    stepTerminalVerified: true,
    idleDeleteClosed: false,
    observedAt: '2026-01-01T00:00:00.000Z',
  };
  expect(decideDesiredObjectTransition(decisionState, handoff).disposition).toBe('no-change');
  const { receiverDecision: _missing, ...withoutDecision } = handoff;
  const missing = decideDesiredObjectTransition(
    decisionState,
    withoutDecision as DesiredObjectDecideEvent
  );
  expect(missing.disposition).toBe('refused');
  expect(missing.refusalError).toMatchObject({
    code: 'invalid_event_input',
    wireCode: 'nanohost_object_protocol_fault',
  });
  expect(missing.objectOps).toEqual([]);
  expect(missing.outboxOps).toEqual([]);
  await deliver();
  await pump(f);
  expect(rawWant(f)).toBe('forget');
});
