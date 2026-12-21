import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceConfigSchema } from '@openkit/config-schema';
import { deriveEntityId, type PolicyDocumentV1, workspaceIdForOwner } from '@openkit/protocol';
import type { WorkerLineage } from '@openkit/worker-protocol';
import { vi } from 'vitest';
import { createDefaultWorkerControlGateway } from '../app.js';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { createAdministrationConfiguration } from '../config/administration-configuration.js';
import { loadOpenKitConfig } from '../config/openkit-config.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import type { FsStore } from '../lib/store.js';
import type { DeterministicPolicyParticipant } from '../policy/interception.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { waitForWorkerControlFinalStatus } from '../runtime/worker-control-records.js';
import { WorkerGovernanceTurnExecutor } from '../runtime/worker-governance-turn-executor.js';
import type { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { createTestAgentSetup, createTestGatewayConfig } from './agent-environment.js';
import { createTestSessionActor } from './app.js';
import { createDemoStore } from './demo-store.js';
import { testEntityId } from './entity-ids.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID } from './local-user.js';
import { seedTestNanoHostWorkerLaunch } from './nanohost-worker-lease.js';
import { admitTestNativeEnvironmentForRoot } from './native-environment.js';
import { createNativeTaskAdmissionFixture } from './native-task-admission.js';
import { createTestQueueEntry } from './scheduler-admissions.js';
import { closeTestCoreDb, createTestCoreDb, createTestWorkspaceDb } from './store.js';
import {
  createAssignedTurn,
  DEFAULT_WORKER_THREAD_ID,
  DEFAULT_WORKER_WORKSPACE_ID,
  interruptibleBackend,
  startWithExecutorAttempt,
  turnStartFixtureReceipt,
} from './worker-governance-executor.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';

export type FinalReviewWorkerPreparation = (
  coreDb: CoreDb,
  store: FsStore,
  turn: ReturnType<FsStore['getTurnById']>,
  launchId: string
) => Promise<{
  agentSetup: ReturnType<typeof createTestAgentSetup>;
  vaultBackend?: ConstructorParameters<typeof WorkerGovernanceTurnExecutor>[0]['vaultBackend'];
  policyInterception?: ConstructorParameters<
    typeof WorkerGovernanceTurnExecutor
  >[0]['policyInterception'];
}>;

export type FinalReviewWorkerFixture = {
  coreDb: CoreDb;
  store: FsStore;
  turn: ReturnType<FsStore['getTurnById']>;
  launchId: string;
  attemptId: string;
  lineage: {
    launchId: string;
    packageSnapshotId: string;
    requestId: string;
    threadId: string;
    turnId: string;
    workspaceId: string;
  };
  gateway: ReturnType<typeof createDefaultWorkerControlGateway>;
  backend: ReturnType<typeof interruptibleBackend>;
  executor: WorkerGovernanceTurnExecutor;
  token: string;
  execution: Promise<unknown>;
  settled: () => boolean;
  dispose(): Promise<void>;
};

export type NativeAdmissionFixture = Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>>;

export type NativeFinalReviewWorkerFixture = Omit<
  FinalReviewWorkerFixture,
  'backend' | 'lineage' | 'executor'
> & {
  executor: NativeAdmissionFixture['executor'];
  lineage: NonNullable<NativeAdmissionFixture['executor']['nativeLineage']>;
  environmentPackage: Awaited<ReturnType<NativeAdmissionFixture['admitTurn']>>['pkg'];
  launchContext: NonNullable<ReturnType<NativeAdmissionFixture['executionFor']>['launchContext']>;
  workerLifecycleRuntime: NativeAdmissionFixture['runtime'];
  runtimeConfigManager: ReturnType<typeof createRuntimeConfigManager>;
  gatewayConfig: ReturnType<typeof createTestGatewayConfig>;
  native: NativeAdmissionFixture;
  admitted: Awaited<ReturnType<NativeAdmissionFixture['admitTurn']>>;
};

/** Publishes and admits one more Turn of the same Thread through the running Native fixture. */
export async function admitNativeSuccessorTurn(
  f: NativeFinalReviewWorkerFixture,
  input: {
    launchId: string;
    candidateLaunchId?: string;
    requestId: string;
    text: string;
  }
) {
  const { coreDb, store } = f;
  const workspaceId = f.lineage.workspaceId;
  const threadId = f.lineage.threadId;
  const turnId = deriveEntityId('tu', [
    JSON.stringify({ kind: 'user', id: LOCAL_USER_ID }),
    workspaceId,
    threadId,
    input.requestId,
    null,
  ]);
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: LOCAL_USER_ID },
    queueEntryId: `queue_${turnId}`,
    requestId: input.requestId,
    requestedAgentId: 'agent_codex_host',
    threadId,
    turnId,
    text: input.text,
    workspaceId,
    now: () => new Date().toISOString(),
  });
  await store.createTurn(
    entry.workspaceId,
    entry.threadId,
    input.text,
    entry.triggerActor,
    undefined,
    {
      turnId: entry.turnId,
      status: 'pending',
      agentId: entry.requestedAgentId,
      executorKind: 'worker',
      triggerSource: { kind: 'user-input', summary: 'Direct Worker input.' },
      commandReceipt: turnStartFixtureReceipt(
        input.requestId,
        { workspaceId: entry.workspaceId, threadId: entry.threadId, actorId: LOCAL_USER_ID },
        commandInputHash({ queueEntryId: entry.queueEntryId, turnInput: input.text })
      ),
    }
  );
  const attemptId = testEntityId('attempt', `lease_${turnId}`);
  const admitted = await f.native.admitTurn(entry, {
    attemptId,
    launchId: input.launchId,
    candidateLaunchId: input.candidateLaunchId ?? input.launchId,
  });
  return { entry, attemptId, admitted };
}

