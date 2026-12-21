// Contract: docs/core/sandbox.md and docs/core/agent-environment.md: unchanged supply reuses the
// resident binding; MCP or native environment changes replace warmly and resume the exact recorded
// pair; unprovable Harness sets replace the Sandbox; and a resumed session.open that proves a
// different conversation is refused without recording the mismatched handle digest.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  resolveWorkspaceMcpServer,
  type SessionWorkspaceMaterializationPlan,
} from '@openkit/config-schema';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  createMcpConfig,
  loadResourceCatalog,
  updateMcpBinding,
} from '../catalog/resource-catalog.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { commandRequestExpiresAt, commandRequestKey, FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import type * as attemptActionOwners from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { workspaceDbPath } from '../storage/fs-layout.js';
import { requireNanoHostSnapshot } from '../storage/nanohost-observation.js';
import {
  readPublishedTurnRun,
  readThreadResumeProof,
} from '../storage/work-turn-admission-read.js';
import {
  currentAdmittedTestNanoHostOwner,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readAdmittedResidentEvidenceSnapshot,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import {
  createDemoStore,
  createDemoWorkspaceForUser,
  DEMO_WORKSPACE_ID,
} from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  dispatchNanoHostHarnessOperation,
  settleNanoHostHarnessOperation,
} from '../test-support/nanohost-harness.js';
import { retainPreparedTestNanoHostSubmission } from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import {
  admitFactoryNativeEnvironment,
  createNativeFactoryCoreDb,
  publishFactoryAdmission,
  readFactoryStorageBinding,
} from '../test-support/native-factory-admission.js';
import {
  createNativeTaskAdmissionFixture,
  publishNativeTaskFixturePolicy,
} from '../test-support/native-task-admission.js';
import { notebookImportFixture } from '../test-support/notebook-import.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  createModeledNanoHostObjectExchange,
  stockCreateReceipt,
  TEST_NANOHOST_PHYSICAL_EPOCH,
} from '../test-support/stock-nanohost-peer.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from './agent-environment.js';
import * as attempts from './execution-attempt-records.js';
import {
  acceptSchedulerExecutionObservation,
  schedulerExecutionCorrelation,
} from './execution-attempt-records.js';
import { commandInputHash } from './idempotent-command.js';
import { nanoHostIncarnationIdFromBackendSessionId } from './nanohost-effect-identity.js';
import * as harnessRecords from './nanohost-harness.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import {
  recordWorkerBackendSessionMaterializing,
  transitionWorkerBackendSessionState,
} from './worker-backend-sessions.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import { prepareWorkerTurnJournalIntents } from './worker-governance-turn-executor.js';

function sessionCompatibilityDigest(environmentPackage: AgentEnvironmentPackage): string {
  return (
    environmentPackage.extensions.openkit as {
      sessionWorkspace: SessionWorkspaceMaterializationPlan;
    }
  ).sessionWorkspace.compatibilityKey.digest;
}

function originalLaunch(
  dataRoot: string,
  scope: { workspaceId: string; threadId: string; turnId: string }
) {
  const run = readPublishedTurnRun(workspaceDbPath(dataRoot, scope.workspaceId), scope);
  if (!run) throw new Error('Expected an original Worker T1.');
  return run.launch;
}

function threadProof(dataRoot: string, scope: { workspaceId: string; threadId: string }) {
  const db = createTestWorkspaceDb(dataRoot, scope.workspaceId);
  try {
    return readThreadResumeProof(db, scope.workspaceId, scope.threadId);
  } finally {
    closeTestCoreDb(db);
  }
}

async function publishAdmission(
  store: FsStore,
  entry: ReturnType<typeof attemptActionOwners.requireSchedulerAdmissionEntry>,
  turnInput: string
) {
  const createdAt = new Date().toISOString();
  const scope = {
    workspaceId: entry.workspaceId,
    threadId: entry.threadId,
    actorId:
      entry.triggerActor.kind === 'user'
        ? entry.triggerActor.id
        : entry.triggerActor.responsibleUserId!,
  };
  await store.createTurn(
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
      commandReceipt: {
        key: commandRequestKey('turn.start', entry.requestId, scope),
        command: 'turn.start',
        requestId: entry.requestId,
        scope,
        inputHash: commandInputHash({
          queueEntryId: entry.queueEntryId,
          turnInput,
        }),
        responseKind: 'turn',
        createdAt,
        expiresAt: commandRequestExpiresAt(createdAt),
      },
    }
  );
}

