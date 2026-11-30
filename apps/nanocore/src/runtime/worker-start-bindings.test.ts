// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId, isEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { describe, expect, it, onTestFinished } from 'vitest';
import { readProduct } from '../storage/control-store-product-records.js';
import { type CoreDb, openCoreDb, openWorkspaceReadDb } from '../storage/db.js';
import { ControlHarnessLifecycleInputSchema } from '../storage/harness-lifecycle-codecs.js';
import { applyMigrations } from '../storage/migrate.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestStore, shutdownTestStoreWorker } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { recordCoreHarnessConsumption } from './core-journal-records.js';
import {
  acknowledgeNanoHostHarnessResult,
  dispatchNanoHostHarnessOperation,
  inspectNanoHostIdleCloseConsumption,
  openNanoHostAgentSessionBinding,
  prepareNanoHostHarnessOperation,
  queueNanoHostHarnessOperation,
  readNanoHostWorkerStartBinding,
  settleNanoHostHarnessOperation,
} from './nanohost-harness-records.js';
import {
  allocateNanoHostRuntimeTargetConnectionGeneration,
  upsertNanoHostRuntimeTarget,
} from './nanohost-runtime-target-records.js';
import {
  activateWorkerStorageAttachment,
  admitWorkerStorageContributor,
  authorizeAttachedWorkerStorageReplacement,
  getWorkerStorageParticipant,
  getWorkerStoragePlacement,
  prepareWorkerStorageContributor,
  reserveWorkerStoragePlacement,
} from './worker-storage-binding-records.js';

const now = '2026-11-30T00:00:00.000Z';

