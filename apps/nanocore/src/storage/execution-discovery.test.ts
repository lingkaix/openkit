import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { commandRequestExpiresAt, commandRequestKey } from '../lib/store.js';
import {
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from '../runtime/execution-attempt-records.js';
import * as journalOwner from '../runtime/execution-journal.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  createExecutionStepJournalReader,
  executionJournalProcessWitness,
  hasIdleCleanupExecution,
} from '../runtime/execution-journal.js';
import { ExecutionReconciler } from '../runtime/execution-reconciler.js';
import type {
  ExecutionJournalIntent,
  ExecutionJournalSpan,
} from '../runtime/execution-step-journal.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { createNanoHostEffectRequest } from '../runtime/nanohost-effect-identity.js';
import {
  createNanoHostHarnessRuntime,
  drainNanoHostSandboxAdmission,
  isRc2SandboxIngressSealed,
} from '../runtime/nanohost-harness-records.js';
import { createNanoHostSessionDispatch } from '../runtime/nanohost-session-dispatch.js';
import {
  admitWorkerImageEnvironment,
  insertWorkerImageSettlementInTransaction,
  readWorkerImageSettlement,
} from '../runtime/worker-image-settlements-records.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import {
  fixtureSandboxIdentity as nanoHostBackendSessionId,
  fixtureSandboxIdentity as nanoHostSandboxId,
} from '../test-support/sandbox-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import type { NanoHostSnapshotRead } from './core-write-reads.js';
import { openCoreDb } from './db.js';
import { ensureLayout } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { prepareNanoHostRuntimeTargetTransition } from './nanohost-epoch-invalidation-native.js';
import type { AdmittedNanoHostTransportStorage } from './nanohost-transport-owner.js';

