// openkit-test-platform: posix

import { allocateEntityId } from '@openkit/protocol';
import { expect, it } from 'vitest';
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
import { targetId } from './core-write-witness-host.fixture.js';
import {
  acquireInput,
  admitImageIntent,
  buildInput,
  owner,
  sandboxSpec,
} from './w1-b-owner.fixture.js';

it.each([false, true])(
  '[R5 B-F7] withdrawal must not treat unavailable allocation step as no duty (lost: %s)',
  async (lost) => {
    const f = await owner();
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
    const result = await f.request({
      kind: 'advance-want',
      targetId,
      objectId,
      want: 'absent',
      advanceRequestId: 'withdraw-test',
    });
    if (lost) {
      expect(f.object(objectId)?.want).not.toBe('forget');
    } else {
      expect(result.ok, result.error).toBe(true);
      expect(step()).toEqual({ state: 'cancelled' });
      expect(f.object(objectId)?.want).toBe('forget');
    }
  }
);

it.each(['missing Run', 'unsent revision'] as const)(
  '[R5 B-F1/F3] replay must reject a partial or inconsistent snapshot: %s',
  async (corruptReply) => {
    const f = await owner();
    await f.send(acquireInput);
    const input = f.inventory(0);
    const sent = await f.send(input);
    expect(sent).toMatchObject({
      objects: [{ id: objectId, want: 'run' }],
      records: [{ objectId }],
    });
    const intact = await f.request(input);
    expect(intact.value).toMatchObject({ ...sent, exactCursorReplay: true });
    expect(intact.changes).toBe(0);
    const duplicate = await f.request(input, { corruptReply });
    expect(duplicate.changes).toBe(0);
    if (duplicate.ok) expect.soft(duplicate.value).toMatchObject(sent);
    expect(duplicate.ok).toBe(false);
  }
);

it('[R5 B-F7] a successful image cannot complete after its decided digest disappears', async () => {
  const f = await owner();
  await f.send(buildInput);
  const sent = await f.sync(0);
  await f.sync(sent.revision, success({ digest: imageDigest }));
  expect(f.object(objectId)?.settlementMeta).toMatchObject({
    decidedStepOutcome: { state: 'succeeded', imageDigest },
    pendingNativeHandoff: { resultDigest: imageDigest },
  });
  expect(
    f.core.sqlite
      .prepare(
        "UPDATE host_desired_objects SET settlement_meta_json=json_remove(settlement_meta_json,'$.decidedStepOutcome.imageDigest') WHERE object_id=?"
      )
      .run(objectId).changes
  ).toBe(1);
  const result = await f.pump(true);
  const after = f.object(objectId);
  expect
    .soft(after?.settlementMeta?.decidedStepOutcome)
    .not.toMatchObject({ state: 'succeeded', imageDigest: null });
  expect.soft(result.changes).toBe(0);
  expect(after?.want).not.toBe('forget');
});

it('[R5 B-F7] an empty retained stop proof cannot release a withdrawn image', async () => {
  const f = await owner();
  await f.send(buildInput);
  const sent = await f.sync(0);
  await f.sync(sent.revision, success({ digest: imageDigest }));
  await f.advance();
  const before = f.object(objectId);
  expect(before).toMatchObject({
    want: 'absent',
    contactLevel: 2,
    settlementMeta: { pendingNativeHandoff: { resultDigest: imageDigest } },
  });
  expect(before?.settlementMeta?.releaseProved).not.toBe(true);
  expect(
    f.core.sqlite
      .prepare(
        "UPDATE host_desired_objects SET settlement_meta_json=json_set(settlement_meta_json,'$.retainedExactStopProof',json('{}')) WHERE object_id=?"
      )
      .run(objectId).changes
  ).toBe(1);
  await f.pump(true);
  expect(f.object(objectId)?.want).toBe('absent');
});