/** Uses the real A4 reservation owner; only this records owner's Harness projection is seeded locally. */
function fixture(
  arg?: 'original' | 'successor' | { core: CoreDb; workspaceId: string; threadId: string }
) {
  const opening = typeof arg === 'string' ? arg : 'original';
  const scope = typeof arg === 'object' ? arg : undefined;
  const core =
    scope?.core ?? openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-worker-start-binding-')));
  if (!scope) applyMigrations(core);
  const root = core.dataRoot;
  const path = join(root, 'extension.sqlite');
  const owner = { sqlite: new Database(path) };
  migrate(drizzle(owner.sqlite), {
    migrationsFolder: fileURLToPath(new URL('../../drizzle/extensions/nanohost/', import.meta.url)),
  });
  onTestFinished(() => {
    if (owner.sqlite.open) owner.sqlite.close();
    if (!scope) {
      core.sqlite.close();
      rmSync(root, { force: true, recursive: true });
    }
  });
  const target = { targetId: 'target', identityId: 'identity', deploymentId: 'deployment' };
  allocateNanoHostRuntimeTargetConnectionGeneration(owner, { ...target, observedAt: now });
  const epoch = testEntityId('hepoch', 'worker-start');
  upsertNanoHostRuntimeTarget(owner, {
    ...target,
    connectionGeneration: 1,
    physicalEpoch: epoch,
    predecessorFenced: true,
    freshEmpty: true,
    ready: true,
    observedAt: now,
  });
  const agentSessionId = allocateEntityId('as');
  const workspaceId = scope?.workspaceId ?? allocateEntityId('ws');
  const threadId = scope?.threadId ?? allocateEntityId('th');
  const attemptId = allocateEntityId('attempt');
  const storageRef = allocateEntityId('wst');
  const responsibleUserId = allocateEntityId('usr');
  const layout = {
    family: 'worker',
    version: '1',
    uid: 1000,
    gid: 1000,
    workingDirectory: '/workspace',
    platform: { architecture: 'amd64', os: 'linux' },
    targets: [{ target: '/workspace' }],
  };
  const contributor = prepareWorkerStorageContributor(
    { storageRef, workspaceId, contributors: [] },
    {
      layout,
      workspaceId,
      threadId,
      responsibleUserId,
      purpose: 'work',
      authorizeContributor: () => true,
    },
    now,
    1
  );
  const { binding: storage } = owner.sqlite.transaction(() =>
    reserveWorkerStoragePlacement(owner, {
      kind: 'create-and-reserve',
      storageRef,
      deploymentId: target.deploymentId,
      runtimeTargetId: target.targetId,
      agentSessionId,
      workspaceId,
      threadId,
      expectedRevision: 1,
      responsibleUserId,
      purpose: 'work',
      authorizedContributorRefs: [contributor.contributorRef],
      now,
      layout,
      placement: {
        target: { ...target, connectionGeneration: 1, originHostEpochId: epoch },
        createAttemptId: attemptId,
        createOperationId: 'original-create',
        createPayloadDigest: `sha256:${'a'.repeat(64)}`,
        createPrincipalRef: 'principal',
        createDeadline: '2099-01-01T00:00:00.000Z',
        providerGatewayRef: 'original-gateway',
        providerWorkspace: 'original-workspace',
        providerMappingVersion: 1,
        providerRequestUuid: null,
        projection: {
          sandboxBindingRef: 'sandbox-binding',
          sandboxIntegrationBindingRef: 'integration-binding',
          sandboxCompatibilityKey: `sha256:${'b'.repeat(64)}`,
          imageDigest: `sha256:${'c'.repeat(64)}`,
          environmentClass: 'worker',
          maxOpenSessions: 2,
          maxHarnesses: 2,
          maxActiveTurns: 1,
        },
      },
    })
  )();
  const placement = getWorkerStoragePlacement(owner, { createAttemptId: attemptId })!;
  // A6's occupied materialization is not under test. This owner's metadata is not provider readiness or proof.
  owner.sqlite
    .prepare(`INSERT INTO harness_instance_records
    (harness_instance_id, sandbox_runtime_id, harness_binding_ref, harness_compatibility_key,
     runtime_family, adapter_id, adapter_version, protocol_version, capabilities_json,
     max_open_sessions, max_active_turns, open_session_count, active_turn_count,
     lifecycle_state, drain_state, next_sequence, operation_state, created_at, updated_at)
    VALUES ('harness', ?, 'harness-binding', ?, 'pi', 'pi', '1', 1, '{}',
      2, 1, 0, 0, 'open', 'accepting', 0, 'idle', ?, ?)`)
    .run(placement.sandboxRuntimeId, 'd'.repeat(64), now, now);
  const openingSessionId = opening === 'original' ? agentSessionId : allocateEntityId('as');
  openNanoHostAgentSessionBinding(owner, {
    harnessInstanceId: 'harness',
    agentSessionRuntimeBindingId: 'binding',
    agentSessionId: openingSessionId,
    workspaceId,
    threadId,
    agentSessionCompatibilityKey: 'e'.repeat(64),
    effectiveSetupGeneration: 1,
    timestamp: now,
  });
  const body = {
    agentSessionRuntimeBindingId: 'binding',
    agentSessionId: openingSessionId,
    agentSessionCompatibilityKey: 'e'.repeat(64),
    effectiveSetupGeneration: 1,
    adapterId: 'pi',
    resume: null,
    workspaceId,
    threadId,
  };
  const input = {
    harnessInstanceId: 'harness',
    operation: 'session.open' as const,
    body,
    workSlotRef: contributor.workSlotRef,
    timestamp: now,
  };
  const prepared = prepareNanoHostHarnessOperation(core, input, owner);
  return { core, owner, path, input: { ...input, prepared }, storage, placement };
}