describe('worker resident supply replacement and resumed session.open proof', () => {
  it.each([
    ['reuses the resident binding when supply is unchanged', 'same'],
    ['keeps the attachment after its confirmed local session.close', 'local-close'],
    [
      'replaces the resident binding when only mcp changes and resumes its exact recorded pair',
      'mcp',
    ],
    [
      'replaces the resident binding when only native changes and resumes its exact recorded pair',
      'native',
    ],
    [
      'replaces the Sandbox between AgentSessions when the declared Harness set is unprovable',
      'adapters',
    ],
  ] as const)('%s', async (_title, change) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-supply-replace-'));
    const coreDb = createTestCoreDb(dataRoot);
    const ownerUserId = ensureLocalUser(coreDb);
    const environment = { NATIVE_SETTING: 'changed', EMPTY: '' };
    const localClose = change === 'local-close';
    const sharedAdapters = change === 'adapters';
    const reusesSession = change === 'same' || change === 'mcp';
    const imageDigest = `sha256:${(sharedAdapters ? 'f' : 'a').repeat(64)}`;
    const labels = sharedAdapters
      ? ['codex', 'opencode', 'codex-next']
      : change === 'same'
        ? ['supply_same', 'supply_same_next']
        : localClose
          ? ['supply_local_close']
          : ['supply_mcp', 'supply_mcp_successor'];
    const workspaceId = sharedAdapters
      ? 'ws_00000000-0000-763b-a723-89cbc100e1e6'
      : testEntityId('ws', `workspace_${labels[0]}`);
    const initialThreadId = testEntityId(
      'th',
      sharedAdapters ? 'thread-codex' : `thread_${labels[0]}`
    );
    const originalId = testEntityId(
      'launch',
      sharedAdapters ? 'agent-session-codex' : `as_${labels[0]}`
    );
    const nextId = testEntityId(
      'launch',
      sharedAdapters ? 'agent-session-opencode' : `as_${labels[1]}`
    );
    const store = new FsStore({ dataRoot });
    const fixture = createDemoWorkspaceForUser(ownerUserId);
    await store.importWorkspaceSnapshot({
      workspace: {
        ...fixture.workspace,
        id: workspaceId,
        counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
      },
      threads: [
        { ...fixture.thread, id: initialThreadId, owner: { kind: 'workspace', workspaceId } },
      ],
      turns: [],
      knowledge: [],
      artifacts: [],
      itemRevisions: [],
      turnEvents: [],
      ...notebookImportFixture({ workspaceId, knowledge: [], userId: ownerUserId }),
    });
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    const manifests = (sharedAdapters ? ['codex', 'opencode'] : ['codex']).map(
      (adapter) =>
        createTestAgentSetup({
          adapter,
          agentId: sharedAdapters ? `agent-${adapter}` : 'agent_codex_host',
          imageRef: imageDigest,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        }).manifest
    );
    for (const candidateManifest of manifests) {
      await admitTestNativeEnvironmentForRoot(coreDb, candidateManifest);
    }
    let manifest = manifests[0]!;
    let configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      agentManifests: sharedAdapters ? manifests : [manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Supply fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => configuration,
      requireTerminalSessionClose: () => localClose,
    });
    const deletionEntered = Promise.withResolvers<NanoHostSessionEffectRequest>();
    const finishDeletion = Promise.withResolvers<void>();
    const stopExchange = native.sessionDispatch.objectExchange!;
    const stopSandbox = stopExchange.stopSandboxObject.bind(stopExchange);
    const holdDeletion = vi
      .spyOn(stopExchange, 'stopSandboxObject')
      .mockImplementation(async (request) => {
        if (localClose) {
          deletionEntered.resolve({
            kind: 'sandbox.delete',
            requestId: request.deleteRequestId,
            input: {
              incarnationId: request.incarnationId,
              sandboxId: request.sandboxId,
              originPhysicalEpoch: request.originPhysicalEpoch,
            },
          });
          await finishDeletion.promise;
        }
        return stopSandbox(request);
      });
    const commands: harnessRecords.NanoHostHarnessCommand[] = [];
    const results: Parameters<typeof native.runtime.acceptNanoHostHarnessResult>[0][] = [];
    const authorities: string[] = [];
    const loopbackAuthorities: string[] = [];
    let predecessorAtOpen: ReturnType<typeof threadProof> | undefined;
    let closeAtOpen: (typeof results)[number] | undefined;
    const acceptResult = native.runtime.acceptNanoHostHarnessResult;
    const resultObservation = vi
      .spyOn(native.runtime, 'acceptNanoHostHarnessResult')
      .mockImplementation(async (result, ...settlement) => {
        await acceptResult(result, ...settlement);
        results.push(result);
      });
    const accept = native.runtime.acceptNanoHostHarnessCommand;
    const observation = vi
      .spyOn(native.runtime, 'acceptNanoHostHarnessCommand')
      .mockImplementation(async (command) => {
        const wire = await accept(command);
        const {
          launchId,
          harnessHandleId,
          turnId,
          leaseId,
          packageSnapshotId,
          resume,
          nativeEnvironment,
        } = wire.body;
        commands.push({
          ...wire,
          body: {
            launchId,
            harnessHandleId,
            turnId,
            leaseId,
            packageSnapshotId,
            resume,
            nativeEnvironment,
          },
        });
        if (!sharedAdapters && wire.operation === 'session.open' && launchId === nextId) {
          predecessorAtOpen = threadProof(dataRoot, { workspaceId, threadId: initialThreadId });
          closeAtOpen = results.find(
            (result) =>
              result.operationId ===
              commands.find((c) => c.operation === 'session.close')?.operationId
          );
        }
        if (wire.operation === 'session.open') {
          loopbackAuthorities.push(
            ...['capabilityLoopbackCredential', 'inferenceLoopbackCredential'].map((key) =>
              createHash('sha256').update(String(wire.body[key])).digest('hex')
            )
          );
        }
        if (wire.operation === 'turn.start') {
          authorities.push(
            ...['workerControlToken', 'inferenceToken', 'capabilityToken'].map((key) =>
              createHash('sha256').update(String(wire.body[key])).digest('hex')
            )
          );
        }
        return wire;
      });
    const packages = new Map<string, string>();
    let originalPackage: AgentEnvironmentPackage | undefined;
    const launches: ReturnType<typeof originalLaunch>[] = [];
    let predecessorStorage: ReturnType<typeof originalLaunch>['retainedStorage'] | undefined;
    let resume: { locator: string; digest: string } | undefined;
    try {
      for (const [index, label] of labels.entries()) {
        const threadId = sharedAdapters ? testEntityId('th', `thread-${label}`) : initialThreadId;
        if (sharedAdapters) {
          if (index) await store.createThread(workspaceId, `Harness ${label}`, threadId);
          manifest = manifests[index === 1 ? 1 : 0]!;
        }
        if (index && change !== 'same' && !sharedAdapters) {
          if (change === 'mcp') {
            const owner = { kind: 'workspace' as const, workspaceId };
            const created = createMcpConfig({
              dataRoot,
              owner,
              id: 'added-mcp',
              displayName: 'Added MCP',
              selectCurrent: true,
              declaration: { kind: 'http', endpoint: 'https://mcp.example.invalid/mcp' },
              allowedTools: ['echo'],
              expectedRevision: loadResourceCatalog(dataRoot, owner).revision,
              createdAt: new Date().toISOString(),
            });
            updateMcpBinding({
              dataRoot,
              owner,
              entryId: 'added-mcp',
              expectedRevision: created.catalog.revision,
              binding: {
                ...created.catalog.mcp.bindings.find((binding) => binding.entryId === 'added-mcp')!,
                enabled: true,
              },
            });
            manifest = { ...manifest, mcp: [...manifest.mcp, { id: 'added-mcp' }] };
          } else {
            manifest = { ...manifest, runtime: { ...manifest.runtime, environment } };
          }
        }
        configuration = createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(dataRoot),
          agentManifests: sharedAdapters ? manifests : [manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Supply fixture',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        });
        await native.refreshPolicy();
        const turnId = testEntityId('tu', sharedAdapters ? `turn-${label}` : `turn_${label}`);
        const attemptId = testEntityId(
          'attempt',
          sharedAdapters ? `lease-${label}` : `lease_${label}`
        );
        const candidateId = sharedAdapters
          ? testEntityId('launch', `agent-session-${label}`)
          : index
            ? nextId
            : originalId;
        const launchId = reusesSession ? originalId : candidateId;
        const selectedStorage =
          sharedAdapters && index
            ? await readAdmittedNanoHostNamed(coreDb, 'nanohost.storage-binding-by-ref', {
                storageRef: predecessorStorage!.storageRef,
              })
            : null;
        if (sharedAdapters && index) expect(selectedStorage).not.toBeNull();
        const turnText = sharedAdapters
          ? `Run ${label}`
          : index
            ? 'Run next fixture'
            : 'Run fixture';
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${attemptId}`,
          requestId: testEntityId(
            'tu',
            sharedAdapters ? `request-${label}` : `request_${label}`
          ).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId,
          turnId,
          text: turnText,
          workerStorageChoice: selectedStorage
            ? {
                expectedRevision: selectedStorage.revision,
                goalId: null,
                kind: 'selected',
                purpose: 'work',
                storageRef: selectedStorage.storageRef,
                taskId: null,
              }
            : undefined,
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        await publishAdmission(store, entry, turnText);
        const admitted = await native.admitTurn(entry, {
          attemptId,
          launchId,
          candidateLaunchId: candidateId,
        });
        const { pkg } = admitted;
        try {
          expect(store.getTurnById(turnId)).toMatchObject({ status: 'running' });
          const launch = originalLaunch(dataRoot, entry);
          expect(launch).toMatchObject({ launchId, packageSnapshotId: pkg.snapshotId });
          launches.push(launch);
          expect(pkg.scope).toMatchObject({ launchId, turnId, requestId: entry.requestId });
          if (sharedAdapters) {
            expect(pkg.scope).toMatchObject({
              threadId,
              workspaceId,
              triggerActor: entry.triggerActor,
            });
            expect(pkg.agent).toMatchObject({
              agentId: manifest.id,
              runtimeKind: manifest.runtime.kind,
            });
          }
          packages.set(attemptId, pkg.snapshotId);
          const opened = commands.find(
            (c) => c.operation === 'session.open' && c.body.launchId === launchId
          )!;
          const started = commands.find(
            (c) => c.operation === 'turn.start' && c.body.turnId === turnId
          )!;
          expect(opened.body.harnessHandleId).toEqual(expect.any(String));
          expect(started.body).toMatchObject({
            launchId,
            harnessHandleId: opened.body.harnessHandleId,
            turnId,
            leaseId: attemptId,
            packageSnapshotId: pkg.snapshotId,
          });
          expect(commands.indexOf(opened)).toBeLessThan(commands.indexOf(started));
          expect(opened.body.resume).toEqual(
            index && !reusesSession && !sharedAdapters ? resume : null
          );
          expect(opened.body.nativeEnvironment).toEqual(
            index && change === 'native' ? environment : {}
          );
          expect(pkg.runtime.environment?.values).toEqual(opened.body.nativeEnvironment);
          if (originalPackage && !sharedAdapters) {
            expect(pkg.snapshotId).not.toBe(originalPackage.snapshotId);
            if (reusesSession) {
              expect(sessionCompatibilityDigest(pkg)).toBe(
                sessionCompatibilityDigest(originalPackage)
              );
            } else {
              expect(predecessorAtOpen).toMatchObject({
                launchId: originalId,
                nativeHandleDigest: resume!.digest,
              });
              expect(closeAtOpen).toMatchObject({
                disposition: 'succeeded',
                body: { state: 'closed', privateState: 'absent' },
              });
              if (!predecessorStorage) throw new Error('Original attachment was not recorded.');
              const successorStorage = await readAdmittedNanoHostNamed(
                coreDb,
                'nanohost.storage-binding-by-ref',
                { storageRef: predecessorStorage.storageRef }
              );
              expect(originalLaunch(dataRoot, originalPackage.scope)).toMatchObject({
                launchId: originalId,
                retainedStorage: predecessorStorage,
              });
              expect(predecessorStorage.attachmentGeneration).toBe(1);
              expect(successorStorage).toMatchObject({
                storageRef: predecessorStorage.storageRef,
                currentWorkSlotRef: predecessorStorage.workSlotRef,
                attachmentGeneration: 1,
              });
              expect(launch.retainedStorage).toMatchObject({
                storageRef: successorStorage!.storageRef,
                workSlotRef: successorStorage!.currentWorkSlotRef,
                attachmentGeneration: successorStorage!.attachmentGeneration,
              });
              expect(started.body.harnessHandleId).not.toBe(commands[0]!.body.harnessHandleId);
            }
            expect(pkg.agent).toEqual(originalPackage.agent);
            const runtime = originalPackage.runtime;
            const expectedEnvironment =
              change === 'native'
                ? { ...runtime.environment!, values: environment }
                : runtime.environment;
            expect(pkg.runtime).toEqual({ ...runtime, environment: expectedEnvironment });
            if (change !== 'mcp') {
              expect(pkg.supply).toEqual(originalPackage.supply);
            } else {
              const selected = resolveWorkspaceMcpServer({
                catalog: configuration.workspaceMcpServerCatalogs.find(
                  (catalog) => catalog.workspaceId === workspaceId
                )!.catalog,
                serverId: 'added-mcp',
              });
              expect(pkg.supply).toEqual({
                ...originalPackage.supply,
                mcpServers: expect.arrayContaining([
                  ...originalPackage.supply.mcpServers,
                  {
                    id: 'added-mcp',
                    allowedTools: ['echo'],
                    catalogDigest: selected.catalogDigest,
                    componentVersionDigest: selected.componentVersionDigest,
                    bindingRevision: selected.bindingRevision,
                    bindingScope: selected.scope === 'server' ? 'server' : 'workspace',
                    lineage: selected.lineage,
                    pinnedSchemaSnapshotId: null,
                    schemaPolicy: 'tracking',
                  },
                ]),
              });
              expect(pkg.supply.mcpServers).toHaveLength(
                originalPackage.supply.mcpServers.length + 1
              );
            }
            expect(
              await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [entry])
            ).toMatchObject({ id: launchId, occupiedTurnId: turnId });
          } else if (!originalPackage) {
            originalPackage = pkg;
          }
          if (localClose) {
            const storage = launch.retainedStorage;
            const readAttachment = () =>
              readAdmittedNanoHostNamed(coreDb, 'nanohost.storage-binding-by-ref', {
                storageRef: storage.storageRef,
              });
            const beforeClose = await readAttachment();
            expect(beforeClose).toMatchObject({
              state: 'attached',
              attachmentGeneration: storage.attachmentGeneration,
            });
            const completion = admitted.complete();
            try {
              const cut = await Promise.race([deletionEntered.promise, completion]);
              expect(cut).toMatchObject({ kind: 'sandbox.delete', requestId: expect.any(String) });
              expect(await readAttachment()).toEqual(beforeClose);
              expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).phase).not.toBe(
                'closed'
              );
            } finally {
              finishDeletion.resolve();
              await completion.catch(() => undefined);
            }
            expect((await completion).startedTurns).toHaveLength(1);
            expect(commands.filter((command) => command.operation === 'session.close')).toEqual([]);
            expect(native.effects.filter(({ kind }) => kind === 'sandbox.delete')).toHaveLength(1);
            expect(await readAttachment()).toMatchObject({ currentSandboxBindingRef: null });
            expect(native.executor.releaseResults).toContainEqual(
              expect.objectContaining({
                attemptId,
                state: 'released',
                fenceRef: expect.any(String),
              })
            );
            expect(store.getTurnById(turnId).status).toBe('completed');
            return;
          }
          expect((await admitted.complete()).startedTurns).toHaveLength(1);
          expect(store.getTurnById(turnId)).toMatchObject({ status: 'completed' });
          expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
            phase: 'closed',
            fenceRef: expect.any(String),
          });
          expect(native.executor.releaseResults[index]).toMatchObject({
            attemptId,
            inputRef: pkg.snapshotId,
            state: 'released',
            fenceRef: expect.any(String),
          });
          const resident = (await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [
            entry,
          ]))!;
          expect(threadProof(dataRoot, entry)).toMatchObject({
            turnId,
            launchId,
            nativeHandleDigest: 'a'.repeat(64),
          });
          expect(resident).toMatchObject({
            id: launchId,
            occupiedTurnId: null,
            nativeHandleDigest: 'a'.repeat(64),
            retainedStorage: expect.any(Object),
          });
          if (!index) {
            resume = { locator: resident.id, digest: resident.nativeHandleDigest! };
            predecessorStorage = launch.retainedStorage;
          }
        } finally {
          await admitted.cleanup();
        }
      }
      const sessionIds = sharedAdapters
        ? labels.map((label) => testEntityId('launch', `agent-session-${label}`))
        : reusesSession
          ? [originalId]
          : [originalId, nextId];
      const operations: Record<string, number> = {};
      for (const command of commands) {
        expect(
          reusesSession
            ? ['session.open', 'session.inspect', 'turn.start']
            : ['session.open', 'session.inspect', 'session.close', 'turn.start']
        ).toContain(command.operation);
        expect(sessionIds).toContain(command.body.launchId);
        const started = commands.find(
          (c) => c.operation === 'turn.start' && c.body.launchId === command.body.launchId
        )!;
        expect(command.harnessInstanceId).toBe(started.harnessInstanceId);
        expect(command.body.harnessHandleId).toBe(started.body.harnessHandleId);
        operations[command.operation] = (operations[command.operation] ?? 0) + 1;
      }
      expect(operations).toMatchObject(
        sharedAdapters
          ? { 'session.open': 3, 'session.close': 2, 'turn.start': 3 }
          : reusesSession
            ? { 'session.open': 1, 'turn.start': 2 }
            : { 'session.open': 2, 'session.close': 1, 'turn.start': 2 }
      );
      if (!reusesSession && !sharedAdapters) {
        expect(
          commands.find((command) => command.operation === 'session.close')!.body
        ).toMatchObject({
          launchId: originalId,
          harnessHandleId: commands[0]!.body.harnessHandleId,
        });
      }
      expect(new Set(commands.map((command) => command.operationId)).size).toBe(commands.length);
      if (sharedAdapters) {
        const starts = commands.filter((command) => command.operation === 'turn.start');
        expect(new Set(starts.map((command) => command.harnessInstanceId)).size).toBe(3);
        expect(starts[1]!.harnessInstanceId).not.toBe(starts[0]!.harnessInstanceId);
      } else {
        expect(new Set(commands.map((command) => command.harnessInstanceId)).size).toBe(1);
      }
      expect(new Set(commands.map((command) => command.body.harnessHandleId)).size).toBe(
        sharedAdapters ? 3 : reusesSession ? 1 : 2
      );
      expect(new Set(authorities).size).toBe(sharedAdapters ? 9 : 6);
      expect(new Set(loopbackAuthorities).size).toBe(sharedAdapters ? 6 : reusesSession ? 2 : 4);
      expect(
        store.getTurnById(
          testEntityId('tu', sharedAdapters ? `turn-${labels[0]}` : `turn_${labels[0]}`)
        ).status
      ).toBe('completed');
      expect(originalLaunch(dataRoot, originalPackage!.scope)).toEqual(launches[0]);
      expect([...new Set(launches.map((launch) => launch.launchId))]).toEqual(sessionIds);
      if (sharedAdapters) {
        for (const [index, label] of labels.entries()) {
          const scope = { workspaceId, threadId: testEntityId('th', `thread-${label}`) };
          expect(threadProof(dataRoot, scope)).toMatchObject({
            launchId: sessionIds[index],
            retainedStorage: launches[index]!.retainedStorage,
          });
        }
        expect(
          new Set(launches.map(({ retainedStorage }) => retainedStorage.storageRef)).size
        ).toBe(1);
        expect(
          new Set(launches.map(({ retainedStorage }) => retainedStorage.workSlotRef)).size
        ).toBe(3);
      } else {
        expect(
          await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [
            { workspaceId, threadId: initialThreadId },
          ])
        ).toMatchObject({
          id: sessionIds.at(-1),
          occupiedTurnId: null,
          nativeHandleDigest: resume!.digest,
        });
      }
      expect(native.executor.inputs).toEqual(
        sharedAdapters
          ? ['Run codex', 'Run opencode', 'Run codex-next']
          : ['Run fixture', 'Run next fixture']
      );
      const counts: Record<string, number> = {};
      for (const effect of native.effects) {
        counts[effect.kind] = (counts[effect.kind] ?? 0) + 1;
        if (effect.kind === 'image.acquire') {
          expect(effect.input).toEqual({ imageReference: imageDigest });
          expect(effect.requestId).toMatch(/^[0-9a-f]{64}$/);
        } else if (effect.kind === 'image.inspect' || effect.kind === 'sandbox.create') {
          expect(counts['image.acquire'] ?? 0).toBeGreaterThan(0);
          if (effect.kind === 'image.inspect') {
            expect(effect.input.imageDigest).toBe(imageDigest);
          } else {
            expect(counts['image.inspect'] ?? 0).toBeGreaterThan(0);
            expect(packages.has(String(effect.input.leaseId))).toBe(true);
            expect(effect.input.packageSnapshotId).toBe(packages.get(String(effect.input.leaseId)));
          }
        }
      }
      const allowedEffects = [
        'image.acquire',
        'image.inspect',
        'sandbox.create',
        'bridge.open',
        'reference.import',
        'workspace.collect',
        'file.export',
      ].sort();
      const retirementEffects = native.effects.filter(({ kind }) =>
        ['bridge.close', 'sandbox.delete'].includes(kind)
      );
      if (sharedAdapters) {
        expect(counts['sandbox.delete']).toBe(2);
        for (const kind of Object.keys(counts)) {
          expect([
            ...allowedEffects,
            'bridge.close',
            'sandbox.delete',
            'storage.inspect',
          ]).toContain(kind);
        }
      } else {
        expect(retirementEffects).toEqual([]);
        expect(Object.keys(counts).sort()).toEqual(allowedEffects);
      }
      expect(counts['image.acquire']).toBeGreaterThan(0);
      const launchedSandboxes = sharedAdapters ? 3 : 1;
      expect(counts).toMatchObject({
        'sandbox.create': launchedSandboxes,
        'bridge.open': launchedSandboxes,
      });
      expect(new Set(native.effects.map((effect) => effect.requestId)).size).toBe(
        native.effects.length
      );
    } finally {
      finishDeletion.resolve();
      holdDeletion.mockRestore();
      observation.mockRestore();
      resultObservation.mockRestore();
      await native.restore();
      await disposeTestStore(dataRoot);
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('resumed session.open refuses a resumed open that proves a different conversation', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-resume-open-'));
    const coreDb = createTestCoreDb(dataRoot);
    const userId = ensureLocalUser(coreDb);
    const workspaceId = 'ws_00000000-0000-7672-9133-5f5991b8c6ba';
    const threadId = 'th_00000000-0000-7180-88f8-8a00cdc67226';
    const turnId = testEntityId('tu', 'turn_resume_open');
    const launchId = testEntityId('launch', 'as_resume_open');
    const snapshotId = 'snapshot_resume_open';
    const attemptId = testEntityId('attempt', `lease-${snapshotId}`);
    const sandboxBindingRef = 'lease-binding:resume-open';
    const store = new FsStore({ dataRoot: coreDb.dataRoot });
    onTestFinished(async () => {
      await disposeTestStore(dataRoot);
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const fixture = createDemoWorkspaceForUser(userId);
    await store.importWorkspaceSnapshot({
      workspace: {
        ...fixture.workspace,
        id: workspaceId,
        counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
      },
      threads: [{ ...fixture.thread, id: threadId, owner: { kind: 'workspace', workspaceId } }],
      turns: [],
      knowledge: [],
      artifacts: [],
      itemRevisions: [],
      turnEvents: [],
      ...notebookImportFixture({ workspaceId, knowledge: [], userId }),
    });
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
    const config = loadRuntimeConfig(coreDb.dataRoot);
    await publishNativeTaskFixturePolicy(coreDb, config);
    const agentSetup = createTestAgentSetup();
    const nativeEnv = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
    await recordTestNativeRuntimeTarget(coreDb, 'target_resume_open', {
      identityId: 'identity_resume_open',
      allocationAt: '2026-09-06T00:00:00.000Z',
      readyAt: '2026-09-06T00:00:00.000Z',
      physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
    });
    let integrationRef = '';
    const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
      if (request.kind === 'image.acquire') return { digest: request.input.imageReference };
      if (request.kind === 'image.inspect') {
        return {
          releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
          digest: request.input.imageDigest,
          environmentDefaults: {
            defaultsDigest:
              'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
            values: {},
          },
          platform: { architecture: 'amd64', os: 'linux' },
          storageLayout: {
            family: 'openkit-worker',
            gid: 1000,
            targets: [
              { target: '/openkit/threads' },
              { target: '/sandbox' },
              { target: '/workspace' },
            ],
            uid: 1000,
            version: '1',
            workingDirectory: '/tmp/openkit-bootstrap',
          },
        };
      }
      if (request.kind === 'sandbox.create') {
        return stockCreateReceipt(request.input, TEST_NANOHOST_PHYSICAL_EPOCH).consumer;
      }
      if (request.kind === 'bridge.open') {
        const sandboxIdentity = createHash('sha256')
          .update(`${String(request.input.incarnationId)}\0${attemptId}`)
          .digest('hex')
          .slice(0, 24);
        integrationRef = `integration-binding-${sandboxIdentity}`;
        return { accepted: true, integrationReady: true, state: 'open' };
      }
      if (request.kind === 'workspace.collect') {
        return request.input.mode === 'baseline'
          ? {
              requestId: request.requestId,
              outcome: 'baseline',
              head: {
                tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
                manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
              },
            }
          : { requestId: request.requestId, outcome: 'no_new_head', unstable: false };
      }
      if (request.kind === 'reference.import') return { state: 'imported' };
      return { state: 'deleted' };
    };
    const sessionDispatch: NanoHostSessionDispatch = {
      effect: async (requestOrConnection, carriedRequest) =>
        peerEffect(carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest)),
      objectExchange: createModeledNanoHostObjectExchange({ effect: peerEffect }),
      async poll() {
        return null;
      },
      async result() {},
      async route() {
        throw new Error('Unexpected semantic route.');
      },
    };
    const runtime = createConfiguredWorkerLifecycleRuntime({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      coreDb,
      env: {},
      nanoHostRecovery: testNanoHostRecoveryJoins(nativeEnv),
      readRuntimeConfig: () => config,
      nanoHostSessionDispatch: sessionDispatch,
      workerControlGateway: new WorkerControlGateway(),
    });
    const backend = (
      runtime.turnExecutor as unknown as {
        readonly backend: WorkerGovernanceBackend & {
          requireAttemptId(packageSnapshotId: string): string;
        };
      }
    ).backend;
    backend.requireAttemptId = (packageSnapshotId) =>
      testEntityId('attempt', `lease-${packageSnapshotId}`);

    const requestId = testEntityId('tu', 'request_resume_open').slice(3);
    const basePackage = await resolveAgentEnvironmentPackage({
      coreDb,
      captureCoverage: { scope: 'server', value: 'off' },
      launchId,
      agentSetup,
      backend: { kind: 'openshell' },
      createdAt: '2026-08-21T00:00:00.000Z',
      requestId,
      triggerActor: { kind: 'user', id: userId },
      turn: {
        completedAt: null,
        configVersion: null,
        durationMs: null,
        error: null,
        id: turnId,
        items: [],
        startedAt: '2026-08-21T00:00:00.000Z',
        status: 'running',
        threadId,
        triggerActor: { kind: 'user', id: userId },
        owner: { kind: 'workspace', workspaceId },
      },
      turnInput: 'Run fixture',
      workspaceCwd: '/workspace',
      workspaceRoots: [],
    });
    delete basePackage.runtime.environment;
    const environmentPackage = AgentEnvironmentPackageSchema.parse({
      ...basePackage,
      runtime: {
        ...basePackage.runtime,
        image: { kind: 'reference', pullPolicy: 'never', ref: `sha256:${'1'.repeat(64)}` },
      },
      snapshotId,
    });
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:${attemptId}`,
      requestId: environmentPackage.scope.requestId,
      requestedAgentId: environmentPackage.agent.agentId,
      workspaceId,
      threadId,
      turnId,
      text: 'Run fixture',
      triggerActor: { kind: 'user', id: userId },
    });
    await publishAdmission(store, entry, 'Run fixture');
    await withWorkerWorkspaceMembership(
      coreDb,
      { mode: 'workspace', workspaceId, listMembers: true },
      async () => {
        recordTestExecutionAttempt(coreDb, {
          attemptId,
          backendId: 'nanohost',
          bindingRef: sandboxBindingRef,
          deadline: '2099-01-01T00:00:00.000Z',
          entry,
          inputRef: snapshotId,
          launchId,
          now: () => new Date().toISOString(),
        });
      }
    );
    const planned = await backend.planSession(environmentPackage);
    const workspaceDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
    try {
      await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        environmentPackage,
        createdAt: environmentPackage.createdAt,
      });
      const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
      const journalIntents = await prepareWorkerTurnJournalIntents(
        workspaceDb,
        environmentPackage,
        attempt,
        {
          backendKind: planned.backendKind,
          targetId: planned.runtimeTargetId,
          allocationRef: attempt.bindingRef,
        }
      );
      await store.updateTurn(
        turnId,
        { agentId: environmentPackage.agent.agentId },
        { journalIntents }
      );
    } finally {
      closeTestCoreDb(workspaceDb);
    }
    await recordWorkerBackendSessionMaterializing(coreDb, {
      identity: planned,
      backendVersion: '0.0.99',
      backendLineage: { kind: 'reference', imageRef: `sha256:${'1'.repeat(64)}` },
      lineage: { workspaceId, threadId, turnId },
      sandboxBindingRef,
    });

    const predecessorDigest = 'a'.repeat(64);
    const openedDigest = 'b'.repeat(64);
    const materialization = await backend.materialize(environmentPackage, {
      sandboxBindingRef,
      nativeResume: {
        digest: predecessorDigest,
        locator: testEntityId('launch', 'as_resume_predecessor'),
      },
      workspaceRoots: [],
    });
    const recordedDigests: string[] = [];
    await backend.bindNativeHandleRecorder?.(snapshotId, (digest) => {
      recordedDigests.push(digest);
    });

    const session = await readAdmittedBackendSession(coreDb, attemptId);
    const owner = currentAdmittedTestNanoHostOwner(coreDb);
    if (owner && session?.state === 'materializing') {
      await transitionWorkerBackendSessionState(coreDb, {
        attemptId,
        fromState: 'materializing',
        toState: 'materialized',
      });
    }
    if (owner && session && session.workspaceHandoffState !== 'complete') {
      await owner.backendSession({ kind: 'handoff', attemptId });
    }
    const target = await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
      targetId: session!.runtimeTargetId,
    });
    const placement = {
      runtimeTargetId: target!.targetId,
      identityId: target!.identityId,
      deploymentId: session!.deploymentId,
      physicalEpoch: session!.originPhysicalEpoch,
      connectionGeneration: target!.connectionGeneration,
      workspaceId,
      threadId,
      launchId,
    };
    const queued = Promise.withResolvers<void>();
    const originalQueue = harnessRecords.queueNanoHostHarnessOperation;
    const queueSpy = vi
      .spyOn(harnessRecords, 'queueNanoHostHarnessOperation')
      .mockImplementation(async (...args) => {
        const sequence = await originalQueue(...args);
        queued.resolve();
        return sequence;
      });
    onTestFinished(() => queueSpy.mockRestore());

    let launchError: unknown;
    const launch = (async () => {
      const wsForPrepare = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
      try {
        await backend.prepareLaunch(materialization, wsForPrepare);
      } finally {
        closeTestCoreDb(wsForPrepare);
      }
      retainPreparedTestNanoHostSubmission(coreDb, {
        admission: entry,
        attemptId,
        targetId: placement.runtimeTargetId,
        generation: String(placement.connectionGeneration),
        observedAt: new Date().toISOString(),
        authorityRefs: [entry.queueEntryId, commandInputHash(placement)],
      });
      const submission = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
      const observation = await backend.submit({
        ...schedulerExecutionCorrelation(submission),
        deadline: submission.deadline!,
      });
      expect(acceptSchedulerExecutionObservation(coreDb, observation)).not.toBeNull();
      return observation;
    })();
    void launch.catch((error) => {
      launchError = error;
    });

    const dispatchFirstCommand = async () => ({
      command: integrationRef
        ? await dispatchNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: integrationRef,
          })
        : null,
      integrationRef,
    });
    let polled = await dispatchFirstCommand();
    for (let i = 0; !polled.command && !launchError && i < 100; i += 1) {
      await Promise.race([queued.promise, new Promise((resolve) => setTimeout(resolve, 25))]);
      polled = await dispatchFirstCommand();
    }
    if (launchError) throw launchError;
    const { command: open } = polled;
    if (!open || open.operation !== 'session.open') {
      throw new Error('Expected queued session.open Harness command.');
    }
    await runtime.acceptNanoHostHarnessCommand(open);
    const result = {
      body: {
        maxActiveTurns: 20,
        nativeHandleDigest: openedDigest,
        nativeHandleState: 'ready',
        state: 'open',
      },
      disposition: 'succeeded' as const,
      harnessInstanceId: open.harnessInstanceId,
      operationId: open.operationId,
      schemaVersion: 2 as const,
      sequence: open.sequence,
    };
    await settleNanoHostHarnessOperation(coreDb, {
      result,
      sandboxIntegrationBindingRef: integrationRef,
      timestamp: '2026-09-06T00:00:01.000Z',
    });
    await runtime.acceptNanoHostHarnessResult(result);

    expect(open.body).toMatchObject({
      resume: {
        digest: predecessorDigest,
        locator: testEntityId('launch', 'as_resume_predecessor'),
      },
    });
    await expect(launch).rejects.toThrow('session.open result is incompatible');
    expect(recordedDigests).toEqual([]);
  });

  // Four durable admissions need the same runner budget as adjacent lifecycle fixtures.
  it('dispatches distinct Thread Sandboxes when OpenCode returns after DeepSeek eviction', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-supply-eviction-');
    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceId = DEMO_WORKSPACE_ID;
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    const manifests = ['opencode', 'deepseek'].map(
      (adapter) =>
        createTestAgentSetup({
          adapter,
          agentId: `agent_${adapter}`,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        }).manifest
    );
    for (const manifest of manifests) await admitFactoryNativeEnvironment(coreDb, manifest);
    const readRuntimeConfig = () =>
      createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(coreDb.dataRoot),
        agentManifests: manifests,
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Thread eviction',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig });
    const commands: { operation: string; launchId: unknown }[] = [];
    const accept = native.runtime.acceptNanoHostHarnessCommand.bind(native.runtime);
    const received = vi
      .spyOn(native.runtime, 'acceptNanoHostHarnessCommand')
      .mockImplementation(async (command) => {
        const wire = await accept(command);
        commands.push({ operation: wire.operation, launchId: wire.body.launchId });
        return wire;
      });
    try {
      let previousSandbox: unknown;
      let previousSession: string | undefined;
      const sandboxIds: unknown[] = [];
      for (const [index, agent] of [0, 1, 0, 1].entries()) {
        const manifest = manifests[agent]!;
        const thread = await store.createThread(workspaceId, `Replacement ${index}`);
        const attemptId = testEntityId('attempt', `eviction_owner_${index}`);
        const launchId = testEntityId('launch', `eviction_owner_${index}`);
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${attemptId}`,
          requestId: testEntityId('tu', `eviction_request_${index}`).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId: thread.id,
          turnId: testEntityId('tu', `eviction_turn_${index}`),
          text: 'Complete a reusable Turn',
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        await publishFactoryAdmission(store, entry);
        const before = native.effects.length;
        const beforeCommands = commands.length;
        const admitted = await native.admitTurn(entry, {
          attemptId,
          launchId,
          candidateLaunchId: launchId,
        });
        try {
          const start = [
            { operation: 'session.open', launchId },
            { operation: 'turn.start', launchId },
          ];
          expect(commands.slice(beforeCommands)).toEqual(
            index === 0
              ? start
              : [{ operation: 'session.close', launchId: previousSession }, ...start]
          );
          previousSession = launchId;
          const placement = native.effects.slice(before);
          const physical = placement.filter(({ kind }) =>
            ['bridge.close', 'sandbox.delete', 'sandbox.create'].includes(kind)
          );
          expect(physical.map(({ kind }) => kind)).toEqual(
            index === 0 ? ['sandbox.create'] : ['bridge.close', 'sandbox.delete', 'sandbox.create']
          );
          if (index > 0) {
            expect(physical[0]!.input.sandboxId).toBe(previousSandbox);
            expect(physical[1]!.input.sandboxId).toBe(previousSandbox);
            const retirement = placement.filter(
              ({ kind, input }) =>
                (kind === 'workspace.collect' && input.mode === 'capture') ||
                [
                  'bridge.close',
                  'sandbox.delete',
                  'image.acquire',
                  'image.inspect',
                  'sandbox.create',
                ].includes(kind)
            );
            expect(retirement.map(({ kind }) => kind)).toEqual([
              'workspace.collect',
              'bridge.close',
              'sandbox.delete',
              'image.acquire',
              'image.inspect',
              'sandbox.create',
            ]);
          }
          previousSandbox = physical.at(-1)!.input.sandboxId;
          expect(previousSandbox).toEqual(expect.any(String));
          expect(sandboxIds).not.toContain(previousSandbox);
          sandboxIds.push(previousSandbox);
          const beforeCloseout = native.effects.length;
          const beforeInspection = commands.length;
          await admitted.complete();
          expect(commands.slice(beforeInspection)).toEqual([
            { operation: 'session.inspect', launchId },
          ]);
          expect(store.getTurnById(entry.turnId).status).toBe('completed');
          expect(store.getTurnLineage(store.getTurnById(entry.turnId))?.launchId).toBe(launchId);
          const closed = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
          expect(closed).toMatchObject({
            phase: 'closed',
            terminalCause: expect.any(String),
            outcomeRef: `turn:${entry.turnId}:completed`,
            fenceRef: expect.any(String),
          });
          expect(
            native.effects.slice(beforeCloseout).some(({ kind }) => kind === 'sandbox.delete')
          ).toBe(false);
          const resident = await readAdmittedNanoHostNamed(coreDb, 'nanohost.resident-worker', [
            entry,
          ]);
          expect(resident).toMatchObject({
            id: launchId,
            runId: attemptId,
            state: 'claimed',
            occupiedTurnId: null,
          });
          const snapshot = await readAdmittedResidentEvidenceSnapshot(coreDb, undefined);
          const bindingRow = (snapshot.runtimeBindings as Array<Record<string, unknown>>).find(
            (row) => row.launch_id === launchId && row.run_occurrence_id === attemptId
          );
          expect(bindingRow).toMatchObject({
            participant_state: 'claimed',
            cleanup_state: 'clean',
            occupied_turn_id: null,
            occupied_attempt_id: null,
          });
        } finally {
          await admitted.cleanup();
        }
      }
    } finally {
      received.mockRestore();
      await native.restore();
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it('retires the original writer after a refused warm member close without replay', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-supply-warm-close-');
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const workspaceId = DEMO_WORKSPACE_ID;
    const ownerUserId = ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    const thread = await store.createThread(workspaceId, 'Warm close fallback');
    const models = ['openai/gpt-5.2', 'openai/gpt-5.4'];
    let logicalModelId = models[0]!;
    const readRuntimeConfig = () => {
      const privateRoute = { providerProfileId: 'agent-openrouter', providerModel: logicalModelId };
      return createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(coreDb.dataRoot),
        agentManifests: [
          createTestAgentSetup({
            logicalModelId,
            privateRoute,
            imageRef: `sha256:${'a'.repeat(64)}`,
            requiredCapabilities: ['trusted-worker-inference-relay'],
          }).manifest,
        ],
        gatewayConfig: createTestGatewayConfig({ logicalModelId, privateRoute }),
        providerRegistry: new ProviderRegistry([
          { id: 'agent-openrouter', displayName: 'Warm close fallback', kind: 'local', models },
        ]),
      });
    };
    await admitFactoryNativeEnvironment(coreDb, readRuntimeConfig().agentManifests[0]!);
    const native = await createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig });
    const commands = vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand');
    const results = vi.spyOn(native.runtime, 'acceptNanoHostHarnessResult');
    const enteredDelete = Promise.withResolvers<NanoHostSessionEffectRequest>();
    const allowDelete = Promise.withResolvers<void>();
    const stopExchange = native.sessionDispatch.objectExchange!;
    const stopSandbox = stopExchange.stopSandboxObject.bind(stopExchange);
    const holdDelete = vi
      .spyOn(stopExchange, 'stopSandboxObject')
      .mockImplementation(async (request) => {
        const reply = await stopSandbox(request);
        enteredDelete.resolve({
          kind: 'sandbox.delete',
          requestId: request.deleteRequestId,
          input: {
            incarnationId: request.incarnationId,
            sandboxId: request.sandboxId,
            originPhysicalEpoch: request.originPhysicalEpoch,
          },
        });
        await allowDelete.promise;
        return reply;
      });
    const joins: Array<() => Promise<void>> = [];
    const admit = async (label: string) => {
      const manifest = readRuntimeConfig().agentManifests[0]!;
      await admitFactoryNativeEnvironment(coreDb, manifest);
      const attemptId = testEntityId('attempt', `warm_close_fallback_${label}`);
      const launchId = testEntityId('launch', `warm_close_fallback_${label}`);
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${attemptId}`,
        requestId: testEntityId('tu', `warm_close_fallback_request_${label}`).slice(3),
        requestedAgentId: manifest.id,
        workspaceId,
        threadId: thread.id,
        turnId: testEntityId('tu', `warm_close_fallback_turn_${label}`),
        text: `Run ${label} with the selected model.`,
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishFactoryAdmission(store, entry);
      const admitted = await native.admitTurn(entry, {
        attemptId,
        launchId,
        candidateLaunchId: launchId,
      });
      joins.push(admitted.cleanup);
      return admitted;
    };
    let c: ReturnType<typeof admit> | undefined;
    try {
      const a = await admit('a');
      await a.complete();
      const anchor = (await readAdmittedBackendSession(coreDb, a.attempt.attemptId))!;
      const incarnationId = nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId);
      const original = native.effects.find(({ kind }) => kind === 'sandbox.create')!;
      const storage = (await readAdmittedNanoHostNamed(coreDb, 'nanohost.sandbox-storage', [
        anchor.sandboxBindingRef,
      ]))!;
      const readResident = () =>
        readAdmittedNanoHostNamed(coreDb, 'nanohost.resident-worker', [
          { workspaceId, threadId: anchor.threadId },
        ]);
      const physical = () =>
        native.effects.filter(({ kind }) => ['bridge.close', 'sandbox.delete'].includes(kind));
      native.peerFaults.closeRefusal = 'conflict';
      logicalModelId = models[1]!;
      await expect(admit('b')).rejects.toThrow();
      expect(physical()).toEqual([]);
      expect(await readResident()).toMatchObject({
        incarnationId,
        state: 'closing',
      });
      native.peerFaults.closeRefusal = undefined;
      logicalModelId = models[0]!;
      c = admit('c');
      const cut = await Promise.race([
        enteredDelete.promise,
        c.then(
          () => 'admitted',
          () => 'refused'
        ),
      ]);
      if (typeof cut === 'string') throw new Error(`C ${cut} before the original physical Delete.`);
      const close = commands.mock.calls
        .map(([command]) => command)
        .filter(({ operation }) => operation === 'session.close');
      expect(close).toHaveLength(1);
      expect(results.mock.calls.map(([result]) => result)).toContainEqual(
        expect.objectContaining({
          operationId: close[0]!.operationId,
          disposition: 'refused',
          body: { reasonCode: 'conflict' },
        })
      );
      expect(
        physical().map(({ kind, input }) => [kind, input.incarnationId, input.sandboxId])
      ).toEqual([
        ['bridge.close', incarnationId, original.input.sandboxId],
        ['sandbox.delete', incarnationId, original.input.sandboxId],
      ]);
      expect(cut).toMatchObject({
        kind: 'sandbox.delete',
        input: { incarnationId, sandboxId: original.input.sandboxId },
      });
      expect(
        (
          await readAdmittedNanoHostNamed(coreDb, 'nanohost.close-sandbox', [
            anchor.sandboxBindingRef,
          ])
        )?.drainState
      ).toBe('draining');
      expect(await readResident()).toMatchObject({
        incarnationId,
        state: 'closing',
      });
      expect(await readFactoryStorageBinding(coreDb, storage.storageRef)).toMatchObject({
        state: 'attached',
        attachmentGeneration: storage.attachmentGeneration,
        currentSandboxBindingRef: anchor.sandboxBindingRef,
      });
      expect(native.effects.filter(({ kind }) => kind === 'sandbox.create')).toHaveLength(1);
      allowDelete.resolve();
      const successor = await c;
      expect(
        await readAdmittedNanoHostNamed(coreDb, 'nanohost.disposed-unused', [
          anchor.sandboxBindingRef,
          anchor.attemptId,
        ])
      ).toBe(true);
      expect(successor.attempt.disposition).toBe('accepted');
      const creates = native.effects.filter(({ kind }) => kind === 'sandbox.create');
      expect(creates).toHaveLength(2);
      expect(creates[1]!.input.incarnationId).not.toBe(incarnationId);
      expect(
        physical().map(({ kind, input }) => [kind, input.incarnationId, input.sandboxId])
      ).toEqual([
        ['bridge.close', incarnationId, original.input.sandboxId],
        ['sandbox.delete', incarnationId, original.input.sandboxId],
      ]);
      expect(
        commands.mock.calls.filter(([command]) => command.operation === 'session.close')
      ).toHaveLength(1);
    } finally {
      allowDelete.resolve();
      await c?.catch(() => undefined);
      for (const join of joins.reverse()) await join();
      holdDelete.mockRestore();
      results.mockRestore();
      commands.mockRestore();
      await native.restore();
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    }
  }, 60_000);
});
