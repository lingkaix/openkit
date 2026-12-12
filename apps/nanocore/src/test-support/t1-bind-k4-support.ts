import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker as NativeWorker } from 'node:worker_threads';
import { deriveEntityId } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import {
  createStructuredWorkerDelegationRequest,
  serializeStructuredWorkerDelegationRequest,
} from '../internal-agents/delegation.js';
import { commandRequestExpiresAt, commandRequestKey, type FsStore } from '../lib/store.js';
import { createGoalDomainPolicyService } from '../policy/goal-domains.js';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import { ProviderRegistry } from '../providers/registry.js';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import { executeGoalOperation } from '../runtime/goal-owner.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import { getWorkerBackendSession } from '../runtime/worker-backend-session-records.js';
import type { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { applyControlAdmission } from '../storage/control-store-admission.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { type CoreDb, openWorkspaceDb, openWorkspaceReadDb } from '../storage/db.js';
import {
  readDurableOriginalCommitByKey,
  readDurableOriginalCommitByRequestId,
} from '../storage/lifecycle-commit-p03.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import type { SandboxTurnAdmission } from '../storage/sandbox-turn-admission-codecs.js';
import { workspaceThreadAgentScopes } from '../storage/schema/work-product.js';
import { stopWorkspaceAgent } from '../storage/workspace-agent-transitions.js';
import { readWorkspaceQueueInput } from '../storage/workspace-queue-inputs.js';
import {
  beginWorkspaceTaskStop,
  captureTaskWorkspaceObligations,
  readWorkspaceTasks,
} from '../storage/workspace-task-native.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  readStoppedTestNanoHost,
} from './admitted-nanohost.js';
import { createTestAgentSetup, createTestGatewayConfig } from './agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from './demo-store.js';
import { testEntityId } from './entity-ids.js';
import { testGoalDomainProposal } from './goal-domain.js';
import { ensureLocalUser } from './local-user.js';
import { admitTestNativeEnvironmentForRoot } from './native-environment.js';
import { createNativeTaskAdmissionFixture } from './native-task-admission.js';
import { createTestQueueEntry } from './scheduler-admissions.js';
import { withStockNanoHostStopPeer } from './stock-nanohost-peer.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from './store.js';
import {
  readT1CrashAttempt,
  readT1CrashHistory,
  readT1CrashMember,
  readT1CrashWorkspaceCut,
} from './t1-crash-member.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';

export interface SavedBindCrashHostState {
  readonly integrationBindingRef: string | undefined;
  readonly bindings: ReadonlyArray<
    readonly [
      string,
      ReadonlyArray<
        readonly [string, { state: string; turnId: string | null; nativeHandleReady: boolean }]
      >,
    ]
  >;
}

export interface SavedT1BindCrashCut {
  readonly pid: number;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly agentSessionId: string;
  readonly firstTurnId: string;
  readonly firstAttemptId: string;
  readonly turnId: string;
  readonly attemptId: string;
  readonly participantId: string;
  readonly incarnationId: string;
  readonly reservation: SandboxTurnAdmission;
  readonly host: SavedBindCrashHostState;
}

async function publishWorkerAdmission(
  store: FsStore,
  entry: ReturnType<typeof createSchedulerAdmissionEntry>,
  command: 'turn.start' | 'task.start' = 'turn.start',
  goalTaskScope?: true
) {
  const dataRoot = store.getDataRoot();
  if (!dataRoot) throw new Error('Missing fixture dataRoot.');
  const turnInput = readWorkspaceQueueInput(dataRoot, entry, entry.inputRef)?.text;
  if (turnInput === undefined) throw new Error('Missing Workspace queue input.');
  const createdAt = new Date().toISOString();
  const actorId =
    entry.triggerActor.kind === 'user'
      ? entry.triggerActor.id
      : entry.triggerActor.responsibleUserId!;
  const scope = { workspaceId: entry.workspaceId, threadId: entry.threadId, actorId };
  return await store.createTurn(
    entry.workspaceId,
    entry.threadId,
    turnInput,
    entry.triggerActor,
    undefined,
    {
      turnId: entry.turnId,
      status: 'pending',
      agentId: entry.requestedAgentId,
      executorKind: 'worker',
      ...(goalTaskScope ? { goalTaskScope } : {}),
      commandReceipt: {
        key: commandRequestKey(command, entry.requestId!, scope),
        command,
        requestId: entry.requestId!,
        scope,
        inputHash:
          command === 'task.start'
            ? commandInputHash({ input: turnInput })
            : commandInputHash({ queueEntryId: entry.queueEntryId, turnInput }),
        responseKind: 'turn',
        createdAt,
        expiresAt: commandRequestExpiresAt(createdAt),
      },
    }
  );
}