/** Admits a sibling slot without changing the Volume's first holder. */
function admitSecondSlot(
  { owner, input, storage, placement }: ReturnType<typeof fixture>,
  threadId: string
) {
  const attached = activateWorkerStorageAttachment(owner, {
    storageRef: storage.storageRef,
    expectedRevision: storage.revision,
    attachmentGeneration: placement.writerGeneration,
    sandboxBindingRef: 'sandbox-binding',
    targets: storage.targets
      .filter(({ active }) => active)
      .map((target) => ({ ...target, initialized: true })),
    now,
  });
  const agentSessionId = allocateEntityId('as');
  const shared = admitWorkerStorageContributor(owner, {
    storageRef: storage.storageRef,
    workspaceId: storage.workspaceId,
    expectedRevision: attached.revision,
    layout: attached.layout,
    responsibleUserId: attached.contributors[0]!.responsibleUserId,
    purpose: 'work',
    threadId,
    agentSessionId,
    admissionAttemptId: allocateEntityId('attempt'),
    authorizeContributor: () => true,
    now,
  });
  const selected = shared.contributors.find((contributor) => contributor.threadId === threadId)!;
  openNanoHostAgentSessionBinding(owner, {
    harnessInstanceId: input.harnessInstanceId,
    agentSessionRuntimeBindingId: 'second-binding',
    agentSessionId,
    workspaceId: storage.workspaceId,
    threadId,
    agentSessionCompatibilityKey: input.body.agentSessionCompatibilityKey,
    effectiveSetupGeneration: 1,
    timestamp: now,
  });
  const second = {
    harnessInstanceId: input.harnessInstanceId,
    operation: input.operation,
    timestamp: input.timestamp,
    workSlotRef: selected.workSlotRef,
    body: {
      ...input.body,
      agentSessionRuntimeBindingId: 'second-binding',
      agentSessionId,
      threadId,
    },
  };
  return { second, selected, shared };
}

