import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { type AgentEnvironmentPackage, WorkspaceConfigSchema } from '@openkit/config-schema';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { runSchedulerDispatchLoop } from '../runtime/scheduler-dispatch-loop.js';
import { getWorkerControlAcceptedFinalStatus } from '../runtime/worker-control-records.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-turn-executor.js';
import {
  currentAdmittedTestNanoHostOwner,
  readAdmittedBackendSession,
  readTestEvidence,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createAppWithWorkspaceAuthority } from '../test-support/app.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  createNativeFactoryCoreDb,
  originalLaunch,
  publishFactoryAdmission,
  readFactoryResidentWorker,
  readFactoryStorageBinding,
} from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import { testVolumeAllocation } from '../test-support/sandbox-volume-fixture.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createVaultGrant, getVaultGrant } from '../vault/vault-grants.js';
import { createVaultReference, getVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { listVaultUseRecords } from '../vault/vault-use-records.js';
import { listVaultInjectionPlans } from '../vault-injection-plans.js';
import { listVaultInjectionReceipts } from '../vault-injection-receipts.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openWorkspaceReadDb } from './db.js';
import { readPublishedTurnRun } from './work-turn-admission-read.js';

describe('worker vault runtime-env revocation', () => {
  const createdRoots: string[] = [];

  afterAll(async () => {
    await shutdownControlStoreWorkerClient();
    for (const root of createdRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { route: 'grant', binding: 'busy', cleanupUnknown: false },
    { route: 'reference', binding: 'idle', cleanupUnknown: false },
    { route: 'server-reference', binding: 'idle', cleanupUnknown: false },
    { route: 'narrow', binding: 'idle', cleanupUnknown: false },
    { route: 'grant', binding: 'idle', cleanupUnknown: true },
    { route: 'grant', binding: 'launching', cleanupUnknown: false },
    { route: 'grant', binding: 'idle-after-no-effect', cleanupUnknown: false },
    { route: 'grant', binding: 'sibling-closeout', cleanupUnknown: false },
    { route: 'grant', binding: 'sibling-late-drain', cleanupUnknown: false },
  ] as const)(
    'closes runtime-env exposure through public $route revocation ($binding, unknown cleanup: $cleanupUnknown)',
    async ({ route, binding, cleanupUnknown }) => {
      const coreDb = await createNativeFactoryCoreDb('openkit-vault-revoke-');
      createdRoots.push(coreDb.dataRoot);
      const ownerUserId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      const workspaceId = DEMO_WORKSPACE_ID;
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
      const label = `credential-revoke-${route}-${binding}-${cleanupUnknown}`;
      const serverReference = route === 'server-reference';
      const owner = serverReference
        ? { ownerScope: 'server' as const }
        : { ownerScope: 'workspace' as const, workspaceId };
      const referenceId = testEntityId('vault', label);
      const grantId = testEntityId('grant', label);
      const launchId = testEntityId('launch', label);
      const attemptId = testEntityId('attempt', label);
      const secret = 'private-runtime-revocation-canary';
      const vaultUnlockState = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(coreDb.dataRoot, 'server', 'vault'),
      });
      vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 27) });
      vaultUnlockState.backend().store({
        referenceId,
        material: secret,
        metadata: owner,
      });
      await createVaultReference(coreDb, {
        referenceId,
        ...owner,
        displayName: serverReference ? 'Shared MCP credential' : 'Runtime revocation fixture',
        secretKind: serverReference ? 'mcp-credential' : 'github-token',
        backendKind: 'encrypted-file',
        backendLocator: serverReference
          ? `encrypted-file://server/vault/${referenceId}`
          : `encrypted-file://workspace/${workspaceId}/vault/${referenceId}`,
      });
      await createVaultGrant(coreDb, {
        grantId,
        vaultReferenceId: referenceId,
        ...owner,
        allowedInjectionPaths: ['runtime-env'],
        lifetime: serverReference ? 'launch' : 'workspace',
        ...(serverReference ? { targetLaunchId: launchId } : {}),
      });
      const setup = createTestAgentSetup({
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const runtimeConfig = loadRuntimeConfig(coreDb.dataRoot);
      const configuration = createInMemoryRuntimeConfigSnapshot({
        ...runtimeConfig,
        agentManifests: [
          {
            ...setup.manifest,
            sandbox: {
              ...setup.manifest.sandbox,
              credentialDeclarations: serverReference
                ? [
                    {
                      id: 'revocable_token',
                      vaultGrantId: grantId,
                      visibility: 'runtime-env',
                      targetEnvVarName: 'GITHUB_TOKEN',
                    },
                  ]
                : [
                    {
                      id: 'revocable_token',
                      requirementId: 'revocable-token',
                      purpose: 'Exercise Workspace credential revocation on a native resident.',
                      required: true,
                      visibility: 'runtime-env',
                      targetEnvVarName: 'GITHUB_TOKEN',
                    },
                  ],
            },
          },
        ],
        workspaceConfigs: [
          ...runtimeConfig.workspaceConfigs.filter((entry) => entry.workspaceId !== workspaceId),
          {
            workspaceId,
            path: join(coreDb.dataRoot, 'workspaces', workspaceId, 'workspace.yaml'),
            config: WorkspaceConfigSchema.parse({
              schemaVersion: 1,
              workspace: {
                name: 'Runtime revocation fixture',
                agents: [
                  {
                    agentId: setup.manifest.id,
                    credentialBindings: serverReference
                      ? []
                      : [{ requirementId: 'revocable-token', vaultGrantId: grantId }],
                  },
                ],
              },
            }),
          },
        ],
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Revocation fixture',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
        openKitConfig: {
          defaults: { defaultAgentId: setup.manifest.id },
          ...(binding === 'sibling-closeout' || binding === 'sibling-late-drain'
            ? { nanohost: { maxActiveTurnsPerSandbox: 2 } }
            : {}),
        },
      });
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => configuration,
        vaultBackend: () => vaultUnlockState.backend(),
      });
      // Revocation must commit its Sandbox admission drain through the admitted Native owner.
      const nativeOwner = currentAdmittedTestNanoHostOwner(coreDb)!;
      const harnessLifecycle = nativeOwner.harnessLifecycle.bind(nativeOwner);
      const committedDrains: string[] = [];
      const sandboxDrains = () =>
        readTestEvidence(coreDb, (sqlite) =>
          sqlite
            .prepare(
              `SELECT sandbox_binding_ref AS sandboxBindingRef,
                      origin_physical_epoch AS originPhysicalEpoch, drain_state AS drainState
               FROM sandbox_runtime_records ORDER BY sandbox_runtime_id`
            )
            .all()
        );
      // The durable Native rows right after each admitted drain ACK. A zero-row UPDATE also returns.
      const drainReadbacks: unknown[] = [];
      const drains = vi.spyOn(nativeOwner, 'harnessLifecycle').mockImplementation(async (input) => {
        await harnessLifecycle(input);
        if (input.kind !== 'sandbox.drain') return;
        committedDrains.push(input.sandboxBindingRef);
        drainReadbacks.push({
          sandboxBindingRef: input.sandboxBindingRef,
          originPhysicalEpoch: input.originPhysicalEpoch,
          sandboxes: sandboxDrains(),
          attemptPhase: attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).phase,
          cancelledOrClosed: commands.mock.calls.some(
            ([command]) =>
              command.operation === 'turn.interrupt' || command.operation === 'session.close'
          ),
          sessions: [...native.outside.bindings.values()].flatMap((sessions) =>
            [...sessions.values()].map((session) => session.state)
          ),
        });
      });
      const acceptCommand = native.runtime.acceptNanoHostHarnessCommand.bind(native.runtime);
      const commands = vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand');
      const app = createAppWithWorkspaceAuthority({
        coreDb,
        dataRoot: coreDb.dataRoot,
        store,
        turnExecutor: native.executor,
        runtimeConfigManager: createRuntimeConfigManager({
          dataRoot: coreDb.dataRoot,
          initialSnapshot: configuration,
        }),
        fileAdmission: native.fileAdmission,
        workerControlGateway: native.workerControlGateway,
        vaultUnlockState,
      });
      let admitted: Awaited<ReturnType<typeof native.admitTurn>> | undefined;

      try {
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${label}`,
          requestId: testEntityId('tu', `request-${label}`).slice(3),
          requestedAgentId: setup.manifest.id,
          workspaceId,
          threadId: DEMO_THREAD_ID,
          turnId: testEntityId('tu', label),
          text: 'Keep the credential-bearing resident binding available.',
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        await publishFactoryAdmission(store, entry);
        if (binding === 'launching') {
          const submitEntered = Promise.withResolvers<void>();
          const allowSubmit = Promise.withResolvers<void>();
          let held = false;
          commands.mockImplementation(async (command) => {
            const wire = await acceptCommand(command);
            if (command.operation === 'turn.start' && !held) {
              held = true;
              submitEntered.resolve();
              await allowSubmit.promise;
            }
            return wire;
          });
          const admission = native.admitTurn(entry, {
            attemptId,
            launchId,
            candidateLaunchId: launchId,
          });
          void admission.catch(() => undefined);
          let revocation: Promise<Response> | undefined;
          try {
            await Promise.race([
              submitEntered.promise,
              admission.then(() => {
                throw new Error('The native submission did not reach the held boundary.');
              }),
            ]);
            const opened = await commands.mock.results.find(
              (result, index) =>
                result.type === 'return' &&
                commands.mock.calls[index]![0].operation === 'session.open'
            )!.value;
            expect(opened.body.runtimeEnvironment).toEqual({ GITHUB_TOKEN: secret });
            expect(
              [...native.outside.bindings.values()].flatMap((sessions) => [...sessions.values()])
            ).toEqual([expect.objectContaining({ state: 'open' })]);
            // The exact original Sandbox that holds the exposed environment, still accepting.
            const [exposed, ...otherSandboxes] = sandboxDrains() as {
              sandboxBindingRef: string;
              originPhysicalEpoch: string;
              drainState: string;
            }[];
            expect(otherSandboxes).toEqual([]);
            expect(exposed).toMatchObject({ drainState: 'accepting' });
            const sandboxByBinding = (bindingRef: string) =>
              readTestEvidence(
                coreDb,
                (sqlite) =>
                  sqlite
                    .prepare('SELECT * FROM sandbox_runtime_records WHERE sandbox_binding_ref = ?')
                    .get(bindingRef) as
                    | {
                        sandbox_runtime_id: string;
                        runtime_target_id: string;
                        origin_physical_epoch: string;
                        lifecycle_state: string;
                      }
                    | undefined
              );
            const original = sandboxByBinding(exposed!.sandboxBindingRef)!;
            const claims = () =>
              readTestEvidence(
                coreDb,
                (sqlite) =>
                  sqlite
                    .prepare(
                      `SELECT participant_id AS id, state FROM sandbox_participants
               WHERE sandbox_incarnation = ? ORDER BY participant_id`
                    )
                    .all(original.sandbox_runtime_id) as { id: string; state: string }[]
              );
            const originalClaims = claims();
            expect(originalClaims).toMatchObject([{ state: 'claimed' }]);
            const timestamp = new Date().toISOString();
            const sibling = testVolumeAllocation(exposed!.originPhysicalEpoch, timestamp);
            // Stage a second Ready incarnation on this Host in the real Native census. No second
            // provider Create is fabricated or claimed by this test.
            sandboxFixture(coreDb)('stage', {
              slots: 2,
              allocation: {
                ...sibling.sandboxAllocation,
                runtimeTargetId: original.runtime_target_id,
                timestamp,
              },
              settle: {
                sandboxBindingRef: sibling.sandboxBindingRef,
                originPhysicalEpoch: exposed!.originPhysicalEpoch,
                outcome: 'ready',
                timestamp,
              },
            });
            const readySibling = sandboxByBinding(sibling.sandboxBindingRef);
            expect(readySibling).toMatchObject({ lifecycle_state: 'open' });
            const beforeDrain = sandboxDrains() as NonNullable<typeof exposed>[];
            expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
            const plans = listVaultInjectionPlans(coreDb);
            expect(plans).toEqual([
              expect.objectContaining({ grantId, injectionVisibility: 'runtime-env' }),
            ]);
            let successWithLiveExposure = false;
            revocation = app
              .request(
                ...operationRequest(
                  'vault.grant-revoke',
                  {},
                  {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ workspaceId, grantId }),
                  }
                )
              )
              .then((response) => {
                // Core Vault lifecycle 5/7: no receipt is not proof that the exposed binding is absent.
                successWithLiveExposure =
                  response.ok &&
                  [...native.outside.bindings.values()].some((sessions) =>
                    [...sessions.values()].some((session) => session.state !== 'closed')
                  );
                return response;
              });
            void revocation.catch(() => undefined);
            await vi.waitFor(() => expect(getVaultGrant(coreDb, grantId)?.status).toBe('revoked'));
            await vi.waitFor(() => expect(committedDrains).toContain(exposed!.sandboxBindingRef));
            allowSubmit.resolve();
            // The peer can report its final only after it accepts start or records refusal.
            await native.executionFor(entry.turnId).launched.promise.catch(() => undefined);
            native.executionFor(entry.turnId).completion.resolve();
            admitted = await admission.catch(() => undefined);
            const response = await revocation;
            await admitted?.execution.catch(() => undefined);
            expect(successWithLiveExposure).toBe(false);
            expect(
              listVaultInjectionReceipts(coreDb).filter(
                (receipt) => receipt.grantId === grantId && receipt.revocationStatus === 'active'
              )
            ).toEqual([]);
            for (const { status: _projection, ...plan } of plans) {
              expect(listVaultInjectionPlans(coreDb)).toEqual(
                expect.arrayContaining([expect.objectContaining(plan)])
              );
            }
            // The exact original Sandbox and Epoch are durably draining after the admitted ACK,
            // before attempt cancellation, session close or physical cleanup.
            expect(drainReadbacks).toContainEqual({
              sandboxBindingRef: exposed!.sandboxBindingRef,
              originPhysicalEpoch: exposed!.originPhysicalEpoch,
              sandboxes: beforeDrain.map((row) =>
                row.sandboxBindingRef === exposed!.sandboxBindingRef
                  ? { ...row, drainState: 'draining' }
                  : row
              ),
              attemptPhase: 'open',
              cancelledOrClosed: false,
              // The one outside session is still live. It is open or running, by when the held
              // Turn start returned; it is never interrupted or closed before this drain.
              sessions: [expect.stringMatching(/^(open|running)$/)],
            });
            expect(response.status, await response.clone().text()).toBe(200);
            expect(
              [...native.outside.bindings.values()].flatMap((sessions) => [...sessions.values()])
            ).toEqual([expect.objectContaining({ state: 'closed' })]);
            expect(sandboxByBinding(exposed!.sandboxBindingRef)).toMatchObject({
              sandbox_runtime_id: original.sandbox_runtime_id,
              runtime_target_id: original.runtime_target_id,
              origin_physical_epoch: exposed!.originPhysicalEpoch,
              lifecycle_state: 'stopped',
            });
            expect(claims()).toEqual(originalClaims.map(({ id }) => ({ id, state: 'disposed' })));
            expect(sandboxByBinding(sibling.sandboxBindingRef)).toEqual(readySibling);
            expect(originalLaunch(coreDb, entry).launchId).toBe(launchId);
            expect(await readFactoryResidentWorker(coreDb, entry)).toBeNull();
            expect(JSON.stringify(await response.json())).not.toContain(secret);
          } finally {
            allowSubmit.resolve();
            native.executionFor(entry.turnId).completion.resolve();
            admitted ??= await admission.catch(() => undefined);
            await revocation?.catch(() => undefined);
          }
          return;
        }
        admitted = await native.admitTurn(entry, {
          attemptId,
          launchId,
          candidateLaunchId: launchId,
        });
        await vi.waitFor(() => expect(listVaultInjectionReceipts(coreDb)).toHaveLength(1));
        const receipts = listVaultInjectionReceipts(coreDb);
        expect(receipts).toEqual([
          expect.objectContaining({ grantId, launchId, revocationStatus: 'active' }),
        ]);
        const opened = await commands.mock.results.find(
          (result, index) =>
            result.type === 'return' && commands.mock.calls[index]![0].operation === 'session.open'
        )!.value;
        expect(opened.body.runtimeEnvironment).toEqual({ GITHUB_TOKEN: secret });
        const exposedStorage = (await readFactoryStorageBinding(
          coreDb,
          originalLaunch(coreDb, entry).retainedStorage!.storageRef
        ))!;
        const exposedSandboxRef = exposedStorage.currentSandboxBindingRef;
        expect(exposedSandboxRef).toEqual(expect.any(String));
        const expectStopped = () => {
          const rows = readTestEvidence(coreDb, (sqlite) =>
            sqlite
              .prepare(
                'SELECT sandbox_binding_ref AS bindingRef, lifecycle_state AS state FROM sandbox_runtime_records'
              )
              .all()
          );
          expect(rows).toEqual([{ bindingRef: exposedSandboxRef, state: 'stopped' }]);
        };
        const idle = binding === 'idle' || binding === 'idle-after-no-effect';
        if (idle) {
          await admitted.complete();
          expect(await readFactoryResidentWorker(coreDb, entry)).toBeNull();
        } else {
          expect(await readFactoryResidentWorker(coreDb, entry)).toMatchObject({
            id: launchId,
            occupiedTurnId: entry.turnId,
          });
        }
        // Terminal cleanup of an exposed runtime-env Sandbox stops it (M7) before revocation.
        expect(
          [...native.outside.bindings.values()].flatMap((sessions) => [...sessions.values()])
        ).toEqual([expect.objectContaining({ state: idle ? 'closed' : 'running' })]);
        if (binding === 'sibling-closeout' || binding === 'sibling-late-drain') {
          const lateDrain = binding === 'sibling-late-drain';
          const siblingThread = await store.createThread(
            workspaceId,
            'Owned revocation sibling',
            testEntityId('th', `${label}-sibling`)
          );
          const storage = (await readFactoryStorageBinding(
            coreDb,
            originalLaunch(coreDb, entry).retainedStorage!.storageRef
          ))!;
          const siblingLaunchId = testEntityId('launch', `${label}-sibling`);
          const siblingAttemptId = testEntityId('attempt', `${label}-sibling`);
          const siblingEntry = await createTestQueueEntry(coreDb, {
            ...entry,
            queueEntryId: `queue:${label}-sibling`,
            requestId: testEntityId('tu', `request-${label}-sibling`).slice(3),
            threadId: siblingThread.id,
            turnId: testEntityId('tu', `${label}-sibling`),
            text: 'Retain an independent cancellation and collection owner in the same Sandbox.',
            workerStorageChoice: {
              kind: 'selected',
              storageRef: storage.storageRef,
              expectedRevision: storage.revision,
              purpose: 'work',
              goalId: null,
              taskId: null,
            },
          });
          await publishFactoryAdmission(store, siblingEntry);
          const beforeAdmissionEffects = native.effects.length;
          const deferred = await runSchedulerDispatchLoop({
            coreDb,
            store,
            turnExecutor: native.executor,
            executionBackend: native.executor.executionBackend as WorkerGovernanceBackend,
            agentManifests: configuration.agentManifests,
            gatewayConfig: configuration.gatewayConfig,
            providerRegistry: configuration.providerRegistry,
            workspaceConfigs: configuration.workspaceConfigs,
            workspaceMcpServerCatalogs: configuration.workspaceMcpServerCatalogs,
            maxDispatches: 1,
            createAttemptId: () => siblingAttemptId,
            createLaunchId: () => siblingLaunchId,
          });
          expect(deferred).toMatchObject({
            startedTurns: [],
            terminalResult: { status: 'queued', reason: 'thread-busy' },
          });
          expect(native.effects).toHaveLength(beforeAdmissionEffects);
          expect(listVaultInjectionReceipts(coreDb).map((receipt) => receipt.launchId)).toEqual([
            launchId,
          ]);
          expect(await readFactoryResidentWorker(coreDb, siblingEntry)).toBeNull();
          const backend = native.executor.executionBackend as WorkerGovernanceBackend;
          const collect = backend.collectTranscript.bind(backend);
          const firstCloseoutPaused = Promise.withResolvers<void>();
          const releaseFirst = Promise.withResolvers<void>();
          const collection = vi
            .spyOn(backend, 'collectTranscript')
            .mockImplementation(async (...args) => {
              const transcript = await collect(...args);
              if (!lateDrain && args[0] === admitted!.pkg.snapshotId) {
                firstCloseoutPaused.resolve();
                await releaseFirst.promise;
              }
              return transcript;
            });
          const completeTurn = store.completeTurn.bind(store);
          const publication = lateDrain
            ? vi.spyOn(store, 'completeTurn').mockImplementation(async (...args) => {
                const turn = await completeTurn(...args);
                if (args[0] === entry.turnId) {
                  expect(store.getTurnById(entry.turnId).status).toBe('completed');
                  expect(await readAdmittedBackendSession(coreDb, attemptId)).toMatchObject({
                    state: 'cleaned',
                    physicalCleanedAt: expect.any(String),
                  });
                  expect(
                    attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)
                  ).toMatchObject({
                    phase: 'closing',
                    fenceRef: null,
                  });
                  expect(
                    readTestEvidence(coreDb, (sqlite) =>
                      sqlite
                        .prepare(`SELECT b.harness_handle_id
              FROM harness_handles b
              WHERE b.launch_id = ?`)
                        .get(launchId)
                    )
                  ).toBeUndefined();
                  // The one-shot stop has removed the live binding before this publication (M7).
                  firstCloseoutPaused.resolve();
                  await releaseFirst.promise;
                }
                return turn;
              })
            : undefined;
          let firstSettled = false;
          let firstCloseout: Promise<unknown> | undefined;
          let revocation: Promise<Response> | undefined;
          let publicResponse: Response | undefined;
          try {
            expect(
              readTestEvidence(coreDb, (sqlite) =>
                sqlite
                  .prepare(`SELECT h.sandbox_runtime_id AS sandboxRuntimeId,
            b.launch_id AS launchId FROM harness_handles b
            JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
            ORDER BY b.launch_id`)
                  .all()
              )
            ).toEqual(expect.arrayContaining([{ sandboxRuntimeId: expect.any(String), launchId }]));
            expect(
              readTestEvidence(coreDb, (sqlite) =>
                sqlite.prepare('SELECT COUNT(*) AS count FROM sandbox_runtime_records').get()
              )
            ).toEqual({ count: 1 });
            const originalReceipts = listVaultInjectionReceipts(coreDb);
            expect(originalReceipts.map((receipt) => receipt.launchId).sort()).toEqual([launchId]);
            firstCloseout = admitted.complete();
            void firstCloseout.then(
              () => {
                firstSettled = true;
              },
              () => {
                firstSettled = true;
              }
            );
            await Promise.race([firstCloseoutPaused.promise, firstCloseout]);
            expect(firstSettled).toBe(false);
            // Worker control records are Native-owned; read them on the admitted generation.
            const finalFor = (pkg: AgentEnvironmentPackage) =>
              readTestEvidence(coreDb, (sqlite) =>
                getWorkerControlAcceptedFinalStatus(
                  { sqlite },
                  { ...pkg.scope, packageSnapshotId: pkg.snapshotId }
                )
              );
            expect(finalFor(admitted.pkg)).toMatchObject({ status: 'completed' });
            const effectsBefore = native.effects.length;
            revocation = app
              .request(
                ...operationRequest(
                  'vault.grant-revoke',
                  {},
                  {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ workspaceId, grantId }),
                  }
                )
              )
              .then((response) => {
                publicResponse = response;
                return response;
              });
            void revocation.catch(() => undefined);
            await vi.waitFor(() => {
              expect(getVaultGrant(coreDb, grantId)?.status).toBe('revoked');
              const resident = readTestEvidence(coreDb, (sqlite) =>
                sqlite
                  .prepare(`SELECT drain_state AS drainState
              FROM sandbox_runtime_records WHERE sandbox_binding_ref = ?`)
                  .get(storage.currentSandboxBindingRef)
              ) as { drainState: string } | undefined;
              // The one-shot stop may already have removed the Sandbox (M7).
              expect(
                resident === undefined ||
                  resident.drainState === 'draining' ||
                  publicResponse !== undefined
              ).toBe(true);
            });
            // The original owner is still collecting/publishing. Revocation must
            // await that exact owner, despite the second Thread having no exposure.
            expect(publicResponse).toBeUndefined();
            expect(
              native.effects
                .slice(effectsBefore)
                .filter(
                  (effect) => effect.kind === 'bridge.close' || effect.kind === 'sandbox.delete'
                )
            ).toEqual([]);
            expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
              phase: 'closing',
              fenceRef: null,
            });
            releaseFirst.resolve();
            await firstCloseout;
            const response = await revocation;
            expect(store.getTurnById(entry.turnId).status).toBe('completed');
            expect(store.getTurnById(siblingEntry.turnId).status).toBe('pending');
            expect(finalFor(admitted.pkg)).toMatchObject({ status: 'completed' });
            // Vault Lifecycle And Failure Rules preserves runtime exposure as stale-session.
            expect(listVaultInjectionReceipts(coreDb)).toEqual(
              originalReceipts.map((receipt) => ({
                ...receipt,
                revocationStatus: 'stale-session',
              }))
            );
            // Healthy exact owners must close runtime-env residency across either admission-drain window.
            expect(response.status, await response.clone().text()).toBe(200);
            expect(
              [...native.outside.bindings.values()].flatMap((sessions) => [...sessions.values()])
            ).toEqual([expect.objectContaining({ state: 'closed' })]);
            expectStopped();
            expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
              phase: 'closed',
              fenceRef: expect.any(String),
            });
            expect(originalLaunch(coreDb, entry).launchId).toBe(launchId);
            expect(await readFactoryResidentWorker(coreDb, siblingEntry)).toBeNull();
            expect(
              store.getTurnLineage(store.getTurnById(siblingEntry.turnId))?.launchId
            ).toBeNull();
            expect(JSON.stringify(await response.json())).not.toContain(secret);
          } finally {
            releaseFirst.resolve();
            await firstCloseout?.catch(() => undefined);
            await revocation?.catch(() => undefined);
            publication?.mockRestore();
            collection.mockRestore();
          }
          return;
        }
        if (binding === 'idle-after-no-effect') {
          const failedAttemptId = testEntityId('attempt', `${label}-later`);
          const later = await createTestQueueEntry(coreDb, {
            ...entry,
            queueEntryId: `queue:${label}-later`,
            requestId: testEntityId('tu', `request-${label}-later`).slice(3),
            turnId: testEntityId('tu', `${label}-later`),
            text: 'Fail preparation after publication without touching the resident.',
          });
          await publishFactoryAdmission(store, later);
          const backend = native.executor.executionBackend as WorkerGovernanceBackend;
          const materialize = backend.materialize.bind(backend);
          const failure = new Error('Controlled failure after backend anchor publication.');
          let failedAtPublishedAnchor = false;
          let publishedLaunchId = '';
          const preparation = vi
            .spyOn(backend, 'materialize')
            .mockImplementationOnce(async (pkg, context) =>
              materialize(pkg, {
                ...context,
                beforeMaterialization: async (identity) => {
                  await context?.beforeMaterialization?.(identity);
                  const row = (await readAdmittedBackendSession(coreDb, failedAttemptId)) as
                    | { launchId?: string; packageSnapshotId?: string }
                    | undefined;
                  publishedLaunchId = row?.launchId ?? '';
                  // A later turn gets its own session. It does not enter the stopped resident (M7).
                  expect(publishedLaunchId).not.toBe('');
                  expect(publishedLaunchId).not.toBe(launchId);
                  expect(row?.packageSnapshotId).toContain(publishedLaunchId);
                  failedAtPublishedAnchor = true;
                  throw failure;
                },
              })
            );
          try {
            void native.executionFor(later.turnId).execution.catch(() => undefined);
            let laterError: unknown;
            try {
              await native.admitTurn(later, {
                attemptId: failedAttemptId,
                launchId,
                candidateLaunchId: testEntityId('launch', `${label}-unused`),
              });
            } catch (error) {
              laterError = error;
            }
            const laterMessage =
              laterError instanceof Error ? laterError.message : String(laterError);
            expect(laterMessage).toContain('Controlled failure after backend anchor publication.');
            expect(laterMessage).toContain('NanoHost cleanup has no original Sandbox creator.');
          } finally {
            preparation.mockRestore();
          }
          expect(failedAtPublishedAnchor).toBe(true);
          expect(store.getTurnLineage(store.getTurnById(later.turnId))?.launchId).toBe(
            publishedLaunchId
          );
          const db = openWorkspaceReadDb(coreDb.dataRoot, workspaceId);
          try {
            expect(readPublishedTurnRun(db.sqlite, later)).toBeNull();
          } finally {
            db.sqlite.close();
          }
          expect(attempts.requireSchedulerExecutionAttempt(coreDb, failedAttemptId)).toMatchObject({
            launchId: publishedLaunchId,
            phase: 'closed',
            disposition: 'not_accepted',
            operationId: null,
            deadline: null,
          });
          expect(
            Date.parse((await readAdmittedBackendSession(coreDb, failedAttemptId))!.createdAt)
          ).toBeGreaterThan(
            Date.parse((await readAdmittedBackendSession(coreDb, attemptId))!.createdAt)
          );
          expect(
            [...native.outside.bindings.values()].flatMap((sessions) => [...sessions.values()])
          ).toEqual([expect.objectContaining({ state: 'closed' })]);
        }
        const releasesBefore = native.executor.releaseResults.filter(
          (result) => result.state === 'released'
        );
        const attemptBefore = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
        const retainedStorage = originalLaunch(coreDb, entry).retainedStorage!;
        const storageBefore = (await readFactoryStorageBinding(
          coreDb,
          retainedStorage.storageRef
        ))!;
        if (cleanupUnknown) {
          // Scheduler Attempt, Reconnect, And Cleanup permits ordinary release with a safe resident.
          expect(attemptBefore).toMatchObject({ phase: 'closed', fenceRef: expect.any(String) });
          expect(releasesBefore).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                attemptId,
                state: 'released',
                fenceRef: attemptBefore.fenceRef,
              }),
            ])
          );
          // The one-shot stop released storage before this fault is installed (M7).
          expect(storageBefore.state).toBe('idle');
          expect(storageBefore.currentSandboxBindingRef).toBeNull();
        }
        native.peerFaults.closeRefusal = cleanupUnknown ? 'cleanup_required' : undefined;
        native.peerFaults.failSandboxDelete = cleanupUnknown;
        const operation = serverReference
          ? 'vault.server-mcp-secret-revoke'
          : route === 'reference'
            ? 'vault.secret-revoke'
            : route === 'narrow'
              ? 'vault.grant-narrow'
              : 'vault.grant-revoke';
        const usesBeforeRevocation = listVaultUseRecords(coreDb).map((use) => use.useId);
        const receiptIdsBeforeRevocation = receipts.map((receipt) => receipt.receiptId);
        const response = await app.request(
          ...operationRequest(
            operation,
            {},
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                ...(serverReference
                  ? { referenceId, requestId: testEntityId('tu', `${label}-revoke`).slice(3) }
                  : { workspaceId, ...(route === 'reference' ? { referenceId } : { grantId }) }),
                ...(route === 'narrow' ? { constraints: { targetLaunchId: launchId } } : {}),
              }),
            }
          )
        );
        // Vault lifecycle rules: durable revocation and immutable completion survive either runtime outcome.
        expect(getVaultGrant(coreDb, grantId)?.status).toBe('revoked');
        if (route === 'reference' || serverReference) {
          expect(getVaultReference(coreDb, referenceId)?.status).toBe('revoked');
        }
        expect(listVaultInjectionReceipts(coreDb)).toEqual(
          receipts.map((receipt) => ({ ...receipt, revocationStatus: 'stale-session' }))
        );
        if (cleanupUnknown) {
          // The delete fault is installed after the one-shot stop already consumed Delete (M7).
          expect(response.status, await response.clone().text()).toBe(200);
          expect(committedDrains).toContain(exposedSandboxRef);
          await admitted.execution.catch(() => undefined);
          for (const result of native.executor.releaseResults.filter(
            (release) => release.state === 'released'
          )) {
            expect(result).toMatchObject({ attemptId, fenceRef: attemptBefore.fenceRef });
          }
          expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
            phase: 'closed',
            fenceRef: attemptBefore.fenceRef,
            outcomeRef: attemptBefore.outcomeRef,
            terminalCause: attemptBefore.terminalCause,
          });
          expect(store.getTurnById(entry.turnId).status).toBe('completed');
          expect(native.effects.some((effect) => effect.kind === 'sandbox.delete')).toBe(true);
          expectStopped();
          expect(await readFactoryStorageBinding(coreDb, retainedStorage.storageRef)).toMatchObject(
            {
              state: 'idle',
              attachmentGeneration: storageBefore.attachmentGeneration,
              currentSandboxBindingRef: null,
            }
          );
          expect(
            [...native.outside.bindings.values()].flatMap((sessions) => [...sessions.values()])
          ).toEqual([expect.objectContaining({ state: 'closed' })]);
        } else if (binding === 'idle-after-no-effect') {
          expect(response.status, await response.clone().text()).toBe(409);
          await expect(response.clone().json()).resolves.toMatchObject({
            code: 'recovery_required',
            message: 'Vault revocation requires runtime inspection before a new request.',
          });
          // grant-revoke commits the revoked row before runtime cleanup returns 409.
          expect(getVaultGrant(coreDb, grantId)?.status).toBe('revoked');
          expect(listVaultUseRecords(coreDb).map((use) => use.useId)).toEqual(usesBeforeRevocation);
          expect(listVaultInjectionReceipts(coreDb).map((receipt) => receipt.receiptId)).toEqual(
            receiptIdsBeforeRevocation
          );
          // The original one-shot stop already removed the resident (M7).
          expect(storageBefore.currentSandboxBindingRef).toBeNull();
          expect(committedDrains).toContain(exposedSandboxRef);
          expect(
            [...native.outside.bindings.values()].flatMap((sessions) => [...sessions.values()])
          ).toEqual([expect.objectContaining({ state: 'closed' })]);
          expect(native.effects.some((effect) => effect.kind === 'sandbox.delete')).toBe(true);
          expectStopped();
          await admitted.execution.catch(() => undefined);
          expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
            phase: 'closed',
            fenceRef: expect.any(String),
          });
          expect(await readFactoryResidentWorker(coreDb, entry)).toBeNull();
        } else {
          expect(response.status, await response.clone().text()).toBe(200);
          if (idle) {
            expect(storageBefore.currentSandboxBindingRef).toBeNull();
            expect(committedDrains).toContain(exposedSandboxRef);
          } else {
            expect(committedDrains).toContain(storageBefore.currentSandboxBindingRef);
          }
          // Declaration Runtime Environment Visibility and Vault revocation acceptance require physical closure.
          expect(
            [...native.outside.bindings.values()].flatMap((sessions) => [...sessions.values()])
          ).toEqual([expect.objectContaining({ state: 'closed' })]);
          expect(native.effects.some((effect) => effect.kind === 'sandbox.delete')).toBe(true);
          expectStopped();
          await admitted.execution.catch(() => undefined);
          expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
            phase: 'closed',
            fenceRef: expect.any(String),
          });
          expect(await readFactoryResidentWorker(coreDb, entry)).toBeNull();
          if (binding === 'busy') {
            expect(store.getTurnById(entry.turnId).status).toBe('interrupted');
          }
        }
        expect(originalLaunch(coreDb, entry).launchId).toBe(launchId);
        expect(JSON.stringify(await response.json())).not.toContain(secret);
      } finally {
        native.peerFaults.closeRefusal = undefined;
        native.peerFaults.failSandboxDelete = false;
        await admitted?.cleanup();
        commands.mockRestore();
        drains.mockRestore();
        await native.restore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  );
});