/** Launches through the real Core owners and waits on the real durable completion stream. */
export function launchFinalReviewWorker(
  suffix: string,
  prepare: FinalReviewWorkerPreparation | undefined,
  options: { realNative: true }
): Promise<NativeFinalReviewWorkerFixture>;
export function launchFinalReviewWorker(
  suffix: string,
  prepare?: FinalReviewWorkerPreparation,
  options?: { realNative?: false }
): Promise<FinalReviewWorkerFixture>;
export async function launchFinalReviewWorker(
  suffix: string,
  prepare?: FinalReviewWorkerPreparation,
  options: { realNative?: boolean } = {}
): Promise<FinalReviewWorkerFixture | NativeFinalReviewWorkerFixture> {
  const coreDb = createTestCoreDb(mkdtempSync(join(tmpdir(), 'openkit-final-review-')));
  ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: LOCAL_USER_ID,
    workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
  });
  const requestId = '00000000-0000-4000-8000-000000000290';
  let turn: ReturnType<FsStore['getTurnById']>;
  let nativeEntry: ReturnType<typeof createSchedulerAdmissionEntry> | undefined;
  if (options.realNative) {
    const closeoutText = 'Exercise worker closeout';
    const turnId = deriveEntityId('tu', [
      JSON.stringify({ kind: 'user', id: LOCAL_USER_ID }),
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      requestId,
      null,
    ]);
    nativeEntry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      triggerActor: { kind: 'user', id: LOCAL_USER_ID },
      queueEntryId: `queue_${turnId}`,
      requestId,
      requestedAgentId: 'agent_codex_host',
      threadId: DEFAULT_WORKER_THREAD_ID,
      turnId,
      text: closeoutText,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
      now: () => new Date().toISOString(),
    });
    if (!nativeEntry.requestId)
      throw new Error('Canonical native admission omitted its original request id.');
    turn = await store.createTurn(
      nativeEntry.workspaceId,
      nativeEntry.threadId,
      closeoutText,
      nativeEntry.triggerActor,
      undefined,
      {
        turnId: nativeEntry.turnId,
        status: 'pending',
        agentId: nativeEntry.requestedAgentId,
        executorKind: 'worker',
        triggerSource: { kind: 'user-input', summary: 'Direct Worker input.' },
        commandReceipt: turnStartFixtureReceipt(
          nativeEntry.requestId,
          {
            workspaceId: nativeEntry.workspaceId,
            threadId: nativeEntry.threadId,
            actorId: LOCAL_USER_ID,
          },
          commandInputHash({
            queueEntryId: nativeEntry.queueEntryId,
            turnInput: closeoutText,
          })
        ),
      }
    );
  } else {
    turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Exercise worker closeout',
      undefined,
      undefined,
      requestId
    );
  }
  const launchId = testEntityId('launch', `as_review_${suffix}`);
  const attemptId = testEntityId('attempt', `lease_${turn.id}`);
  const sandboxBindingRef = `lease-binding:${turn.id}`;
  const lineage = {
    launchId,
    packageSnapshotId: `aepsnap_${turn.id}_${launchId}`,
    requestId,
    threadId: turn.threadId,
    turnId: turn.id,
    workspaceId: workspaceIdForOwner(turn.owner),
  };
  const prepared = prepare ? await prepare(coreDb, store, turn, launchId) : undefined;
  if (options.realNative) {
    if (!prepared || !turn.triggerActor)
      throw new Error('Real native setup requires its actual admitted agent setup and actor.');
    const gatewayConfig = createTestGatewayConfig();
    const configuration = loadRuntimeConfig(coreDb.dataRoot);
    const workspaceId = workspaceIdForOwner(turn.owner);
    const runtimeConfigManager = createRuntimeConfigManager({
      dataRoot: coreDb.dataRoot,
      captureCoverage: store,
      initialSnapshot: createInMemoryRuntimeConfigSnapshot({
        ...configuration,
        dataRoot: coreDb.dataRoot,
        openKitConfig: loadOpenKitConfig(coreDb.dataRoot),
        agentManifests: [prepared.agentSetup.manifest],
        workspaceConfigs: [
          ...configuration.workspaceConfigs.filter((entry) => entry.workspaceId !== workspaceId),
          {
            workspaceId,
            path: join(coreDb.dataRoot, 'workspaces', workspaceId, 'workspace.yaml'),
            config: WorkspaceConfigSchema.parse({
              schemaVersion: 1,
              workspace: {
                name: 'Synthetic native helper admission',
                agents: [
                  {
                    agentId: prepared.agentSetup.manifest.id,
                    credentialBindings: (
                      prepared.agentSetup.manifest.sandbox?.credentialDeclarations ?? []
                    ).flatMap((declaration) =>
                      declaration.requirementId
                        ? [
                            {
                              requirementId: declaration.requirementId,
                              vaultGrantId: declaration.vaultGrantId,
                            },
                          ]
                        : []
                    ),
                  },
                ],
              },
            }),
          },
        ],
        gatewayConfig,
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Synthetic native helper discovery only',
            kind: 'local',
            baseUrl: 'http://127.0.0.1:0/v1',
            models: ['openai/gpt-5.2'],
          },
        ]),
      }),
    });
    const policyInterception = prepared.policyInterception?.();
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      ...(prepared.vaultBackend ? { vaultBackend: prepared.vaultBackend } : {}),
      ...(policyInterception ? { policyInterception: () => policyInterception } : {}),
      readRuntimeConfig: () => runtimeConfigManager.current(),
    });
    const entry = nativeEntry;
    if (!entry) throw new Error('Real native setup omitted its canonical pending admission.');
    const admitted = await native
      .admitTurn(entry, {
        attemptId,
        launchId,
        candidateLaunchId: launchId,
      })
      .catch(async (error: unknown) => {
        await native.restore();
        closeTestCoreDb(coreDb);
        throw error;
      });
    const actualLineage = native.executor.nativeLineage;
    const actualLaunch = native.executionFor(turn.id);
    const actualToken = actualLaunch.workerControlToken;
    const launchContext = actualLaunch.launchContext;
    if (
      !actualLineage ||
      !actualToken ||
      !launchContext ||
      actualLineage.launchId !== launchId ||
      actualLineage.packageSnapshotId !== admitted.pkg.snapshotId
    ) {
      await admitted.cleanup();
      await native.restore();
      throw new Error('Actual native admission omitted its current package or control credential.');
    }
    let settled = false;
    const execution = admitted.execution.then(
      () => {
        settled = true;
        return null;
      },
      (error: unknown) => {
        settled = true;
        return error;
      }
    );
    return {
      coreDb,
      store,
      turn,
      launchId,
      attemptId: admitted.attempt.attemptId,
      lineage: actualLineage,
      gateway: native.workerControlGateway,
      executor: native.executor,
      token: actualToken,
      environmentPackage: admitted.pkg,
      launchContext,
      workerLifecycleRuntime: native.runtime,
      runtimeConfigManager,
      gatewayConfig,
      native,
      admitted,
      execution,
      settled: () => settled,
      async dispose() {
        await admitted.cleanup();
        await native.restore();
        closeTestCoreDb(coreDb);
      },
    };
  }
  const setup = prepared?.agentSetup ?? createTestAgentSetup();
  const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
  const gateway = createDefaultWorkerControlGateway(coreDb, undefined, nanoHostStorage);
  const backend = interruptibleBackend();
  const materialize = backend.materialize.bind(backend);
  let registration: ReturnType<typeof gateway.registerSession> | undefined;
  backend.materialize = async (pkg, context) => {
    registration = gateway.registerSession(pkg, {
      sandboxBindingRef,
      workerControlToken: Buffer.alloc(32, 17).toString('base64url'),
      workerInferenceToken: Buffer.alloc(32, 34).toString('base64url'),
      workerCapabilityToken: Buffer.alloc(32, 51).toString('base64url'),
    });
    return materialize(pkg, context);
  };
  let notifyWaiting!: () => void;
  const waiting = new Promise<void>((resolve) => {
    notifyWaiting = resolve;
  });
  let settled = false;
  const executor = new WorkerGovernanceTurnExecutor({
    now: () => new Date().toISOString(),
    fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
    backend,
    coreDb,
    ...(prepared?.vaultBackend ? { vaultBackend: prepared.vaultBackend } : {}),
    ...(prepared?.policyInterception ? { policyInterception: prepared.policyInterception } : {}),
    workerControlGateway: gateway,
    readNanoHostEnvironment: nanoHostStorage.value.owner.readSnapshot,
    commitNanoHostCloseout: nanoHostStorage.value.owner.classifyRecovery,
    admitNanoHostSubmission: async (input) => {
      if (!registration) throw new Error('Fixture Worker registration is missing.');
      const decision = await nanoHostStorage.value.owner.firstSubmission(input);
      if (decision.state === 'admitted-now')
        await seedTestNanoHostWorkerLaunch(
          coreDb,
          input.attemptId,
          registration,
          input.observedAt ?? new Date().toISOString()
        );
      return decision;
    },
    awaitWorkerCompletion: (_pkg, exactAttemptId) => {
      const result = waitForWorkerControlFinalStatus(
        coreDb,
        {
          attemptId: exactAttemptId,
          lineage,
        },
        nanoHostStorage.value.owner.readSnapshot
      );
      notifyWaiting();
      return result;
    },
  });
  const execution = startWithExecutorAttempt(
    coreDb,
    executor,
    store,
    turn,
    launchId,
    new Date().toISOString(),
    'Exercise worker closeout',
    {
      agentSetup: setup,
      requestId,
      triggerActor: turn.triggerActor,
      workspaceRoots: [],
    }
  ).then(
    () => {
      settled = true;
      return null;
    },
    (error: unknown) => {
      settled = true;
      return error;
    }
  );
  await Promise.race([
    waiting,
    execution.then((error) => {
      if (error) throw error;
    }),
  ]);
  if (!registration) throw new Error('Fixture Worker did not reach its registered launch.');
  return {
    coreDb,
    store,
    turn,
    launchId,
    attemptId,
    lineage,
    gateway,
    backend,
    executor,
    token: registration.token,
    execution,
    settled: () => settled,
    async dispose() {
      if (!settled) {
        await attempts.markSchedulerExecutionAttemptClosing(coreDb, {
          attemptId,
          cause: 'test-disposal',
        });
        vi.setSystemTime(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).deadline!);
        await execution;
      }
      closeTestCoreDb(coreDb);
    },
  };
}