describe('original Worker start bindings', () => {
  it('refuses a successor at the pre-effect selector but admits the same held session again', () => {
    const { owner, input, storage, placement } = fixture();
    const attached = activateWorkerStorageAttachment(owner, {
      storageRef: storage.storageRef,
      expectedRevision: storage.revision,
      attachmentGeneration: placement.writerGeneration,
      sandboxBindingRef: 'sandbox-binding',
      targets: storage.targets
        .filter(({ active }) => active)
        .map((target) => ({ ...target, initialized: true })),
      now,
    });
    const selection = {
      storageRef: storage.storageRef,
      workspaceId: storage.workspaceId,
      expectedRevision: attached.revision,
      sandboxBindingRef: 'sandbox-binding',
      threadId: input.body.threadId,
      reuseWorkSlotRef: input.prepared.workSlotRef,
      responsibleUserId: attached.contributors[0]!.responsibleUserId,
      purpose: 'work' as const,
      authorizeContributor: () => true,
    };
    // Simulate only transfer to the next caller; no Native effect is issued by this record test.
    let continuations = 0;
    const select = (agentSessionId: string) => {
      const binding = authorizeAttachedWorkerStorageReplacement(owner, {
        ...selection,
        agentSessionId,
      });
      continuations++;
      return binding;
    };
    expect(() => select(allocateEntityId('as'))).toThrow(
      expect.objectContaining({ code: 'occupied' })
    );
    expect(() => select('')).toThrow(expect.objectContaining({ code: 'authorization_denied' }));
    expect(continuations).toBe(0);
    expect(select(input.body.agentSessionId)).toEqual(attached);
    expect(continuations).toBe(1);
    expect(
      owner.sqlite.prepare('SELECT count(*) FROM worker_storage_participants').pluck().get()
    ).toBe(1);
    // A negative retained flag is not a real stop or permission to release the writer.
    owner.sqlite
      .prepare(
        'UPDATE worker_storage_participants SET release_proof_ref=? WHERE admission_attempt_id=?'
      )
      .run('negative-control-only', placement.createAttemptId);
    expect(() => select(input.body.agentSessionId)).toThrow(
      expect.objectContaining({ code: 'storage_fenced' })
    );
    expect(continuations).toBe(1);
  });

  it.each(['missing', 'retired'] as const)(
    'does not queue session.open from contributor history with a %s participant',
    (condition) => {
      const { core, owner, path, input, placement } = fixture(
        condition === 'missing' ? 'successor' : 'original'
      );
      if (condition === 'retired') {
        // Negative control only: the retained flag cannot grant a Writer release.
        owner.sqlite
          .prepare(
            'UPDATE worker_storage_participants SET release_proof_ref=? WHERE admission_attempt_id=?'
          )
          .run('negative-control-only', placement.createAttemptId);
      }
      const original = getWorkerStorageParticipant(owner, {
        admissionAttemptId: placement.createAttemptId,
      })!;
      expect(original).toMatchObject({
        threadId: input.body.threadId,
        workSlotRef: input.prepared.workSlotRef,
        releaseProofRef: condition === 'missing' ? null : 'negative-control-only',
      });
      expect(input.body.agentSessionId === original.agentSessionId).toBe(condition === 'retired');
      const observer = { sqlite: new Database(path, { readonly: true }) };
      try {
        expect(() => queueNanoHostHarnessOperation(core, input, owner)).toThrow(
          /admitted work slot/
        );
        expect(
          readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, observer)
        ).toBeNull();
        expect(
          observer.sqlite
            .prepare('SELECT operation_state, next_sequence FROM harness_instance_records')
            .get()
        ).toEqual({ operation_state: 'idle', next_sequence: 0 });
        expect(
          observer.sqlite.prepare('SELECT count(*) FROM worker_start_bindings').pluck().get()
        ).toBe(0);
        expect(
          getWorkerStorageParticipant(observer, { admissionAttemptId: placement.createAttemptId })
        ).toEqual(original);
      } finally {
        observer.sqlite.close();
      }
    }
  );

  const observations = [
    'ready',
    'unknown with handoff',
    'unknown without handoff',
    'pending after ready',
  ] as const;

  it.each(observations)('uses exact resume evidence after %s', async (observation) => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-worker-close-handoff-'));
    const core = openCoreDb(root);
    onTestFinished(async () => {
      await shutdownTestStoreWorker();
      core.sqlite.close();
      rmSync(root, { force: true, recursive: true });
    });
    applyMigrations(core);
    const userId = ensureLocalUser(core);
    const store = createTestStore({ dataRoot: root });
    const workspace = await store.createWorkspace('Original close owner');
    recordWorkspaceOwnerMembership({
      coreDb: core,
      workspaceId: workspace.id,
      ownerUserId: userId,
    });
    const firstThread = await store.createThread(workspace.id, 'First holder Thread');
    const first = fixture({ core, workspaceId: workspace.id, threadId: firstThread.id });
    const { owner, path, placement } = first;
    const useSecondSlot = observation === 'unknown with handoff';
    const thread = useSecondSlot
      ? await store.createThread(workspace.id, 'Original close Thread')
      : firstThread;
    const input = useSecondSlot ? admitSecondSlot(first, thread.id).second : first.input;
    const initialCapacity = useSecondSlot ? 2 : 1;
    const retainedStorage = {
      storageRef: placement.storageRef,
      workSlotRef: input.workSlotRef,
      attachmentGeneration: placement.writerGeneration,
    };
    const session = await store.createAgentSession({
      id: input.body.agentSessionId,
      agentId: 'fixture-agent',
      workspaceId: workspace.id,
      threadId: thread.id,
      status: 'idle',
      message: null,
      createdAt: now,
      updatedAt: now,
      environmentPackageSnapshotId: 'original-package',
      retainedStorage,
    });
    const sandboxIntegrationBindingRef = 'integration-binding';
    const dispatch = () =>
      dispatchNanoHostHarnessOperation(
        core,
        { sandboxIntegrationBindingRef, now: () => now },
        { owner }
      )!;
    const settle = (result: Parameters<typeof settleNanoHostHarnessOperation>[1]['result']) =>
      owner.sqlite.transaction(() =>
        settleNanoHostHarnessOperation(
          core,
          { sandboxIntegrationBindingRef, result, timestamp: now },
          owner
        )
      )();
    queueNanoHostHarnessOperation(
      core,
      { ...input, prepared: prepareNanoHostHarnessOperation(core, input, owner) },
      owner
    );
    const open = dispatch();
    const nativeHandleDigest = '8'.repeat(64);
    const opened = {
      schemaVersion: open.schemaVersion,
      operationId: open.operationId,
      sequence: open.sequence,
      harnessInstanceId: open.harnessInstanceId,
      disposition: 'succeeded' as const,
      body: { state: 'open', nativeHandleState: 'ready', nativeHandleDigest, maxActiveTurns: 1 },
    };
    expect(settle(opened)).toBe('settled');
    const acknowledge = (result: Parameters<typeof settle>[0]) =>
      core.sqlite.transaction(() =>
        acknowledgeNanoHostHarnessResult(
          core,
          {
            harnessBindingRef: 'harness-binding',
            result,
            timestamp: now,
            consumerReceipt: JSON.stringify({
              workspaceId: workspace.id,
              turnId: allocateEntityId('tu'),
              executionId: result.operationId,
              stepId: 'handoff-consumer',
            }),
          },
          owner
        )
      )();
    acknowledge(opened);
    const original = readNanoHostWorkerStartBinding(core, open.operationId, owner)!;
    const queueSelector = (operation: 'session.inspect' | 'session.close') => {
      const request = {
        ...input,
        operation,
        body: {
          agentSessionId: session.id,
          agentSessionRuntimeBindingId: input.body.agentSessionRuntimeBindingId,
        },
      };
      queueNanoHostHarnessOperation(
        core,
        { ...request, prepared: prepareNanoHostHarnessOperation(core, request, owner) },
        owner
      );
      return dispatch();
    };
    if (observation === 'unknown with handoff')
      await store.updateAgentSession(session.id, { nativeHandleDigest });
    const observedState = observation === 'pending after ready' ? 'pending' : 'unknown';
    if (observation !== 'ready') {
      // A later inspection result can replace the live projection without proving its history.
      const { schemaVersion, operationId, sequence, harnessInstanceId } =
        queueSelector('session.inspect');
      const inspected = {
        schemaVersion,
        operationId,
        sequence,
        harnessInstanceId,
        disposition: 'succeeded' as const,
        body: {
          state: 'failed',
          childState: 'absent',
          cleanupState: 'clean',
          nativeHandleState: observedState,
          nativeHandleDigest: null,
        },
      };
      expect(settle(inspected)).toBe('settled');
      acknowledge(inspected);
    }
    const close = queueSelector('session.close');
    const result = {
      schemaVersion: close.schemaVersion,
      operationId: close.operationId,
      sequence: close.sequence,
      harnessInstanceId: close.harnessInstanceId,
      disposition: 'succeeded' as const,
      body: { state: 'closed', childState: 'absent', privateState: 'absent' },
    };
    const observeClose = () =>
      inspectNanoHostIdleCloseConsumption(
        core,
        { sandboxIntegrationBindingRef, result, timestamp: now },
        owner
      );
    const capacity = () =>
      owner.sqlite.prepare('SELECT open_session_count FROM harness_instance_records').pluck().get();
    // The close receipt remains actionable after Native reopens, including after an unknown inspection.
    owner.sqlite.close();
    owner.sqlite = new Database(path, { fileMustExist: true });
    if (observation !== 'ready') {
      expect(
        owner.sqlite
          .prepare(`SELECT native_handle_state AS state, native_handle_digest AS digest
              FROM agent_session_runtime_bindings WHERE agent_session_id = ?`)
          .get(session.id)
      ).toEqual({ state: observedState, digest: null });
    }
    if (observation !== 'unknown with handoff') {
      expect(() => observeClose()).toThrow(/resume handoff/);
      expect(capacity()).toBe(initialCapacity);
      expect(readNanoHostWorkerStartBinding(core, open.operationId, owner)).toEqual(original);
      if (observation === 'unknown without handoff' || observation === 'pending after ready') {
        expect(() => settle(result)).toThrow(/resume handoff/);
        expect(capacity()).toBe(initialCapacity);
        return;
      }
      await store.updateAgentSession(session.id, { nativeHandleDigest });
    }
    const consumer = observeClose()!;
    core.sqlite.transaction(() =>
      recordCoreHarnessConsumption(core, consumer.key, consumer.consumer, now)
    )();
    // Faults after the exact Core ACK must not let it substitute for the handoff at Native deletion.
    const rollback = new Error('Restore fixture evidence');
    for (const fault of [
      () =>
        owner.sqlite
          .prepare(
            'UPDATE agent_session_runtime_bindings SET native_handle_digest = ? WHERE agent_session_id = ?'
          )
          .run('9'.repeat(64), session.id),
      () =>
        owner.sqlite
          .prepare('DELETE FROM worker_start_bindings WHERE start_operation_id = ?')
          .run(open.operationId),
      ...(useSecondSlot
        ? [
            () => {
              // Both slots are valid contributors of this generation; only the original agrees with the AgentSession.
              owner.sqlite
                .prepare(
                  'UPDATE worker_start_bindings SET work_slot_ref = ? WHERE start_operation_id = ?'
                )
                .run(first.input.workSlotRef, open.operationId);
              expect(
                readNanoHostWorkerStartBinding(core, open.operationId, owner)?.workSlotRef
              ).toBe(first.input.workSlotRef);
            },
          ]
        : []),
    ]) {
      try {
        owner.sqlite.transaction(() => {
          fault();
          expect(() => settle(result)).toThrow(/resume handoff/);
          expect(capacity()).toBe(initialCapacity);
          throw rollback;
        })();
      } catch (error) {
        if (error !== rollback) throw error;
      }
    }
    expect(settle(result)).toBe('settled');
    expect(capacity()).toBe(initialCapacity - 1);
    if (useSecondSlot) {
      expect(input.workSlotRef).not.toBe(first.input.workSlotRef);
      expect(
        getWorkerStorageParticipant(owner, { admissionAttemptId: placement.createAttemptId })
      ).toMatchObject({
        agentSessionId: first.input.body.agentSessionId,
        workSlotRef: first.input.workSlotRef,
      });
      expect(
        owner.sqlite
          .prepare('SELECT 1 FROM agent_session_runtime_bindings WHERE agent_session_id = ?')
          .get(first.input.body.agentSessionId)
      ).toBeDefined();
    }
    expect(
      owner.sqlite
        .prepare('SELECT 1 FROM agent_session_runtime_bindings WHERE agent_session_id = ?')
        .get(session.id)
    ).toBeUndefined();

    owner.sqlite.close();
    owner.sqlite = new Database(path, { fileMustExist: true });
    const reopened = openWorkspaceReadDb(root, workspace.id);
    try {
      const retained = readProduct(
        reopened.sqlite,
        { kind: 'workspace', workspaceId: workspace.id },
        'agent-session',
        session.id
      );
      expect(retained?.record).toMatchObject({
        id: session.id,
        nativeHandleDigest,
        retainedStorage,
        environmentPackageSnapshotId: 'original-package',
      });
      expect(readNanoHostWorkerStartBinding(core, open.operationId, owner)).toEqual(original);
      expect(
        getWorkerStoragePlacement(owner, { sandboxRuntimeId: placement.sandboxRuntimeId })
      ).toEqual(placement);
      expect(settle(result)).toBe('replayed');
      expect(capacity()).toBe(initialCapacity - 1);
    } finally {
      reopened.sqlite.close();
    }
  });

  it('binds the selected second admitted slot on one placement, not the Volume current holder', () => {
    const first = fixture();
    const { core, owner, input, placement } = first;
    const { second, selected } = admitSecondSlot(first, allocateEntityId('th'));
    const { agentSessionId } = second.body;
    const original = getWorkerStorageParticipant(owner, {
      admissionAttemptId: placement.createAttemptId,
    });
    expect(original).toMatchObject({
      agentSessionId: input.body.agentSessionId,
      workSlotRef: input.prepared.workSlotRef,
    });
    expect(selected.workSlotRef).not.toBe(original?.workSlotRef);
    expect(original?.agentSessionId).toBe(input.body.agentSessionId);
    expect(original?.workSlotRef).toBe(input.workSlotRef);
    expect(selected.attachmentGeneration).toBe(placement.writerGeneration);
    const prepared = prepareNanoHostHarnessOperation(core, second, owner);
    const originalOrder = prepared.command.operationId;
    const queued = {
      harnessInstanceId: second.harnessInstanceId,
      operation: second.operation,
      body: second.body,
      timestamp: second.timestamp,
      prepared,
    };
    // The exact start selection must survive the private Native queue codec, without changing its command body.
    expect(
      ControlHarnessLifecycleInputSchema.parse({ ...queued, kind: 'operation.queue' })
    ).toMatchObject({
      prepared: { workSlotRef: selected.workSlotRef },
    });
    expect(() =>
      queueNanoHostHarnessOperation(
        core,
        {
          ...queued,
          prepared: { ...prepared, workSlotRef: original!.workSlotRef },
        },
        owner
      )
    ).toThrow(/admitted work slot/);
    expect(readNanoHostWorkerStartBinding(core, originalOrder, owner)).toBeNull();
    expect(queueNanoHostHarnessOperation(core, queued, owner)).toBe(0);
    expect(readNanoHostWorkerStartBinding(core, originalOrder, owner)).toMatchObject({
      agentSessionId,
      workSlotRef: selected.workSlotRef,
      sandboxRuntimeId: placement.sandboxRuntimeId,
      placement,
    });
    expect(
      getWorkerStorageParticipant(owner, { admissionAttemptId: placement.createAttemptId })
    ).toEqual(original);
    expect(() =>
      queueNanoHostHarnessOperation(
        core,
        {
          ...queued,
          prepared: { ...prepared, workSlotRef: original!.workSlotRef },
        },
        owner
      )
    ).toThrow(/original Worker start binding conflicts/);
  });

  it('refuses a new open after the original open was refused without losing the original Worker', () => {
    const { core, owner, input } = fixture();
    const sandboxIntegrationBindingRef = 'integration-binding';
    expect(queueNanoHostHarnessOperation(core, input, owner)).toBe(0);
    const { schemaVersion, operationId, sequence, harnessInstanceId } =
      dispatchNanoHostHarnessOperation(
        core,
        { sandboxIntegrationBindingRef, now: () => now },
        { owner }
      )!;
    const result = {
      schemaVersion,
      operationId,
      sequence,
      harnessInstanceId,
      disposition: 'refused' as const,
      body: { reasonCode: 'dependency_failed' },
    };
    expect(
      owner.sqlite.transaction(() =>
        settleNanoHostHarnessOperation(
          core,
          { sandboxIntegrationBindingRef, result, timestamp: now },
          owner
        )
      )()
    ).toBe('settled');
    core.sqlite.transaction(() =>
      acknowledgeNanoHostHarnessResult(
        core,
        {
          harnessBindingRef: 'harness-binding',
          result,
          timestamp: now,
          consumerReceipt: JSON.stringify({
            workspaceId: input.body.workspaceId,
            turnId: allocateEntityId('tu'),
            executionId: operationId,
            stepId: 'open-consumer',
          }),
        },
        owner
      )
    )();
    const original = readNanoHostWorkerStartBinding(core, operationId, owner);
    expect(original?.workerId).toSatisfy((id: string) => isEntityId('wkr', id));
    expect(queueNanoHostHarnessOperation(core, input, owner)).toBe(0);
    const prepared = prepareNanoHostHarnessOperation(core, input, owner);
    expect(prepared.command.sequence).toBe(1);
    expect(prepared.command.operationId).not.toBe(operationId);
    expect(() => queueNanoHostHarnessOperation(core, { ...input, prepared }, owner)).toThrow(
      /already has an original Worker start/
    );
    expect(readNanoHostWorkerStartBinding(core, prepared.command.operationId, owner)).toBeNull();
    expect(readNanoHostWorkerStartBinding(core, operationId, owner)).toEqual(original);
  });

  it('publishes no start or Worker before commit and rolls both back on queue failure', () => {
    const { core, owner, path, input } = fixture();
    const observer = { sqlite: new Database(path, { readonly: true }) };
    try {
      expect(() =>
        owner.sqlite.transaction(() => {
          queueNanoHostHarnessOperation(core, input, owner);
          expect(
            readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, observer)
          ).toBeNull();
          expect(
            observer.sqlite
              .prepare('SELECT operation_state FROM harness_instance_records')
              .pluck()
              .get()
          ).toBe('idle');
          throw new Error('lost transaction before commit');
        })()
      ).toThrow('lost transaction before commit');
      expect(
        readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, observer)
      ).toBeNull();
      expect(
        observer.sqlite
          .prepare('SELECT operation_state FROM harness_instance_records')
          .pluck()
          .get()
      ).toBe('idle');
      // Inject a failure after the binding INSERT, at publication; neither half may survive.
      owner.sqlite.exec(`CREATE TRIGGER hold_order BEFORE UPDATE OF operation_state ON harness_instance_records
        WHEN NEW.operation_state = 'queued' BEGIN SELECT RAISE(ABORT, 'held queue publication'); END`);
      expect(() => queueNanoHostHarnessOperation(core, input, owner)).toThrow(
        'held queue publication'
      );
      expect(
        readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, observer)
      ).toBeNull();
      owner.sqlite.exec('DROP TRIGGER hold_order');
      expect(queueNanoHostHarnessOperation(core, input, owner)).toBe(0);
      expect(
        readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, observer)?.workerId
      ).toSatisfy((id: string) => isEntityId('wkr', id));
      expect(
        observer.sqlite
          .prepare('SELECT operation_state FROM harness_instance_records')
          .pluck()
          .get()
      ).toBe('queued');
    } finally {
      observer.sqlite.close();
    }
  });

  it('reads one original Worker after reply loss, reopen and loss of current projections without republishing', () => {
    const { core, owner, path, input, placement } = fixture();
    queueNanoHostHarnessOperation(core, input, owner);
    const original = readNanoHostWorkerStartBinding(
      core,
      input.prepared.command.operationId,
      owner
    )!;
    expect(original).toMatchObject({
      startOperationId: input.prepared.command.operationId,
      agentSessionId: input.body.agentSessionId,
      sandboxRuntimeId: placement.sandboxRuntimeId,
      workSlotRef: input.prepared.workSlotRef,
      placement,
    });
    expect(isEntityId('wkr', original.workerId)).toBe(true);
    expect(queueNanoHostHarnessOperation(core, input, owner)).toBe(0);
    expect(readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, owner)).toEqual(
      original
    );
    owner.sqlite.close();
    owner.sqlite = new Database(path, { fileMustExist: true });
    expect(readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, owner)).toEqual(
      original
    );
    // Deliberate projection loss is not a real subsequent-command or stop witness; those need the paired pin.
    owner.sqlite.exec(`DELETE FROM agent_session_runtime_bindings;
      UPDATE harness_instance_records SET operation_state='idle', next_sequence=7,
        operation_id=NULL, command_body_json=NULL, command_fingerprint=NULL, lifecycle_state='closed'`);
    expect(readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, owner)).toEqual(
      original
    );
    expect(queueNanoHostHarnessOperation(core, input, owner)).toBe(0);
    expect(
      owner.sqlite.prepare('SELECT operation_state FROM harness_instance_records').pluck().get()
    ).toBe('idle');
    expect(owner.sqlite.prepare('SELECT count(*) FROM worker_start_bindings').pluck().get()).toBe(
      1
    );
    expect(readNanoHostWorkerStartBinding(core, 'f'.repeat(64), owner)).toBeNull();
    const changed = { ...input, body: { ...input.body, effectiveSetupGeneration: 2 } };
    expect(() => queueNanoHostHarnessOperation(core, changed, owner)).toThrow(/original command/);
    const independent = fixture();
    queueNanoHostHarnessOperation(independent.core, independent.input, independent.owner);
    expect(
      readNanoHostWorkerStartBinding(
        independent.core,
        independent.input.prepared.command.operationId,
        independent.owner
      )?.workerId
    ).not.toBe(original.workerId);
  });
});
