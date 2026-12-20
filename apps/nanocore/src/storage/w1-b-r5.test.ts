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
import { snapshot } from './w1-b-recut.fixture.js';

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

function rawWant(f: Awaited<ReturnType<typeof owner>>) {
  return f.core.sqlite
    .prepare('SELECT want FROM host_desired_objects WHERE object_id=?')
    .pluck()
    .get(objectId);
}

it('[R5 B-F7] a successful image cannot complete after its stored digest is corrupt', async () => {
  const f = await owner();
  await f.send(buildInput);
  const sent = await f.sync(0);
  await f.sync(sent.revision, success({ digest: imageDigest }));
  const status = JSON.parse(
    String(
      f.core.sqlite
        .prepare('SELECT last_status_json FROM host_desired_objects WHERE object_id=?')
        .pluck()
        .get(objectId)
    )
  );
  expect(status).toMatchObject({ phase: 'succeeded', result: { digest: imageDigest }, attempt: 1 });
  expect(
    f.core.sqlite
      .prepare(
        "UPDATE host_desired_objects SET last_status_json=json_remove(last_status_json,'$.result.digest') WHERE object_id=?"
      )
      .run(objectId).changes
  ).toBe(1);
  const stored = JSON.parse(
    String(
      f.core.sqlite
        .prepare('SELECT last_status_json FROM host_desired_objects WHERE object_id=?')
        .pluck()
        .get(objectId)
    )
  );
  expect(stored.result).not.toHaveProperty('digest');
  expect(stored.attempt).toBe(status.attempt);
  const before = f.core.sqlite
    .prepare('SELECT want, forgotten_at FROM host_desired_objects WHERE object_id=?')
    .get(objectId);
  const result = await f.pump(true);
  expect(result.ok).toBe(false);
  expect(result.code).toBe('nanohost_object_protocol_fault');
  expect(result.changes).toBe(0);
  expect(
    f.core.sqlite
      .prepare('SELECT want, forgotten_at FROM host_desired_objects WHERE object_id=?')
      .get(objectId)
  ).toEqual(before);
  expect(rawWant(f)).not.toBe('forget');
});

it('[R5 B-F7] an empty retained stop proof cannot release a withdrawn image', async () => {
  const f = await owner();
  await f.send(buildInput);
  const sent = await f.sync(0);
  await f.sync(sent.revision, success({ digest: imageDigest }));
  await f.advance();
  expect(f.object(objectId)).toMatchObject({ want: 'absent', contactLevel: 2 });
  const pending = f.core.sqlite
    .prepare(
      "SELECT state, result_digest FROM host_native_handoff_outbox WHERE object_id=? AND state='pending'"
    )
    .get(objectId);
  expect(pending).toMatchObject({ state: 'pending', result_digest: imageDigest });
  expect(
    f.core.sqlite
      .prepare(
        "UPDATE host_desired_objects SET settlement_meta_json=json_set(settlement_meta_json,'$.retainedExactStopProof',json('{}')) WHERE object_id=?"
      )
      .run(objectId).changes
  ).toBe(1);
  expect(
    f.core.sqlite
      .prepare(
        "SELECT json_extract(settlement_meta_json,'$.retainedExactStopProof') FROM host_desired_objects WHERE object_id=?"
      )
      .pluck()
      .get(objectId)
  ).toBe('{}');
  const before = f.core.sqlite
    .prepare('SELECT want, forgotten_at FROM host_desired_objects WHERE object_id=?')
    .get(objectId);
  const result = await f.pump(true);
  expect(result.ok).toBe(false);
  expect(result.code).toBe('nanohost_object_protocol_fault');
  expect(
    f.core.sqlite
      .prepare('SELECT want, forgotten_at FROM host_desired_objects WHERE object_id=?')
      .get(objectId)
  ).toEqual(before);
  expect(rawWant(f)).toBe('absent');
});