/** Supplies journal primitive inputs only; no resident, receiver result or physical authority. */
function discoveryIntent(index: number): ExecutionJournalIntent {
  const requestId = index.toString(16).padStart(64, '0');
  const definitionVersion = CORE_IDLE_CLEANUP_EXECUTION_DEFINITION;
  const span: ExecutionJournalSpan & { endTimeUnixNano: null } = {
    traceId: requestId.slice(-32),
    spanId: (index * 2).toString(16).padStart(16, '0'),
    flags: 0,
    name: 'candidate discovery fixture',
    kind: 'INTERNAL',
    startTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
    endTimeUnixNano: null,
    status: { code: 'UNSET' },
    attributes: [],
    droppedAttributesCount: 0,
    events: [],
    droppedEventsCount: 0,
    links: [],
    droppedLinksCount: 0,
    instrumentationScope: {
      name: 'openkit.candidate-discovery-test',
      attributes: [],
      droppedAttributesCount: 0,
    },
    resource: { attributes: [], droppedAttributesCount: 0 },
  };
  return {
    execution: {
      ref: { owner: { kind: 'server' }, executionId: `retired-idle-${requestId}` },
      definitionVersion,
      workId: requestId,
      fingerprint: 'a'.repeat(64),
      exclusionRefs: [],
      span,
    },
    stepId: `effect:${requestId}`,
    parentStepId: null,
    parent: null,
    inspectedStep: null,
    carriage: {
      operation: 'bridge.close',
      requestId,
      sequence: null,
      bindingRef: null,
    },
    control: {
      definitionVersion,
      kind: 'inspect-cleanup',
      target: null,
      workId: requestId,
      operationId: requestId,
      attemptId: null,
      invocationId: `discovery:${requestId}`,
      actor: { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
      inputRefs: [],
      outputRefs: [],
      fingerprint: 'b'.repeat(64),
      permittingDecisionRef: null,
      authorityRefs: [],
      retryDeclarationRef: null,
      retryPermitted: false,
      deadlineUnixNano: null,
      physicalFenceRefs: [],
    },
    span: {
      ...span,
      spanId: (index * 2 + 1).toString(16).padStart(16, '0'),
      parentSpanId: span.spanId,
    },
  };
}

function emptyDrainingOwnerFor(db: ReturnType<typeof openCoreDb>): NanoHostSnapshotRead {
  return async (queryName, params) => {
    if (queryName === 'nanohost.core-idle-candidates') {
      const [cursor] = params as [string | null];
      return {
        state: 'ready',
        value: journalOwner.listExecutionCandidates(db, cursor, {
          state: 'ready',
          value: { bindings: [], next: null },
        }),
      };
    }
    return { state: 'ready', value: null };
  };
}

describe('Core execution candidate discovery', () => {
  it('rediscovers a commit queued as the last empty page completes', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-execution-finishing-wake-'));
    const db = openCoreDb(dataRoot);
    const advanceIdleCleanup = vi.fn(async () => {});
    const reconciler = new ExecutionReconciler({
      nanoHost: emptyDrainingOwnerFor(db),
      advanceIdleCleanup,
    });
    const prepared = discoveryIntent(1);
    const committed: ExecutionJournalIntent = {
      ...prepared,
      carriage: { ...prepared.carriage, operation: 'workspace.collect' },
      control: { ...prepared.control, kind: 'collect' },
    };
    const read = journalOwner.listExecutionCandidates;
    const discovered: string[] = [];
    let queued = false;
    let projection: journalOwner.ExecutionCandidate | undefined;
    const discovery = vi
      .spyOn(journalOwner, 'listExecutionCandidates')
      .mockImplementation((...args) => {
        const actual = read(...args);
        // Scheduling-only projection: the real collect invocation grants no physical authority.
        const page = projection ? { candidates: [projection], next: null } : actual;
        discovered.push(...page.candidates.map(({ ref }) => ref.execution.executionId));
        if (page.next === null && page.candidates.length === 0 && !queued) {
          queued = true;
          queueMicrotask(() => {
            const invocation = sandboxFixture(db.sqlite.name)('intent', {
              dataRoot: db.dataRoot,
              intent: committed,
            });
            projection = { ref: invocation.ref, revision: 1 };
            reconciler.wake();
          });
        }
        return page;
      });
    try {
      applyMigrations(db);
      await reconciler.runOnce();
      // DX Global Dispatch: wake must survive the interval between scan exhaustion and pass release.
      // A second runOnce would hide a lost automatic follow-up in that completion interval.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(queued).toBe(true);
      expect(discovered).toContain(committed.execution.ref.executionId);
      expect(advanceIdleCleanup).not.toHaveBeenCalled();
    } finally {
      await reconciler.stop();
      discovery.mockRestore();
      db.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('rediscovers work committed during a pass and after scan exhaustion', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-execution-wake-'));
    const db = openCoreDb(dataRoot);
    const advanceIdleCleanup = vi.fn(async () => {});
    const reconciler = new ExecutionReconciler({
      nanoHost: emptyDrainingOwnerFor(db),
      advanceIdleCleanup,
    });
    const read = journalOwner.listExecutionCandidates;
    const discovered: string[] = [];
    const projections: journalOwner.ExecutionCandidate[] = [];
    let injected = false;
    let continued = false;
    const collection = (index: number): ExecutionJournalIntent => {
      const intent = discoveryIntent(index);
      return {
        ...intent,
        carriage: { ...intent.carriage, operation: 'workspace.collect' },
        control: { ...intent.control, kind: 'collect' },
      };
    };
    const earlier = collection(2);
    const exhausted = collection(3);
    const commitProjection = (intent: ExecutionJournalIntent) => {
      const invocation = sandboxFixture(db.sqlite.name)('intent', {
        dataRoot: db.dataRoot,
        intent: intent,
      });
      projections.push({ ref: invocation.ref, revision: 1 });
    };
    const discovery = vi
      .spyOn(journalOwner, 'listExecutionCandidates')
      .mockImplementation((...args) => {
        read(...args);
        // These projections isolate invalidation scheduling, not pending-resident selection.
        const page = { candidates: [...projections], next: continued ? null : 'scheduling-cut' };
        continued = true;
        discovered.push(...page.candidates.map(({ ref }) => ref.execution.executionId));
        if (args[1] !== null && args[1] !== undefined && !injected) {
          injected = true;
          commitProjection(earlier);
          reconciler.wake();
        }
        return page;
      });
    try {
      applyMigrations(db);
      commitProjection(collection(1));
      await reconciler.runOnce();
      // DX Global Dispatch: a commit during selection invalidates the active pass.
      expect(injected).toBe(true);
      expect(discovered).toContain(earlier.execution.ref.executionId);

      discovered.length = 0;
      commitProjection(exhausted);
      reconciler.wake();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(discovered).toContain(exhausted.execution.ref.executionId);
      expect(advanceIdleCleanup).not.toHaveBeenCalled();
    } finally {
      await reconciler.stop();
      discovery.mockRestore();
      db.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('advances only the pending resident without reading poisoned completed history', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-execution-pending-selection-'));
    ensureLayout(dataRoot);
    const db = openCoreDb(dataRoot);
    applyMigrations(db);
    const admitted = await openAdmittedTestNanoHost(db);
    const nanoHostPath = join(dataRoot, 'server/extensions/nanohost/state.sqlite');
    mkdirSync(dirname(nanoHostPath), { recursive: true });
    const writer = new Database(nanoHostPath);
    const owner = { sqlite: writer };
    const snapshot = admitted.value.owner.readSnapshot;
    function read<Value>(query: (sqlite: Database.Database) => Value) {
      return { state: 'ready' as const, value: query(writer) };
    }
    const advanceIdleCleanup = vi.fn(async () => {});
    const reconciler = new ExecutionReconciler({
      nanoHost: snapshot,
      advanceIdleCleanup,
    });
    const sessionAuthority = createNanoHostTransportSessionAuthority();
    const dispatch = createNanoHostSessionDispatch({ coreDb: db, sessionAuthority });
    const connected = Promise.withResolvers<object>();
    const server = createHttp2Server((request, response) => {
      connected.resolve(readNanoHostPhysicalConnectionContext(request)!);
      response.writeHead(204).end();
    });
    let physicalConnection: object | undefined;
    let client: ReturnType<typeof connectHttp2> | undefined;
    try {
      writer.pragma('foreign_keys = ON');
      const ownerUserId = ensureLocalUser(db);
      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({ coreDb: db, ownerUserId, workspaceId: DEMO_WORKSPACE_ID });
      const { manifest } = createTestAgentSetup();
      const createdAt = new Date().toISOString();
      const requestId = testEntityId('tu', 'pending_selection_request').slice(3);
      const text = 'Keep only current resident cleanup eligible for selection.';
      const entry = await createTestQueueEntry(db, {
        backendId: 'nanohost',
        queueEntryId: 'queue:pending-selection',
        requestId,
        requestedAgentId: manifest.id,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: DEMO_THREAD_ID,
        turnId: testEntityId('tu', 'pending_selection'),
        text,
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      const scope = {
        workspaceId: entry.workspaceId,
        threadId: entry.threadId,
        actorId: ownerUserId,
      };
      await store.createTurn(
        entry.workspaceId,
        entry.threadId,
        text,
        entry.triggerActor,
        undefined,
        {
          turnId: entry.turnId,
          status: 'pending',
          agentId: manifest.id,
          executorKind: 'worker',
          commandReceipt: {
            key: commandRequestKey('turn.start', requestId, scope),
            command: 'turn.start',
            requestId,
            scope,
            inputHash: commandInputHash({
              queueEntryId: entry.queueEntryId,
              turnInput: text,
            }),
            responseKind: 'turn',
            createdAt,
            expiresAt: commandRequestExpiresAt(createdAt),
          },
        }
      );
      const attemptId = testEntityId('attempt', 'pending_selection');
      const launchId = testEntityId('launch', 'pending_selection');
      const packageSnapshotId = 'aepsnap_pending_selection';
      const sandboxBindingRef = 'sandbox-binding:pending-selection';
      const prepared = recordTestExecutionAttempt(db, {
        entry,
        attemptId,
        launchId,
        inputRef: packageSnapshotId,
        bindingRef: sandboxBindingRef,
        sessionCompatibilityKey: 'pending-selection',
        now: () => createdAt,
        operationId: 'pending-selection-submit',
      });
      await store.updateTurn(entry.turnId, { status: 'running' });
      const originalTurn = await store.completeTurn(entry.turnId, {
        status: 'completed',
        completedAt: createdAt,
      });
      const attempt = sandboxFixture(db.sqlite.name)('closeAttempt', {
        dataRoot: db.dataRoot,
        attemptId,
        fence: {
          correlation: schedulerExecutionCorrelation(prepared),
          fenceRef: 'fence:pending-selection',
          proof: {
            terminalHandoff: true,
            output: true,
            evidence: true,
            outsideWorkspaceCollection: true,
            integrationDrain: true,
            routesRevoked: true,
          },
        },
      });
      const originPhysicalEpoch = 'hepoch_019af584-eeee-7abc-8123-456789abcdef';
      const imageDigest = `sha256:${'a'.repeat(64)}`;
      const target = {
        targetId: 'pending-selection-target',
        identityId: 'pending-selection-owner',
        deploymentId: 'pending-selection-deployment',
      };
      const { connectionGeneration } = sandboxFixture(writer.name)('allocateTarget', {
        ...target,
        observedAt: createdAt,
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing discovery fixture address.');
      client = connectHttp2(`http://127.0.0.1:${address.port}`);
      client.request({ ':method': 'POST', ':path': '/' }).end();
      physicalConnection = await connected.promise;
      sessionAuthority.admit({
        connectionGeneration,
        identityId: target.identityId,
        physicalConnection,
      });
      const unused = async (): Promise<never> => {
        throw new Error('Unexpected transport route in the discovery fixture.');
      };
      const nativeStorage: AdmittedNanoHostTransportStorage = {
        owner: {
          readSnapshot: snapshot,
          // S5-INGRESS-SEAL: use the admission owner's real decision in the transport double.
          readIngressSealed: async (incarnationId) =>
            read((sqlite) => isRc2SandboxIngressSealed({ sqlite }, incarnationId)),
          transport: unused,
          harnessLifecycle: unused,
          prepareRuntimeTarget: async (input, occurrenceId) =>
            read((sqlite) => prepareNanoHostRuntimeTargetTransition(sqlite, input, occurrenceId)),
          async transitionRuntimeTarget(_kernel, original) {
            expect(original.retirement).toBeNull();
            expect(original.input.kind).toBe('ready');
            return {
              state: 'ready',
              value: sandboxFixture(writer.name)('target', original.input),
            };
          },
        },
        kernel: {
          reserveHolderIntent: unused,
          fenceNanoHostEpoch: unused,
          inspectNanoHostEpochFence: unused,
        },
      };
      await dispatch.readiness!(
        physicalConnection,
        Buffer.from(
          JSON.stringify({
            physicalEpoch: originPhysicalEpoch,
            receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
            freshEmpty: true,
            predecessorFenced: true,
            ready: true,
            hostSequence: 1,
            liveSandboxes: [],
            liveMounts: [],
          })
        ),
        { ...target, coreDb: db, nativeStorage }
      );
      const sandboxCompatibilityKey = 'b'.repeat(64);
      const incarnationId = testEntityId('sbxi', 'discovery');
      const sandboxId = nanoHostSandboxId(incarnationId);
      const identity = {
        launchId,
        backendKind: 'openshell' as const,
        backendSessionId: nanoHostBackendSessionId(incarnationId, packageSnapshotId),
        deploymentId: target.deploymentId,
        packageSnapshotId,
        runtimeTargetId: target.targetId,
        stagingDirectoryRef: `server/runtime/worker-backend-sessions/${packageSnapshotId}`,
        transientProviderInstanceId: null,
      };
      const authored = {
        authoredArtifactId: testEntityId('ar', 'discovery-image'),
        authoredArtifactVersion: 1 as const,
        authoredContentDigest: commandInputHash({ imageDigest }),
        inputDigest: commandInputHash({ imageDigest }),
      };
      writer
        .transaction(() => {
          insertWorkerImageSettlementInTransaction(owner, {
            ...authored,
            requestId: 'd'.repeat(64),
            operation: 'image.acquire',
            outcome: { kind: 'success', imageDigest },
          });
          admitWorkerImageEnvironment(owner, authored, {
            imageDigest,
            defaultsDigest: commandInputHash({}),
            values: {},
          });
        })
        .immediate();
      const runtimeInput = {
        adapterId: 'codex',
        adapterVersion: 'fixture',
        harnessBindingRef: 'harness-binding:pending-selection',
        harnessCompatibilityKey: 'f'.repeat(64),
        harnessInstanceId: 'harness:pending-selection',
        imageDigest,
        originPhysicalEpoch,
        runtimeTargetId: identity.runtimeTargetId,
        sandboxBindingRef,
        sandboxCompatibilityKey,
        sandboxIntegrationBindingRef: 'integration-binding:pending-selection',
        sandboxRuntimeId: incarnationId,
        timestamp: createdAt,
      };
      sandboxFixture(writer.name)('harness', {
        runtime: runtimeInput,
        volume: {
          workspaceId: entry.workspaceId,
          threadId: entry.threadId,
          responsibleUserId: FIXTURE_LOCAL_USER_ID,
          launchId,
          layout: {
            family: 'fixture',
            version: '1',
            uid: 1000,
            gid: 1000,
            workingDirectory: '/workspace',
            platform: { architecture: 'amd64', os: 'linux' },
            targets: [{ target: '/workspace' }],
          },
        },
      });
      writer
        .transaction(() => {
          createNanoHostHarnessRuntime(owner, runtimeInput);
          const storage = writer
            .prepare(
              'SELECT storage_ref AS storageRef, attachment_generation AS attachmentGeneration FROM worker_storage_bindings WHERE current_sandbox_binding_ref = ?'
            )
            .get(sandboxBindingRef) as { storageRef: string; attachmentGeneration: number };
          const originalPlacement = JSON.stringify({
            schemaVersion: 1,
            dbGeneration: 1,
            sandboxId,
            incarnationId,
            attachment: {
              kind: 'attached',
              volumeId: storage.storageRef,
              volumeGeneration: storage.attachmentGeneration,
              storageRef: storage.storageRef,
              attachmentGeneration: storage.attachmentGeneration,
            },
            hostId: target.identityId,
            hostStoreId: TEST_CREATE_RECEIPT_STORE_ID,
            deploymentId: target.deploymentId,
            targetId: target.targetId,
            originalEpoch: originPhysicalEpoch,
          });
          // The fixture begins with an original backend session emitted by materialization.
          // Its subsequent selection reads the actual admitted record through the owner codec.
          writer
            .prepare(`INSERT INTO worker_backend_sessions (
          attempt_id, workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
          backend_kind, deployment_id, backend_version, backend_session_id, runtime_target_id,
          origin_physical_epoch, backend_lineage_json, original_placement_json, sandbox_binding_ref, staging_directory_ref,
          workspace_handoff_state, state, created_at, updated_at
        ) VALUES (
          @attemptId, @workspaceId, @threadId, @turnId, @launchId, @packageSnapshotId,
          @backendKind, @deploymentId, 'fixture', @backendSessionId, @runtimeTargetId,
          @originPhysicalEpoch, @backendLineage, @originalPlacement, @sandboxBindingRef, @stagingDirectoryRef,
          'complete', 'cleanup-pending', @createdAt, @createdAt
        )`)
            .run({
              ...identity,
              attemptId,
              workspaceId: entry.workspaceId,
              threadId: entry.threadId,
              turnId: entry.turnId,
              originPhysicalEpoch,
              backendLineage: JSON.stringify({ imageRef: imageDigest }),
              originalPlacement,
              sandboxBindingRef,
              createdAt,
            });
        })
        .immediate();
      writer
        .transaction(() => {
          drainNanoHostSandboxAdmission(owner, { sandboxBindingRef, originPhysicalEpoch });
        })
        .immediate();
      expect(
        read((sqlite) => readWorkerImageSettlement({ sqlite }, 'd'.repeat(64))).value
      ).toMatchObject({ outcome: { kind: 'success', imageDigest } });

      const reader = createExecutionStepJournalReader(db, { kind: 'server' });
      const buildIntent = (operation: 'bridge.close' | 'sandbox.delete', index: number) => {
        const request = createNanoHostEffectRequest(
          { ...identity, attemptId },
          attemptId,
          operation,
          { sandboxId }
        );
        const requestId = request.requestId!;
        const draft = discoveryIntent(index);
        const execution = {
          owner: { kind: 'server' as const },
          executionId: `idle-cleanup:${requestId}`,
        };
        const intent: ExecutionJournalIntent = {
          ...draft,
          execution: { ...draft.execution, ref: execution, workId: requestId },
          stepId: `effect:${requestId}`,
          carriage: { operation, requestId, sequence: null, bindingRef: sandboxBindingRef },
          control: {
            ...draft.control,
            workId: requestId,
            operationId: requestId,
            attemptId,
            invocationId: `effect:${requestId}`,
            actor: entry.triggerActor,
            target: {
              backendKind: identity.backendKind,
              targetId: identity.runtimeTargetId,
              allocationRef: sandboxBindingRef,
            },
            authorityRefs: [sandboxBindingRef],
            physicalFenceRefs: [originPhysicalEpoch],
            deadlineUnixNano: draft.span.startTimeUnixNano + 300_000_000_000n,
          },
        };
        return { intent, requestId, ref: { execution, stepId: intent.stepId } };
      };
      const bridge = buildIntent('bridge.close', 1000);
      expect(requireSchedulerExecutionAttempt(db, attemptId)).toEqual(attempt);
      expect(await snapshot('nanohost.backend-session', { attemptId })).toMatchObject({
        state: 'ready',
        value: { ...identity, attemptId, originPhysicalEpoch },
      });
      expect(
        read((sqlite) => {
          const row = sqlite
            .prepare(
              `SELECT sandbox_binding_ref AS binding, origin_physical_epoch AS origin,
                 runtime_target_id AS target, drain_state AS drain,
                 lifecycle_state = 'open' AND health_state = 'ready' AND cleanup_state = 'clean'
                 AND drain_state = 'draining' AND NOT EXISTS (
                   SELECT 1 FROM harness_instance_records h
                   WHERE h.sandbox_runtime_id = s.sandbox_runtime_id AND
                     (h.drain_state <> 'draining' OR h.lifecycle_state <> 'failed')
                 ) AS refusalDrained
               FROM sandbox_runtime_records s WHERE sandbox_binding_ref = ?`
            )
            .get(sandboxBindingRef) as
            | {
                binding: string;
                origin: string;
                target: string;
                drain: string;
                refusalDrained: number;
              }
            | undefined;
          return row ? { ...row, refusalDrained: Boolean(row.refusalDrained) } : null;
        })
      ).toEqual({
        state: 'ready',
        value: {
          binding: sandboxBindingRef,
          origin: originPhysicalEpoch,
          target: identity.runtimeTargetId,
          drain: 'draining',
          refusalDrained: true,
        },
      });
      sandboxFixture(db.sqlite.name)('intent', {
        dataRoot: db.dataRoot,
        intent: bridge.intent,
        witness: executionJournalProcessWitness(),
      });
      sandboxFixture(db.sqlite.name)('settleIdle', {
        dataRoot: db.dataRoot,
        intent: bridge.intent,
        witness: executionJournalProcessWitness(),
        fingerprint: commandInputHash({ sandboxId, state: 'closed' }),
      });
      const root = await reader.readExecution(bridge.ref.execution);
      const completed = await reader.readInvocation(bridge.ref);
      expect(root.phase).toBe('closed');
      expect(completed.state).toBe('completed');
      expect(
        (await reader.readLinkedInspections(bridge.ref)).some(
          ({ inspection }) =>
            inspection.state === 'completed' && inspection.control.kind === 'consume-receipt'
        )
      ).toBe(true);
      const anchor = await snapshot('nanohost.backend-session', { attemptId });
      if (anchor.state !== 'ready' || !anchor.value)
        throw new Error('Missing admitted backend session.');
      expect(hasIdleCleanupExecution(db, anchor.value, null)).toBe(true);

      // Disallow only the original delete intent before any delete execution can be journaled.
      db.sqlite.exec(`CREATE TRIGGER reject_discovery_delete_intent
        BEFORE INSERT ON control_execution_steps
        WHEN json_extract(NEW.invocation_json, '$.carriage.operation') = 'sandbox.delete'
        BEGIN SELECT RAISE(ABORT, 'injected discovery pre-delete cut'); END`);
      const deletion = buildIntent('sandbox.delete', 1001);
      expect(() =>
        sandboxFixture(db.sqlite.name)('intent', {
          dataRoot: db.dataRoot,
          intent: deletion.intent,
          witness: executionJournalProcessWitness(),
        })
      ).toThrow('injected discovery pre-delete cut');
      db.sqlite.exec('DROP TRIGGER reject_discovery_delete_intent');

      // Journal primitives model retired storage history only, never accepted Native authority.
      const historical = [];
      for (let index = 1; index <= 160; index += 1) {
        const intent = discoveryIntent(index);
        const original = sandboxFixture(db.sqlite.name)('intent', {
          dataRoot: db.dataRoot,
          intent: intent,
        });
        const historicalRoot = await reader.readExecution(original.ref.execution);
        sandboxFixture(db.sqlite.name)('settleStep', {
          dataRoot: db.dataRoot,
          input: {
            ref: original.ref,
            expectedExecutionRevision: historicalRoot.revision,
            state: 'completed',
            outputRefs: [],
            span: {
              ...intent.span,
              endTimeUnixNano: intent.span.startTimeUnixNano + 1n,
              status: { code: 'OK' },
            },
            nextPhase: 'closed',
            terminalCause: null,
            exclusionRefs: [],
          },
        });
        historical.push(original.ref);
      }
      const poisoned = historical[0]!;
      // A missing original is unreadable without disabling immutable-outcome or JSON guards.
      const missing = db.sqlite
        .prepare('DELETE FROM control_execution_steps WHERE execution_id = ? AND step_id = ?')
        .run(poisoned.execution.executionId, poisoned.stepId);
      expect(missing.changes).toBe(1);
      await expect(reader.readInvocation(poisoned)).rejects.toThrow();
      expect((await reader.readExecution(poisoned.execution)).phase).toBe('closed');

      // DX Global Dispatch and Physical Receipt Consumption: select current draining work only.
      await expect(reconciler.runOnce()).resolves.toBeUndefined();
      expect(advanceIdleCleanup).toHaveBeenCalledExactlyOnceWith({
        attemptId,
        candidate: { ref: bridge.ref, revision: root.revision },
        identity,
        action: 'delete',
        originPhysicalEpoch,
        sandboxBindingRef,
      });
      expect(await reader.readInvocation(bridge.ref)).toEqual(completed);
      expect(hasIdleCleanupExecution(db, anchor.value, null)).toBe(true);
      expect(store.getTurnById(entry.turnId)).toEqual(originalTurn);
      expect(requireSchedulerExecutionAttempt(db, attemptId)).toEqual(attempt);
    } finally {
      await reconciler.stop();
      if (physicalConnection) await sessionAuthority.closePhysicalConnection(physicalConnection);
      client?.destroy();
      if (server.listening) {
        const closed = once(server, 'close');
        server.close();
        await closed;
      }
      await shutdownControlStoreWorkerClient();
      writer.close();
      db.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
