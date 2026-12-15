// openkit-test-platform: posix

import { allocateEntityId } from '@openkit/protocol';
import { expect, it } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from '../runtime/execution-attempt-records.js';
import { readWorkerImageSettlement } from '../runtime/worker-image-settlements.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { readAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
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
import { targetId } from './core-write-witness-host.fixture.js';
import { observe } from './core-write-witness-journal.fixture.js';
import { acquireInput, buildInput, sandboxSpec } from './w1-b-inputs.fixture.js';
import { type Journal, openJournal, snapshot } from './w1-b-recut.fixture.js';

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
  const { attemptId } = createSchedulerExecutionAttempt(core, { entry, preparationInput: {} });
  const spec = { ...sandboxSpec(), attemptId, leaseId: attemptId };
  bindSchedulerExecutionAttemptSession(core, {
    attemptId,
    launchId: 'launch_01950000-0000-7000-8000-000000000015',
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

it('[V-5] named admission refuses when the scheduler attempt row is absent', async () => {
  const f = await openJournal();
  const present = await allocation(f);
  await f.send({ kind: 'admit-sandbox-allocation', targetId, spec: present });
  expect(f.object(present.incarnationId)).toMatchObject({
    want: 'run',
    settlementMeta: { originalExecutionRef: expect.any(Object) },
  });
  const missing = await allocation(f);
  expect(
    f.db
      .prepare('DELETE FROM scheduler_execution_attempts WHERE attempt_id=?')
      .run(missing.attemptId).changes
  ).toBe(1);
  await f.refuse({ kind: 'admit-sandbox-allocation', targetId, spec: missing });
  expect(f.object(missing.incarnationId)).toBeNull();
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
it.each(['generation', 'build', 'no reference', 'same authority'])(
  '[B-R5] real acquisition intent: %s',
  async (change) => {
    const f = await openJournal();
    const meta = await admit(f);
    expect(
      f.db.prepare('DELETE FROM host_desired_objects WHERE object_id=?').run(objectId).changes
    ).toBe(1);
    const input = { ...acquireInput, settlementMeta: meta };
    if (change === 'same authority') {
      await f.send(input);
      expect(f.object(objectId)?.want).toBe('run');
    } else {
      if (change === 'generation') await f.reconnect();
      await f.refuse(
        change === 'build'
          ? buildInput
          : change === 'no reference'
            ? { ...acquireInput, settlementMeta: prepared }
            : input
      );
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
  expect(f.object(objectId)?.want).toBe('run');
});

function pump(f: Journal) {
  return getControlStoreWorkerClient().pumpNativeHandoffOutbox({
    databaseKey: f.databaseKey,
    targetId,
    objectId,
    handoffKind: 'image-prepared',
  });
}
function receipt(f: Journal) {
  return readAdmittedTestNanoHost(f.core, (sqlite) =>
    readWorkerImageSettlement({ sqlite }, objectId)
  );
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
  expect(f.object(objectId)?.settlementMeta).toMatchObject({
    decidedStepOutcome: { state: 'succeeded', imageDigest },
    pendingNativeHandoff: { resultDigest: imageDigest },
  });
  expect(receipt(f)).toBeNull();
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
    expect(receipt(f)?.outcome).toEqual({ kind: 'success', imageDigest });
    if (field === 'stop proof') {
      await f.withdraw(objectId);
      expect(f.object(objectId)).toMatchObject({ want: 'absent', contactLevel: 2 });
    }
    const edit =
      field === 'imageDigest'
        ? "json_remove(settlement_meta_json,'$.decidedStepOutcome.imageDigest')"
        : "json_set(settlement_meta_json,'$.retainedExactStopProof',json('{}'))";
    expect(
      f.db
        .prepare(`UPDATE host_desired_objects SET settlement_meta_json=${edit} WHERE object_id=?`)
        .run(objectId).changes
    ).toBe(1);
    const before = snapshot(f.db);
    const result = await observe(pump(f));
    expect.soft(result.ok && result.value !== null).toBe(false);
    expect(f.object(objectId)?.want).not.toBe('forget');
    expect(snapshot(f.db)).toStrictEqual(before);
  }
);

it.each(['Native', 'Core'])(
  '[B-R6] %s refuses paired binding loss in projection_json alone',
  async (boundary) => {
    const f = await openJournal();
    const { projection, deliver } = await pending(f, 'acquire');
    const { originalExecutionRef, acquisitionDecisionDigest, ...rest } = projection;
    expect(originalExecutionRef.stepId).toBeTruthy();
    expect(acquisitionDecisionDigest).toBeTruthy();
    expect(f.object(objectId)?.settlementMeta).toMatchObject({
      originalExecutionRef,
      pendingNativeHandoff: { acquisitionDecisionDigest },
    });
    if (boundary === 'Core') await deliver();
    const nativeBefore = receipt(f);
    if (boundary === 'Core')
      expect(nativeBefore?.outcome).toEqual({ kind: 'success', imageDigest });
    expect(
      f.db
        .prepare('UPDATE host_native_handoff_outbox SET projection_json=? WHERE object_id=?')
        .run(JSON.stringify(rest), objectId).changes
    ).toBe(1);
    const before = snapshot(f.db);
    if (boundary === 'Native') expect.soft((await observe(deliver())).ok).toBe(false);
    else {
      const result = await observe(pump(f));
      expect.soft(result.ok && result.value !== null).toBe(false);
    }
    expect(receipt(f)).toStrictEqual(nativeBefore);
    expect(f.object(objectId)?.want).not.toBe('forget');
    expect(snapshot(f.db)).toStrictEqual(before);
  }
);

it('[V-5] no receiverDecision: key-only completion needs a Native decision', async () => {
  const f = await openJournal();
  const { deliver } = await pending(f, 'build');
  expect(receipt(f)).toBeNull();
  const before = snapshot(f.db);
  const result = await observe(pump(f));
  expect(result.ok && result.value !== null).toBe(false);
  expect(snapshot(f.db)).toStrictEqual(before);
  await deliver();
  await pump(f);
  expect(f.object(objectId)?.want).toBe('forget');
});