/** Admits the intended fixture gate through the real human Policy/configuration owner before use. */
export async function activateCoreHelperPolicyBinding(
  fixture: Pick<FinalReviewWorkerFixture, 'coreDb' | 'store'> & {
    lineage: Pick<WorkerLineage, 'workspaceId'>;
  },
  manager: ReturnType<typeof createRuntimeConfigManager>,
  participant: Pick<DeterministicPolicyParticipant, 'id' | 'version'>
): Promise<void> {
  const dataRoot = fixture.coreDb.dataRoot;
  await manager.bindNativePolicyPublication(fixture.coreDb);
  const configRoot = join(dataRoot, 'config');
  mkdirSync(configRoot, { recursive: true });
  const serverFile = join(configRoot, 'server.jsonc');
  if (!existsSync(serverFile)) writeFileSync(serverFile, JSON.stringify({ schemaVersion: 1 }));
  writeFileSync(join(configRoot, 'gateway.jsonc'), JSON.stringify(manager.current().gatewayConfig));
  createOpenKitAccessTokenRecord(fixture.coreDb, {
    ownerUserId: LOCAL_USER_ID,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt: '2099-01-01T00:00:00.000Z',
  });
  const personal = await fixture.store.ensureQuickChatWorkspace(LOCAL_USER_ID);
  recordWorkspaceOwnerMembership({
    coreDb: fixture.coreDb,
    workspaceId: personal.id,
    ownerUserId: LOCAL_USER_ID,
  });
  const thread = await fixture.store.createThread(
    personal.id,
    'Admit helper Policy gate',
    undefined,
    'administration',
    { visibility: 'private', privateOwnerUserId: LOCAL_USER_ID }
  );
  const turn = await fixture.store.createTurn(
    personal.id,
    thread.id,
    'Confirm the exact helper gate',
    { kind: 'user', id: LOCAL_USER_ID }
  );
  const container = {
    kind: 'workspace' as const,
    id: fixture.lineage.workspaceId,
    owner: { kind: 'workspace' as const, workspaceId: fixture.lineage.workspaceId },
  };
  const scope = {
    subjects: [{ kind: 'human' as const, id: LOCAL_USER_ID }],
    actions: ['vault.use'],
    resources: [{ kind: 'container' as const, container }],
  };
  const document: PolicyDocumentV1 = {
    schemaVersion: 1,
    statements: [
      ...(manager.current().openKitConfig.policy?.mediation?.statements ?? []),
      {
        id: `${participant.id}-gate`,
        kind: 'binding',
        author: { kind: 'human', id: LOCAL_USER_ID },
        authority: { kind: 'human', userId: LOCAL_USER_ID },
        authoredAt: new Date().toISOString(),
        state: 'active',
        scope,
        lifetime: { anchor: container },
        operation: 'vault.binding-deliver',
        stage: 'decide',
        mode: 'gate',
        participant: { kind: 'deterministic', ...participant },
        inputDisclosure: scope,
        order: 0,
        timeoutMs: 100,
        failure: 'error',
        circuit: { failures: 1, recoveryAfterMs: 60_000 },
      },
    ],
  };
  const files = new RuntimeConfigFileService({
    dataRoot,
    userId: LOCAL_USER_ID,
    workspaceIds: [fixture.lineage.workspaceId, personal.id],
    runtimeConfigManager: manager,
    readRuntimeConfigStatus: () => manager.status(),
  });
  const handles = new Map<string, WorkspaceDb>();
  const configuration = createAdministrationConfiguration({
    actor: createTestSessionActor(fixture.coreDb, LOCAL_USER_ID),
    coreDb: fixture.coreDb,
    store: fixture.store,
    files,
    runtimeConfig: () => manager.current(),
    reload: () => manager.reload({ mode: 'safe', dryRun: false }),
    repositoryWorkspaceDb: (workspaceId) => {
      let db = handles.get(workspaceId);
      if (!db) {
        db = createTestWorkspaceDb(dataRoot, workspaceId);
        handles.set(workspaceId, db);
      }
      return db;
    },
    inflightCommands: new WeakMap(),
  });
  try {
    const proposed = await configuration.propose(
      {
        targetFamily: 'policy',
        targetId: 'server',
        expectedRevision: files.readFile('server.jsonc').file.revision!,
        changes: {
          proposed: document,
          rationale: 'Bind the existing deterministic helper gate to its exact Workspace use.',
        },
      },
      { threadId: thread.id, turnId: turn.id, requestId: randomUUID() }
    );
    const applied = await configuration.apply({
      requestId: randomUUID(),
      candidate: proposed.candidate,
      confirmation: proposed.confirmation,
    });
    if (!applied.persisted || applied.reload !== 'applied')
      throw new Error('Helper Policy binding was not activated by its owner.');
  } finally {
    for (const db of handles.values()) closeTestCoreDb(db);
  }
}