it('[R5 B-F1] partial durable lastSync is not a fresh session after cursor loss', async () => {
  const f = await owner();
  await f.sync(0);
  expect(
    f.core.sqlite
      .prepare('UPDATE host_desired_revisions SET last_sync_seq=NULL WHERE last_sync_seq=1')
      .run().changes
  ).toBe(1);
  const next = await f.request(f.inventory(0));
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
    const report = {
      id: objectId,
      kind: 'image',
      phase: 'absent',
      proof: { kind: 'never_started' },
    };
    expect(f.object(objectId)).toMatchObject({
      desiredRevision: 2,
      contactLevel: 1,
      settlementMeta: { absentSentRevision: 4 },
    });
    const sibling = { id: other, kind: 'image', phase: 'queued', waitsFor: [] };
    const result = await f.request(f.inventory(applied, report, sibling));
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
      expect(f.object(objectId)?.want).not.toBe('forget');
    } else {
      expect(result.ok).toBe(false);
      expect(result.code).toBe('nanohost_object_protocol_fault');
      expect(rawWant(f)).toBe('run');
    }
  }
);

it.each(['generation only', 'different Epoch', 'build', 'same authority'])(
  '[R5 B-F9] retained image intent: %s',
  async (fault) => {
    const f = await owner();
    const meta = await admitImageIntent(f);
    const db = f.core.sqlite;
    const original = snapshot(db);
    const originalEpoch = f.current.physicalEpoch;
    const generation = f.current.connectionGeneration;
    const binding = [
      'nanohost-target/v1',
      f.current.deploymentId,
      targetId,
      generation,
      originalEpoch,
    ].join(':');
    expect(
      db
        .prepare(`SELECT id AS executionId, step_id AS stepId, phase, state,
      json_extract(invocation_json,'$.carriage.bindingRef') AS binding
      FROM control_executions JOIN control_execution_steps ON id=execution_id
      WHERE json_extract(invocation_json,'$.carriage.requestId')=?`)
        .all(objectId)
    ).toEqual([
      {
        ...(meta.originalExecutionRef as { executionId: string; stepId: string }),
        phase: 'open',
        state: 'intent',
        binding,
      },
    ]);
    expect(
      f.core.sqlite.prepare('DELETE FROM host_desired_objects WHERE object_id=?').run(objectId)
        .changes
    ).toBe(1);
    if (fault === 'generation only' || fault === 'different Epoch') {
      f.current.connectionGeneration++;
      if (fault === 'different Epoch')
        f.current.physicalEpoch = 'hepoch_01950000-0000-7000-8000-000000000002';
      expect(f.current).toMatchObject({ ready: true, connectionGeneration: generation + 1 });
      if (fault === 'different Epoch') expect(f.current.physicalEpoch).not.toBe(originalEpoch);
      else expect(f.current.physicalEpoch).toBe(originalEpoch);
    }
    const before = snapshot(db);
    const result = await f.request(
      fault === 'build' ? buildInput : { ...acquireInput, settlementMeta: meta }
    );
    if (fault === 'same authority' || fault === 'generation only') {
      expect(result.ok, result.error).toBe(true);
      const after = snapshot(db);
      expect(after.host_desired_objects).toMatchObject([
        { target_id: targetId, object_id: objectId, want: 'run' },
      ]);
      expect(f.object(objectId)).toMatchObject({
        want: 'run',
        spec: acquireInput.object.spec,
        settlementMeta: meta,
      });
      expect(after.control_executions).toStrictEqual(original.control_executions);
      expect(after.control_execution_steps).toStrictEqual(original.control_execution_steps);
      return;
    }
    expect.soft(result.ok).toBe(false);
    if (fault === 'different Epoch') {
      expect(result.code).toBe('nanohost_object_protocol_fault');
      expect(result.error).toContain('authorityRefs disagree with current authoritative Ready');
      expect(snapshot(db)).toStrictEqual(before);
    }
    expect(f.object(objectId)).toBeNull();
  }
);