it('[R5 B-F1] a no-write heartbeat advances the connection cursor, not durable lastSync', async () => {
  const f = await owner();
  const first = await f.request(f.inventory(0));
  expect(first.ok, first.error).toBe(true);
  expect(first.changes).toBeGreaterThan(0);
  const input = f.inventory(0);
  const second = await f.request(input);
  expect(second.ok, second.error).toBe(true);
  expect(second.changes).toBe(0);
  const duplicate = await f.request(input);
  expect.soft(duplicate.ok, duplicate.error).toBe(true);
  expect(duplicate.changes).toBe(0);
  if (duplicate.ok)
    expect(duplicate.value).toMatchObject({ ...second.value, exactCursorReplay: true });
  const next = await f.request(f.inventory(0));
  expect(next.ok, next.error).toBe(true);
  expect(next.changes).toBe(0);
});

it('[R5 B-F1] partial durable lastSync is not a fresh session after cursor loss', async () => {
  const f = await owner();
  await f.sync(0);
  expect(
    f.core.sqlite
      .prepare('UPDATE host_desired_revisions SET last_sync_seq=NULL WHERE last_sync_seq=1')
      .run().changes
  ).toBe(1);
  const next = await f.request(f.inventory(0), { resetCursor: true });
  expect.soft(next.ok).toBe(false);
  expect(next.changes).toBe(0);
});

it.each([2, 4])(
  '[R5 B-F3] withdrawal r2 was first sent at r4; never_started applied r%i',
  async (applied) => {
    const f = await owner();
    await f.send(acquireInput);
    const first = await f.sync(0);
    expect(first.revision).toBe(1);
    expect((await f.advance()).revision).toBe(2);
    const other = '4'.repeat(64);
    await f.send({ ...acquireInput, object: { ...acquireInput.object, id: other } });
    await f.advance(other);
    const sent = await f.sync(0);
    expect(sent.revision).toBe(4);
    expect(sent.objects).toContainEqual(expect.objectContaining({ id: objectId, want: 'absent' }));
    expect(f.object(objectId)).toMatchObject({
      desiredRevision: 2,
      contactLevel: 1,
      settlementMeta: { lastSentRevision: 4 },
    });
    const report = {
      id: objectId,
      kind: 'image',
      phase: 'absent',
      proof: { kind: 'never_started' },
    };
    const result = await f.request(f.inventory(applied, report));
    if (applied === 4) expect(result.ok, result.error).toBe(true);
    expect(f.object(objectId)?.want).toBe(applied === 4 ? 'forget' : 'absent');
  }
);

it.each([false, true])(
  '[R5 B-F7] prepared acquire cannot silently become ordinary after identity loss (%s)',
  async (lost) => {
    const f = await owner();
    await f.send({ ...acquireInput, settlementMeta: { ...identity, operation: 'image.acquire' } });
    const sent = await f.sync(0);
    expect(f.object(objectId)?.settlementMeta).toMatchObject(identity);
    if (lost)
      expect(
        f.core.sqlite
          .prepare(
            "UPDATE host_desired_objects SET settlement_meta_json=json_remove(settlement_meta_json,'$.inputDigest') WHERE object_id=?"
          )
          .run(objectId).changes
      ).toBe(1);
    const result = await f.request(f.inventory(sent.revision, success({ digest: imageDigest })));
    if (!lost) {
      expect(result.ok, result.error).toBe(true);
      expect(result.value?.pendingNativeHandoffs).toHaveLength(1);
    }
    expect(f.object(objectId)?.want).not.toBe('forget');
  }
);

it.each(['generation only', 'build', 'same authority'])(
  '[R5 B-F9] retained image intent: %s',
  async (fault) => {
    const f = await owner();
    const meta = await admitImageIntent(f);
    expect(
      f.core.sqlite.prepare('DELETE FROM host_desired_objects WHERE object_id=?').run(objectId)
        .changes
    ).toBe(1);
    if (fault === 'generation only') f.current.connectionGeneration++;
    const result = await f.request(
      fault === 'build' ? buildInput : { ...acquireInput, settlementMeta: meta }
    );
    if (fault === 'same authority') {
      expect(result.ok, result.error).toBe(true);
      expect(f.object(objectId)?.want).toBe('run');
      return;
    }
    expect.soft(result.ok).toBe(false);
    expect(f.object(objectId)).toBeNull();
  }
);