function runtimeConfigForSingleSlot(coreDb: CoreDb, maxActiveTurnsPerSandbox = 1) {
  const manifest = createTestAgentSetup({
    imageRef: `sha256:${'a'.repeat(64)}`,
    requiredCapabilities: ['trusted-worker-inference-relay'],
  }).manifest;
  const base = loadRuntimeConfig(coreDb.dataRoot);
  return {
    manifest,
    readRuntimeConfig: () =>
      createInMemoryRuntimeConfigSnapshot({
        ...base,
        dataRoot: coreDb.dataRoot,
        openKitConfig: {
          ...base.openKitConfig,
          ...(base.openKitConfig.nanohost
            ? { nanohost: { ...base.openKitConfig.nanohost, maxActiveTurnsPerSandbox } }
            : {}),
        },
        agentManifests: [manifest],
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'T1 witness provider',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      }),
  };
}

/** Stages Turn 1 completion and holds Turn 2 right after Native BIND and before Workspace T1. */
export async function stageT1BindCrashSubprocess(root: string): Promise<never> {
  const coreDb = createTestCoreDb(root);
  const ownerUserId = ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot: root });
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: DEMO_WORKSPACE_ID, ownerUserId });
  const { manifest, readRuntimeConfig } = runtimeConfigForSingleSlot(coreDb, 1);
  await admitTestNativeEnvironmentForRoot(coreDb, manifest);
  const native = await createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig });

  const makeEntry = async (seed: string) => {
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:c4:${seed}`,
      requestId: testEntityId('tu', `c4-req-${seed}`).slice(3),
      requestedAgentId: manifest.id,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      turnId: testEntityId('tu', `c4-turn-${seed}`),
      text: `Execute ${seed} step.`,
      triggerActor: { kind: 'user', id: ownerUserId },
    });
    await publishWorkerAdmission(store, entry, 'turn.start');
    return entry;
  };

  const agentSessionId = testEntityId('as', 'c4-warm-session');
  const firstAttemptId = testEntityId('attempt', 'c4-first-attempt');
  const firstEntry = await makeEntry('first');
  const first = await native.admitTurn(firstEntry, {
    attemptId: firstAttemptId,
    agentSessionId,
    candidateAgentSessionId: agentSessionId,
  });
  await first.complete();

  const secondEntry = await makeEntry('second-bind');
  const secondAttemptId = testEntityId('attempt', 'c4-second-bind-attempt');
  const offered = Promise.withResolvers<SandboxTurnAdmission>();
  const post = NativeWorker.prototype.postMessage;
  vi.spyOn(NativeWorker.prototype, 'postMessage').mockImplementation(function (
    this: NativeWorker,
    ...args: Parameters<NativeWorker['postMessage']>
  ) {
    const frame = args[0] as {
      operation?: string;
      input?: { kind?: string; reservation?: SandboxTurnAdmission };
    };
    if (
      frame?.operation === 'journal' &&
      frame.input?.kind === 'admit-sandbox-turn' &&
      frame.input.reservation?.turnId === secondEntry.turnId
    ) {
      offered.resolve(frame.input.reservation);
      return;
    }
    return Reflect.apply(post, this, args);
  });

  const pendingSecond = native.admitTurn(secondEntry, {
    attemptId: secondAttemptId,
    agentSessionId,
    candidateAgentSessionId: testEntityId('as', 'c4-second-unused-candidate'),
  });
  void pendingSecond.catch(() => undefined);

  const reservation = await offered.promise;
  expect(reservation.kind).toBe('bind');
  const member = readAdmittedTestNanoHost(coreDb, (sqlite) =>
    sqlite
      .prepare(
        `SELECT p.participant_id AS participantId, p.sandbox_incarnation AS incarnationId,
                p.state AS state, p.attempt_id AS attemptId, p.run_occurrence_id AS runOccurrenceId,
                h.operation_state AS slot
           FROM sandbox_participants p
           JOIN harness_instance_records h ON h.harness_instance_id = p.harness_instance_id
          WHERE p.attempt_id = ?`
      )
      .get(secondAttemptId)
  ) as
    | {
        participantId: string;
        incarnationId: string;
        state: string;
        attemptId: string;
        runOccurrenceId: string;
        slot: string;
      }
    | undefined;
  expect(member).toMatchObject({
    state: 'claimed',
    attemptId: secondAttemptId,
    runOccurrenceId: secondAttemptId,
  });
  expect(['idle', 'settled']).toContain(member!.slot);
  expect(readT1CrashWorkspaceCut(root, secondEntry)).toEqual({
    status: 'Queued',
    receipt: null,
  });

  const saved: SavedT1BindCrashCut = {
    pid: process.pid,
    workspaceId: DEMO_WORKSPACE_ID,
    threadId: DEMO_THREAD_ID,
    agentSessionId,
    firstTurnId: firstEntry.turnId,
    firstAttemptId,
    turnId: secondEntry.turnId,
    attemptId: secondAttemptId,
    participantId: member!.participantId,
    incarnationId: member!.incarnationId,
    reservation,
    host: {
      integrationBindingRef: native.outside.integrationBindingRef,
      bindings: Array.from(native.outside.bindings.entries()).map(([k, inner]) => [
        k,
        Array.from(inner.entries()),
      ]),
    },
  };
  const marker = join(root, 't1-bind-crash-cut.json');
  writeFileSync(`${marker}.tmp`, JSON.stringify(saved));
  renameSync(`${marker}.tmp`, marker);
  return await new Promise<never>(() => {});
}

/** Reads stopped Core, Native and Workspace facts for the C4 pre-T1 BIND crash cut. */
export function readC4StoppedFacts(root: string, saved: SavedT1BindCrashCut) {
  const attempt = readT1CrashAttempt(root, saved.attemptId);
  let launchRejected = false;
  try {
    readT1CrashAttempt(root, saved.attemptId, 'runtime.launch');
  } catch {
    launchRejected = true;
  }
  const history = readT1CrashHistory(root, saved);
  const native = readStoppedTestNanoHost({ dataRoot: root }, (sqlite) => ({
    participant: sqlite
      .prepare(
        `SELECT p.participant_id AS participantId, p.state AS state,
                p.attempt_id AS attemptId, p.run_occurrence_id AS runOccurrenceId,
                p.turn_id AS turnId, h.operation_state AS slot, h.operation_id AS operationId,
                s.lifecycle_state AS sandboxState, s.drain_state AS sandboxDrainState
           FROM sandbox_participants p
           JOIN harness_instance_records h ON h.harness_instance_id = p.harness_instance_id
           JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = p.sandbox_incarnation
          WHERE p.participant_id = ?`
      )
      .get(saved.participantId) as
      | {
          participantId: string;
          state: string;
          attemptId: string;
          runOccurrenceId: string;
          turnId: string;
          slot: string;
          operationId: string | null;
          sandboxState: string;
          sandboxDrainState: string;
        }
      | undefined,
    bindSession: getWorkerBackendSession({ sqlite }, saved.attemptId),
    bindReceipt: readDurableOriginalCommitByKey(
      sqlite,
      `participant-bind:${saved.participantId}:${saved.attemptId}`
    ),
    j2Cover: readDurableOriginalCommitByKey(sqlite, `participant-close:${saved.participantId}:J2`),
    neverSent: readDurableOriginalCommitByKey(
      sqlite,
      `participant-never-sent:${saved.reservation.operationId}`
    ),
  }));
  return { attempt, launchRejected, history, native };
}

/** Reopens the booted root and verifies Turn 3 adopts and warm-reuses the original Claimed process via BIND at N=1. */
export async function verifyC4PostBootWarmReuse(root: string, saved: SavedT1BindCrashCut) {
  const coreDb = createTestCoreDb(root);
  const store = createTestStore({ dataRoot: root });
  const ownerUserId = ensureLocalUser(coreDb);
  const { manifest, readRuntimeConfig } = runtimeConfigForSingleSlot(coreDb, 1);
  const outside = {
    bindings: new Map(
      saved.host.bindings.map(([k, entries]) => [
        k,
        new Map(entries.map(([ek, ev]) => [ek, { ...ev }])),
      ])
    ),
    integrationBindingRef: saved.host.integrationBindingRef,
    transcripts: new Map(),
    effects: [],
    peerFaults: {
      failedFinal: false,
      failFileExport: false,
      closeRefusal: undefined,
      failSandboxDelete: false,
      failedExportPaths: [],
    },
  };
  // P1 fences placement at boot. Reconnect the surviving Host and report its nonempty inventory before D4.
  const { value: storage } = await openAdmittedTestNanoHost(coreDb);
  const { member, target } = readAdmittedTestNanoHost(coreDb, (sqlite) => {
    const session = getWorkerBackendSession({ sqlite }, saved.attemptId);
    return {
      member: readT1CrashMember(sqlite, saved.attemptId),
      target: session && getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId),
    };
  });
  if (!target?.physicalEpoch || !member.storageRef) throw new Error('Missing C4 Host inventory.');
  const allocated = await transitionAdmittedNanoHostRuntimeTarget(storage, {
    kind: 'allocate',
    targetId: target.targetId,
    identityId: target.identityId,
    deploymentId: target.deploymentId,
    observedAt: new Date().toISOString(),
  });
  if (allocated.state !== 'ready' || !allocated.value) throw new Error('C4 reconnect failed.');
  await withStockNanoHostStopPeer(
    coreDb,
    { ...allocated.value, physicalEpoch: target.physicalEpoch },
    async () => {},
    { sandboxId: member.sandboxId, liveMounts: [member.storageRef], slotCount: 1 }
  );
  const restarted = await createNativeTaskAdmissionFixture(
    coreDb,
    store,
    { adoptionPoll: 'exact', readRuntimeConfig },
    outside
  );
  try {
    const entry3 = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'queue:c4:third-warm-reuse',
      requestId: testEntityId('tu', 'c4-req-third').slice(3),
      requestedAgentId: manifest.id,
      workspaceId: saved.workspaceId,
      threadId: saved.threadId,
      turnId: testEntityId('tu', 'c4-turn-third'),
      text: 'Execute post-boot warm reuse step.',
      triggerActor: { kind: 'user', id: ownerUserId },
    });
    await publishWorkerAdmission(store, entry3, 'turn.start');
    const thirdAttemptId = testEntityId('attempt', 'c4-third-warm-attempt');
    const third = await restarted.admitTurn(entry3, {
      attemptId: thirdAttemptId,
      agentSessionId: saved.agentSessionId,
      candidateAgentSessionId: testEntityId('as', 'c4-third-unused-candidate'),
    });
    const thirdBind = readAdmittedTestNanoHost(coreDb, (sqlite) => ({
      bindReceipt: readDurableOriginalCommitByKey(
        sqlite,
        `participant-bind:${saved.participantId}:${thirdAttemptId}`
      ),
      member: sqlite
        .prepare(
          `SELECT participant_id AS participantId, sandbox_incarnation AS incarnationId,
                  state, run_occurrence_id AS runOccurrenceId
             FROM sandbox_participants WHERE participant_id = ?`
        )
        .get(saved.participantId),
    }));
    await third.complete();
    return {
      turnStatus: store.getTurnById(entry3.turnId).status,
      creates: restarted.effects.filter((e) => e.kind === 'sandbox.create').length,
      deletes: restarted.effects.filter((e) => e.kind === 'sandbox.delete').length,
      adoptionPolls: restarted.adoptionCarriages.length,
      thirdAttemptId,
      thirdBind,
    };
  } finally {
    await restarted.restore();
    await getControlStoreWorkerClient().shutdown?.();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
  }
}

/**
 * End-to-end C5 scenario through Goal Gate, T4 (Waiting), T5 (Queued), distinct Native T1 binding,
 * and K4 (Blocked -> Stopping) refusal at the joined Native producer boundary.
 */
export async function runC5EndToEndGateT5K4Witness(root: string) {
  const coreDb = createTestCoreDb(root);
  const userId = ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot: root });
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: DEMO_WORKSPACE_ID, ownerUserId: userId });
  const db = openWorkspaceDb(root, DEMO_WORKSPACE_ID);
  mkdirSync(join(root, 'config'), { recursive: true });
  writeFileSync(join(root, 'config/server.jsonc'), JSON.stringify({ schemaVersion: 1 }));
  const { manifest, readRuntimeConfig } = runtimeConfigForSingleSlot(coreDb, 4);
  await admitTestNativeEnvironmentForRoot(coreDb, manifest);
  const manager = createRuntimeConfigManager({
    dataRoot: root,
    initialSnapshot: readRuntimeConfig(),
  });
  const files = new RuntimeConfigFileService({
    dataRoot: root,
    userId,
    workspaceIds: [DEMO_WORKSPACE_ID],
    runtimeConfigManager: manager,
    readRuntimeConfigStatus: () => manager.status(),
  });
  const domains = createGoalDomainPolicyService({
    coreDb,
    store,
    repositoryWorkspaceDb: () => db,
    files,
    currentPolicy: () => manager.current().openKitConfig.policy?.mediation,
    reload: async () => await manager.reload({ mode: 'safe', dryRun: false }),
  });
  const services = {
    coreDb,
    goalDomain: {
      forActor: () => domains,
      currentRevision: () =>
        policyDigest(manager.current().openKitConfig.policy?.mediation ?? EMPTY_POLICY_DOCUMENT),
    },
  };
  const actor = { kind: 'local' as const, userId };
  const human = { actor };
  const native = await createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig });

  try {
    const goal = (
      await executeGoalOperation(
        'goal.create',
        {
          workspaceId: DEMO_WORKSPACE_ID,
          requestId: randomUUID(),
          intent: 'Verify Gate T5 and K4',
        },
        human,
        store,
        db,
        services
      )
    ).goal!;
    const scope = { workspaceId: DEMO_WORKSPACE_ID, threadId: goal.threadId, goalId: goal.goalId };
    const coordinator = await store.createTurn(
      DEMO_WORKSPACE_ID,
      goal.threadId,
      'Coordinate Gate/T5/K4',
      { kind: 'user', id: userId },
      null,
      { executorKind: 'coordinator', agentId: 'goal-coordinator' }
    );
    const coordinatorCtx = { actor, coordinatorTurnId: coordinator.id };
    const cardA = (
      await executeGoalOperation(
        'goal.card.create',
        { ...scope, requestId: randomUUID(), description: 'Card A: Gate -> T5 -> T1', priority: 1 },
        human,
        store,
        db,
        services
      )
    ).cards[0]!;
    const afterCardB = await executeGoalOperation(
      'goal.card.create',
      {
        ...scope,
        requestId: randomUUID(),
        description: 'Card B: Gate -> T5 -> K4 refusal',
        priority: 2,
      },
      human,
      store,
      db,
      services
    );
    const cardB = afterCardB.cards.find((c) => c.cardId !== cardA.cardId)!;
    const afterCardC = await executeGoalOperation(
      'goal.card.create',
      {
        ...scope,
        requestId: randomUUID(),
        description: 'Card C: Pending Goal Gate blocks post-T5 T1',
        priority: 3,
      },
      human,
      store,
      db,
      services
    );
    const cardC = afterCardC.cards.find(
      (c) => c.cardId !== cardA.cardId && c.cardId !== cardB.cardId
    )!;

    const proposePlan = async (expectedRevision: number, note: string) => {
      const proposed = await executeGoalOperation(
        'goal.plan.propose',
        {
          ...scope,
          requestId: randomUUID(),
          expectedRevision,
          goalDomain: {
            ...testGoalDomainProposal(scope.workspaceId, scope.goalId),
            scope: {
              ...testGoalDomainProposal(scope.workspaceId, scope.goalId).scope,
              subjects: [{ kind: 'agent', id: manifest.id }],
            },
          },
          commitment: {
            intentBasis: { revision: 0, intent: goal.intent },
            cards: [
              {
                cardId: cardA.cardId,
                revision: cardA.revision,
                description: cardA.description,
                priority: cardA.priority,
              },
              {
                cardId: cardB.cardId,
                revision: cardB.revision,
                description: cardB.description,
                priority: cardB.priority,
              },
              {
                cardId: cardC.cardId,
                revision: cardC.revision,
                description: cardC.description,
                priority: cardC.priority,
              },
            ],
            permittedAdjustments: note,
            completionEvidence: ['Verified T5 and K4'],
            boundaries: 'Workspace only',
          },
        },
        coordinatorCtx,
        store,
        db,
        services
      );
      return proposed.versions.at(-1)!;
    };

    const approvePlan = async (pendingRequestId: string) => {
      for (const ctx of [human, coordinatorCtx]) {
        await executeGoalOperation(
          'goal.plan.approve',
          {
            ...scope,
            requestId: randomUUID(),
            pendingRequestId,
            decision: 'granted',
          },
          ctx,
          store,
          db,
          services
        );
      }
    };

    const planV1 = await proposePlan(afterCardC.goal!.changeRevision, 'Initial plan');
    await approvePlan(planV1.pendingRequestId);

    const { reporting: _r, ...delegation } = createStructuredWorkerDelegationRequest({
      objective: 'Run bounded Goal Task',
      acceptanceCriteria: ['Complete bounded check'],
      contextRefs: [{ kind: 'workspace', id: DEMO_WORKSPACE_ID }],
      resources: [],
      expectedArtifacts: [],
      constraints: { maxContextTokens: 1000, maxWorkerIterations: 1 },
      verification: [{ kind: 'manual', description: 'Verify receipts' }],
      reviewPolicy: { required: false, reviewers: ['human'], instructions: 'Inspect' },
      escalationConditions: [],
      reviewContext: null,
    });
    const prompt = serializeStructuredWorkerDelegationRequest(delegation);

    const createCardTaskTurn = async (label: string, cardId: string, cardRevision: number) => {
      const reqId = randomUUID();
      const taskThread = await store.createThread(
        DEMO_WORKSPACE_ID,
        `Goal Task ${label}`,
        deriveEntityId('th', ['task', reqId]),
        'conversation',
        { visibility: 'workspace', threadSource: 'worker', parentThreadId: coordinator.threadId }
      );
      const turnId = deriveEntityId('tu', {
        command: 'task.start',
        actorId: userId,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: taskThread.id,
        requestId: reqId,
      });
      db.sqlite.transaction(() =>
        applyControlAdmission(
          db,
          {
            goalTaskCitation: {
              goalId: goal.goalId,
              cardId,
              cardRevision,
              intentRevision: 0,
              planVersionId: planV1.planVersionId,
              withinCurrentIntent: true,
              withinPermittedAdjustments: true,
              rationale: `Dispatch ${label}`,
            },
            threadId: taskThread.id,
          },
          store
        )
      )();
      const createdAt = new Date().toISOString();
      const commandScope = {
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: taskThread.id,
        actorId: userId,
      };
      await store.createTurn(
        DEMO_WORKSPACE_ID,
        taskThread.id,
        prompt,
        { kind: 'user', id: userId },
        undefined,
        {
          turnId,
          status: 'pending',
          agentId: manifest.id,
          executorKind: 'worker',
          goalTaskScope: true,
          commandReceipt: {
            key: commandRequestKey('task.start', reqId, commandScope),
            command: 'task.start',
            requestId: reqId,
            scope: commandScope,
            inputHash: commandInputHash({ input: prompt }),
            responseKind: 'turn',
            createdAt,
            expiresAt: commandRequestExpiresAt(createdAt),
          },
        }
      );
      return { taskThread, turnId, reqId };
    };

    const armA = await createCardTaskTurn('arm-a', cardA.cardId, cardA.revision);
    const armB = await createCardTaskTurn('arm-b', cardB.cardId, cardB.revision);
    const armC = await createCardTaskTurn('arm-c', cardC.cardId, cardC.revision);

    // Commit initial T1 -> T4 (Waiting) on all three arms via the real Storage Worker / FsStore owners.
    for (const arm of [armA, armB, armC]) {
      await store.updateTurn(arm.turnId, { status: 'running' }, { requestedTurnState: 'Running' });
      await store.updateTurn(arm.turnId, { status: 'running' }, { requestedTurnState: 'Waiting' });
    }

    // Arm A: Open a real Pending Gate on the Goal (G2_: Active -> Blocked), approve it (G_1 -> G1_: Blocked -> Active),
    // and transition armA through T5 (Waiting -> Queued) -> full Native reservation + second T1 + Host launch.
    const revBeforeV2 = (await executeGoalOperation('goal.read', scope, human, store, db, services))
      .goal!.changeRevision;
    const planV2 = await proposePlan(revBeforeV2, 'Gate before T5 continuation');
    await approvePlan(planV2.pendingRequestId);

    await store.updateTurn(armA.turnId, { status: 'pending' }, { requestedTurnState: 'Queued' });
    const entryA2 = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'queue:c5:arm-a:2',
      requestId: armA.reqId,
      requestedAgentId: manifest.id,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: armA.taskThread.id,
      turnId: armA.turnId,
      text: prompt,
      triggerActor: { kind: 'user', id: userId },
    });
    const attemptA2 = testEntityId('attempt', 'c5-arm-a-post-t5');
    const sessionA2 = testEntityId('as', 'c5-arm-a-post-t5-session');
    const admittedA2 = await native.admitTurn(entryA2, {
      attemptId: attemptA2,
      agentSessionId: sessionA2,
      candidateAgentSessionId: sessionA2,
    });
    await admittedA2.complete();

    // Arm C: While a real Pending Goal Gate holds Goal == Blocked, post-T5 T1 and Host launch are refused.
    await store.updateTurn(armC.turnId, { status: 'pending' }, { requestedTurnState: 'Queued' });
    const revBeforeV3 = (await executeGoalOperation('goal.read', scope, human, store, db, services))
      .goal!.changeRevision;
    const planV3 = await proposePlan(revBeforeV3, 'Pending Gate blocking Arm C');
    const entryC2 = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'queue:c5:arm-c:2',
      requestId: armC.reqId,
      requestedAgentId: manifest.id,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: armC.taskThread.id,
      turnId: armC.turnId,
      text: prompt,
      triggerActor: { kind: 'user', id: userId },
    });
    const attemptC2 = testEntityId('attempt', 'c5-arm-c-blocked-gate');
    const sessionC2 = testEntityId('as', 'c5-arm-c-blocked-gate-session');
    let armCError: unknown = null;
    try {
      const unexpectedC = await native.admitTurn(entryC2, {
        attemptId: attemptC2,
        agentSessionId: sessionC2,
        candidateAgentSessionId: sessionC2,
      });
      await unexpectedC.cleanup();
    } catch (error) {
      armCError = error;
    }

    // Approve planV3 so Goal returns to Active, isolating Task K4 (Blocked -> Stopping) on Arm B.
    await approvePlan(planV3.pendingRequestId);
    await store.updateTurn(armB.turnId, { status: 'pending' }, { requestedTurnState: 'Queued' });
    const nowIso = new Date().toISOString();
    await native.restore();
    db.sqlite.close();
    await getControlStoreWorkerClient().shutdown();
    const reopenedDb = openWorkspaceDb(root, DEMO_WORKSPACE_ID);
    try {
      reopenedDb.sqlite.transaction(() => {
        const [taskB] = readWorkspaceTasks(
          reopenedDb.sqlite,
          DEMO_WORKSPACE_ID,
          armB.taskThread.id
        );
        expect(taskB?.state).toBe('Active');
        expect(taskB?.parent.kind).toBe('goal');
        const blockedTaskB = {
          ...taskB!,
          state: 'Blocked' as const,
          revision: taskB!.revision + 1,
        };
        drizzle(reopenedDb.sqlite)
          .update(workspaceThreadAgentScopes)
          .set({ taskInstancesJson: JSON.stringify({ [blockedTaskB.taskId]: blockedTaskB }) })
          .where(
            and(
              eq(workspaceThreadAgentScopes.id, armB.taskThread.id),
              eq(workspaceThreadAgentScopes.workspaceId, DEMO_WORKSPACE_ID)
            )
          )
          .run();
        beginWorkspaceTaskStop(reopenedDb.sqlite, blockedTaskB, {
          target: 'Cancelled',
          reason: 'Gate rejected under K4',
          originalKey: 'c5-k4-stop',
          timestamp: nowIso,
          workspaceObligations: captureTaskWorkspaceObligations(reopenedDb.sqlite, blockedTaskB),
        });
        stopWorkspaceAgent(reopenedDb.sqlite, undefined, {
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: armB.taskThread.id,
          scopeKey: blockedTaskB.agentScopeKey,
          reason: 'Gate rejected under K4',
          originalKey: 'c5-k4-stop',
          timestamp: nowIso,
        });
      })();
    } finally {
      reopenedDb.sqlite.close();
    }

    const storeAfterK4 = await createDemoStore({ dataRoot: root });
    const nativeAfterK4 = await createNativeTaskAdmissionFixture(
      coreDb,
      storeAfterK4,
      { readRuntimeConfig },
      native.outside
    );
    const entryB2 = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'queue:c5:arm-b:2',
      requestId: armB.reqId,
      requestedAgentId: manifest.id,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: armB.taskThread.id,
      turnId: armB.turnId,
      text: prompt,
      triggerActor: { kind: 'user', id: userId },
    });
    const attemptB2 = testEntityId('attempt', 'c5-arm-b-post-k4');
    const sessionB2 = testEntityId('as', 'c5-arm-b-post-k4-session');
    let armBError: unknown = null;
    try {
      const unexpected = await nativeAfterK4.admitTurn(entryB2, {
        attemptId: attemptB2,
        agentSessionId: sessionB2,
        candidateAgentSessionId: sessionB2,
      });
      await unexpected.cleanup();
    } catch (error) {
      armBError = error;
    } finally {
      await nativeAfterK4.restore();
    }

    const verifyDb = openWorkspaceReadDb(root, DEMO_WORKSPACE_ID);
    try {
      const armACommits = verifyDb.sqlite
        .prepare(
          `SELECT original_key AS key, edge_id AS edge, committed_state AS state, intent_json AS intent
             FROM lifecycle_original_commits
            WHERE request_id = ? ORDER BY rowid`
        )
        .all(armA.turnId) as Array<{ key: string; edge: string; state: string; intent: string }>;
      const armAThread = JSON.parse(
        verifyDb.sqlite
          .prepare('SELECT record_json FROM control_threads WHERE id = ?')
          .pluck()
          .get(armA.taskThread.id) as string
      );
      const armBCommits = verifyDb.sqlite
        .prepare(
          `SELECT original_key AS key, edge_id AS edge, committed_state AS state, intent_json AS intent
             FROM lifecycle_original_commits
            WHERE request_id = ? ORDER BY rowid`
        )
        .all(armB.turnId) as Array<{ key: string; edge: string; state: string; intent: string }>;
      const armCCommits = verifyDb.sqlite
        .prepare(
          `SELECT original_key AS key, edge_id AS edge, committed_state AS state, intent_json AS intent
             FROM lifecycle_original_commits
            WHERE request_id = ? ORDER BY rowid`
        )
        .all(armC.turnId) as Array<{ key: string; edge: string; state: string; intent: string }>;
      const [taskBAfter] = readWorkspaceTasks(
        verifyDb.sqlite,
        DEMO_WORKSPACE_ID,
        armB.taskThread.id
      );
      const k4Receipt = readDurableOriginalCommitByKey(
        verifyDb.sqlite,
        `task-stop:${taskBAfter!.taskId}:c5-k4-stop`
      );
      const armBThread = JSON.parse(
        verifyDb.sqlite
          .prepare('SELECT record_json FROM control_threads WHERE id = ?')
          .pluck()
          .get(armB.taskThread.id) as string
      );
      const armCThread = JSON.parse(
        verifyDb.sqlite
          .prepare('SELECT record_json FROM control_threads WHERE id = ?')
          .pluck()
          .get(armC.taskThread.id) as string
      );
      const nativeParticipantA2 = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `SELECT participant_id AS participantId, run_occurrence_id AS runOccurrenceId, state
               FROM sandbox_participants WHERE attempt_id = ?`
          )
          .get(attemptA2)
      );
      const nativeParticipantB2 = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `SELECT participant_id AS participantId, run_occurrence_id AS runOccurrenceId, state
               FROM sandbox_participants WHERE attempt_id = ?`
          )
          .get(attemptB2)
      );
      return {
        attemptA2,
        attemptB2,
        attemptC2,
        transcriptCount: native.outside.transcripts.size,
        armA: {
          turnId: armA.turnId,
          finalStatus: storeAfterK4.getTurnById(armA.turnId).status,
          commits: armACommits,
          threadBinding: armAThread.threadBinding,
          nativeParticipant: nativeParticipantA2,
        },
        armB: {
          turnId: armB.turnId,
          rejected: armBError !== null,
          errorMessage: armBError instanceof Error ? armBError.message : String(armBError),
          commits: armBCommits,
          taskState: taskBAfter?.state,
          k4Receipt,
          threadBinding: armBThread.threadBinding,
          nativeParticipant: nativeParticipantB2,
          attemptDisposition: requireSchedulerExecutionAttempt(coreDb, attemptB2).disposition,
          latestReceipt: readDurableOriginalCommitByRequestId(verifyDb.sqlite, armB.turnId),
        },
        armC: {
          turnId: armC.turnId,
          rejected: armCError !== null,
          errorMessage: armCError instanceof Error ? armCError.message : String(armCError),
          commits: armCCommits,
          threadBinding: armCThread.threadBinding,
          attemptDisposition: requireSchedulerExecutionAttempt(coreDb, attemptC2).disposition,
        },
      };
    } finally {
      verifyDb.sqlite.close();
    }
  } finally {
    if (db.sqlite.open) db.sqlite.close();
    await native.restore();
    await disposeTestStore(root, coreDb);
  }
}
