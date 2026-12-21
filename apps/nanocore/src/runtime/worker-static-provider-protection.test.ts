// Contract: docs/core/credentials.md and docs/core/policy.md: a static Provider starts only
// after governed exact protection through vault.binding-deliver; wrong-policy or unknown
// protection leaves injection receipts empty, blocks backend submission, and starts no Turn.
import { createHash, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { AuthoredAgentConfigSchema, WorkspaceConfigSchema } from '@openkit/config-schema';
import { deriveEntityId } from '@openkit/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { PolicyInterception } from '../policy/interception.js';
import { listExportableWorkspacePermissionDecisions } from '../policy/permission-decisions.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  ControlStoreWorkerError,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import * as coreJournalNative from '../storage/core-journal-native.js';
import type { CoreDb } from '../storage/db.js';
import { requireNanoHostSnapshot } from '../storage/nanohost-observation.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import {
  getVaultGrant,
  getVaultReference,
  listVaultInjectionReceipts,
} from '../storage/vault-native-codecs.js';
import { refuseWorkerFinalEvidence } from '../storage/worker-control-final-status-codecs.js';
import { readWorkspaceQueueInput } from '../storage/workspace-queue-inputs.js';
import { readAdmittedNanoHostNamed } from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createAppWithWorkspaceAuthority } from '../test-support/app.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  admitFactoryNativeEnvironment,
  createNativeFactoryCoreDb,
  originalLaunch,
} from '../test-support/native-factory-admission.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
} from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { admitSupplyResident } from '../test-support/worker-supply-resident.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createVaultGrant } from '../vault/vault-grants.js';
import { createVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { createVaultInjectionPlan, listVaultInjectionPlans } from '../vault-injection-plans.js';
import * as attempts from './execution-attempt-records.js';
import * as journalOwners from './execution-journal.js';
import type * as harnessRecords from './nanohost-harness.js';
import type { NanoHostSessionEffectRequest } from './nanohost-session-dispatch.js';
import * as schedulerOwners from './scheduler-dispatch-loop.js';
import { aepVaultGrantScope } from './worker-credential-authority.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';

describe('static Provider governed protection before Worker start', () => {
  it.each(['exact', 'wrong-policy', 'unknown-protection'] as const)(
    'starts a static Provider only after governed exact protection (%s)',
    async (fault) => {
      const grantId = testEntityId('grant', randomUUID());
      const referenceId = testEntityId('vault', randomUUID());
      const effects: NanoHostSessionEffectRequest[] = [];
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const material = randomUUID() + randomUUID();
      const shape = {
        id: 'static-http-bearer-fixture',
        credentialKey: 'EXAMPLE_TOKEN',
        endpoints: [
          { name: 'static_api', host: 'api.example.test', port: 443, binaries: ['/usr/bin/curl'] },
        ],
      };
      let vault: ReturnType<typeof createVaultUnlockState> | undefined;
      let core: CoreDb | undefined;
      let ownerStage = 'factory-setup';
      const planId = `plan_static_${randomUUID()}`;
      const receiptId = `receipt_static_${randomUUID()}`;
      const pending: unknown[] = [];
      let protectionObserved = false;
      let cleanupBackend: (() => Promise<void>) | undefined;
      let blockedSubmitObserved = false;
      let startCommands = 0;
      let restoreStartObservation: (() => void) | undefined;
      onTestFinished(() => {
        release.resolve();
        restoreStartObservation?.();
        vault?.lock();
      });

      const work = admitSupplyResident(`static_provider_${fault}`, {
        effects,
        wholeSandboxCleanup: fault === 'exact',
        providerAccessShapes: [shape],
        vaultBackend: () => vault!.backend(),
        onImport: async (request) => {
          const binding = request.input.providerBinding as Record<string, unknown> | undefined;
          if (!binding) return { state: 'imported' };
          protectionObserved = true;
          expect(JSON.stringify(request).includes(material)).toBe(false);
          expect(binding).toMatchObject({
            declarationId: 'static_provider',
            grantId,
            vaultReferenceId: referenceId,
            materialVersion: 1,
            accessShape: shape,
          });
          expect(binding.planId).toBe((pending[0] as Record<string, unknown>).planId);
          expect(binding.receiptId).toBe((pending[0] as Record<string, unknown>).receiptId);
          expect(startCommands).toBe(0);
          expect(effects.some((effect) => effect.kind === 'bridge.open')).toBe(false);
          expect(listVaultInjectionReceipts(core!)).toEqual([]);
          entered.resolve();
          await release.promise;
          if (fault === 'unknown-protection') return { state: 'imported' };
          const policyDigest = createHash('sha256')
            .update('admitted-static-provider-effective-policy')
            .digest('hex');
          return {
            state: 'imported',
            providerProtection: {
              declarationId: binding.declarationId,
              grantId,
              planId: binding.planId,
              receiptId: binding.receiptId,
              vaultReferenceId: referenceId,
              materialVersion: 1,
              mappingVersion: 1,
              openshellRelease: '0.1.10',
              profileDigest: createHash('sha256').update(JSON.stringify(shape)).digest('hex'),
              expectedPolicyDigest: policyDigest,
              observedPolicyDigest: fault === 'wrong-policy' ? '0'.repeat(64) : policyDigest,
              placeholderOnly: true,
              exposure: 'sandbox-provider',
            },
          };
        },
        configurePackage: async (pkg, db) => {
          core = db;
          const store = new FsStore({ dataRoot: db.dataRoot });
          vault = createVaultUnlockState({
            backendKind: 'encrypted-file',
            storeDir: join(db.dataRoot, 'vault'),
          });
          vault.unlock({
            masterKey: Buffer.from(
              randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
              'hex'
            ),
          });
          vault.backend().store({ referenceId, material, metadata: { ownerScope: 'server' } });
          ownerStage = 'reference-create';
          await createVaultReference(db, {
            referenceId,
            ownerScope: 'server',
            displayName: 'Synthetic static Provider',
            secretKind: 'opaque',
            backendKind: 'encrypted-file',
            backendLocator: `encrypted-file://server/vault/${referenceId}`,
          });
          ownerStage = 'grant-create';
          await createVaultGrant(db, {
            grantId,
            vaultReferenceId: referenceId,
            ownerScope: 'server',
            lifetime: 'launch',
            targetLaunchId: pkg.scope.launchId,
            allowedInjectionPaths: ['backend-provider'],
          });
          ownerStage = 'turn-create';
          const turn = await store.createTurn(
            pkg.scope.workspaceId,
            pkg.scope.threadId,
            'Use static Provider',
            pkg.scope.triggerActor,
            null,
            {
              turnId: pkg.scope.turnId,
              executorKind: 'worker',
              agentId: pkg.agent.agentId,
              launchId: pkg.scope.launchId,
              captureCoverage: { scope: 'server', value: 'on' },
            }
          );
          ownerStage = 'turn-update';
          await store.updateTurn(turn.id, { status: 'running' });
          pkg.credentials.declarations = [
            {
              id: 'static_provider',
              vaultGrantId: grantId,
              visibility: 'sandbox-provider',
              provider: {
                instanceId: 'static-provider-fixture',
                type: 'generic',
                credentialKey: shape.credentialKey,
                profileId: shape.id,
              },
            },
          ];
          pkg.vault.grants = [
            {
              id: grantId,
              scope: aepVaultGrantScope(getVaultGrant(db, grantId)!),
              vaultRefId: referenceId,
            },
          ];
          pkg.vault.references = [
            { id: referenceId, kind: 'secret-ref', secretRef: `vault://${referenceId}` },
          ];
          ownerStage = 'lineage-and-anchor';
        },
        materializationContext: async ({ coreDb, environmentPackage: pkg }) => {
          ownerStage = 'plan-create';
          await createVaultInjectionPlan(coreDb, {
            planId,
            grantId,
            packageSnapshotId: pkg.snapshotId,
            injectionVisibility: 'backend-provider',
            targetEnvVarName: shape.credentialKey,
            expirationBehavior: 'fail-closed',
            revocationBehavior:
              'terminate affected Sandbox; invalidate Epoch if deletion is unproved',
            redactionRule: 'reference-only',
            backendCapabilityRequirement: 'sandbox-provider:generic',
          });
          pending.push({
            declarationId: 'static_provider',
            grantId,
            planId,
            receiptId,
            vaultReferenceId: referenceId,
            materialVersion: 1,
            providerInstanceId: 'static-provider-fixture',
            providerType: 'generic',
            credentialKey: shape.credentialKey,
            profileId: shape.id,
            accessShape: shape,
          });
          ownerStage = 'materialize';
          return { providerCredentials: pending } as unknown as Parameters<
            WorkerGovernanceBackend['materialize']
          >[1];
        },
        beforeSubmit: async ({
          coreDb,
          environmentPackage: pkg,
          backend,
          runtime,
          materialization,
        }) => {
          ownerStage = 'governed-delivery';
          cleanupBackend = async () => backend.cleanupSession(await backend.planSession(pkg));
          const accept = runtime.acceptNanoHostHarnessCommand.bind(runtime);
          const observation = vi
            .spyOn(runtime, 'acceptNanoHostHarnessCommand')
            .mockImplementation(async (command) => {
              const result = await accept(command);
              if (command.operation === 'turn.start') startCommands += 1;
              return result;
            });
          restoreStartObservation = () => observation.mockRestore();
          const supply = pending[0] as Record<string, unknown>;
          expect(supply).toMatchObject({
            declarationId: 'static_provider',
            grantId,
            vaultReferenceId: referenceId,
            materialVersion: 1,
          });
          expect(Object.hasOwn(supply, 'credentialValue')).toBe(false);
          const store = new FsStore({ dataRoot: coreDb.dataRoot });
          const localUserId =
            pkg.scope.triggerActor.kind === 'user'
              ? pkg.scope.triggerActor.id
              : (pkg.scope.triggerActor.responsibleUserId ?? undefined);
          const app = createAppWithWorkspaceAuthority({
            coreDb,
            store,
            dataRoot: coreDb.dataRoot,
            turnExecutor: runtime.turnExecutor,
            ...(localUserId === undefined ? {} : { localUserId }),
            ...(vault === undefined ? {} : { vaultUnlockState: vault }),
            gatewayConfig: {
              ...loadRuntimeConfig(coreDb.dataRoot).gatewayConfig,
              providerAccessShapes: [shape],
            },
            policyInterception: new PolicyInterception(),
          });
          const requestId = randomUUID();
          const delivery = Promise.resolve(
            app.request(
              ...operationRequest(
                'vault.binding-deliver',
                {},
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    workspaceId: pkg.scope.workspaceId,
                    bindingThreadId: pkg.scope.threadId,
                    planId: supply.planId,
                    receiptId: supply.receiptId,
                    materialVersion: 1,
                    requestId,
                  }),
                }
              )
            )
          );
          await Promise.race([
            entered.promise,
            delivery.then(async (response) => {
              const body = await response.text();
              throw new Error(
                `Provider delivery settled before the actual private import (status=${response.status} body=${body}).`
              );
            }),
          ]);
          expect(startCommands).toBe(0);
          expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
          release.resolve();
          const response = await delivery;
          if (fault !== 'exact') {
            expect(response.ok).toBe(false);
            expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
            const wsPrepare = createTestWorkspaceDb(coreDb.dataRoot, pkg.scope.workspaceId);
            try {
              await expect(backend.prepareLaunch(materialization, wsPrepare)).rejects.toThrow();
            } finally {
              closeTestCoreDb(wsPrepare);
            }
            blockedSubmitObserved = true;
            expect(startCommands).toBe(0);
            expect(effects.some((effect) => effect.kind === 'bridge.open')).toBe(false);
            throw new Error('Static Provider protection control completed without start.');
          }
          expect(response.status).toBe(200);
          expect(listVaultInjectionReceipts(coreDb)).toEqual([
            expect.objectContaining({
              receiptId: supply.receiptId,
              planId: supply.planId,
              grantId,
              revocationStatus: 'active',
            }),
          ]);
          expect(getVaultGrant(coreDb, grantId)?.status).toBe('active');
          expect(getVaultReference(coreDb, referenceId)?.currentVersion).toBe(1);
          const wsCheck = createTestWorkspaceDb(coreDb.dataRoot, pkg.scope.workspaceId);
          try {
            expect(
              listExportableWorkspacePermissionDecisions(wsCheck, pkg.scope.workspaceId).some(
                (decision) =>
                  decision.result === 'allow' &&
                  decision.enforcementPoint === 'vault.binding-deliver@decide' &&
                  decision.mediation?.role === 'final' &&
                  (decision.contextSummary as { requestId?: string })?.requestId === requestId
              )
            ).toBe(true);
          } finally {
            closeTestCoreDb(wsCheck);
          }
        },
      }).catch((error: unknown) => {
        if (error instanceof ControlStoreWorkerError) {
          throw new Error(`Static Provider owner stage=${ownerStage}; code=${error.code}.`);
        }
        throw error;
      });
      void work.catch(() => {});

      try {
        if (fault === 'exact') {
          const result = await work;
          expect(protectionObserved).toBe(true);
          expect(startCommands).toBe(1);
          expect(JSON.stringify(effects).includes(material)).toBe(false);
          expect(result.effects.some((effect) => effect.kind === 'sandbox.delete')).toBe(true);
          await result.cleanup();
        } else {
          await expect(work).rejects.toThrow(
            'Static Provider protection control completed without start.'
          );
          expect(protectionObserved && blockedSubmitObserved).toBe(true);
        }
      } finally {
        release.resolve();
        await work.catch(() => {});
        if (fault !== 'exact' && protectionObserved) {
          await cleanupBackend?.().catch(() => {});
        }
      }
    },
    60_000
  );

  it.for([
    [
      'withdraws a live Provider grant and joins whole-Sandbox removal before revocation succeeds',
      false,
    ],
    ['finishes Provider revocation without consulting a Session final projection', true],
  ] as const)(
    '%s',
    async ([_title, unreadableFinal], { signal, onTestFinished: onFinished }) => {
      const coreDb = await createNativeFactoryCoreDb('openkit-static-provider-revoke-');
      const ownerUserId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      const workspaceId = DEMO_WORKSPACE_ID;
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
      const vault = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(coreDb.dataRoot, 'vault'),
      });
      vault.unlock({
        masterKey: Buffer.from(
          randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
          'hex'
        ),
      });
      const referenceId = testEntityId('vault', randomUUID());
      const grantId = testEntityId('grant', randomUUID());
      const material = randomUUID() + randomUUID();
      const turnEntered = Promise.withResolvers<harnessRecords.NanoHostHarnessCommand>();
      const turnRelease = Promise.withResolvers<void>();
      const deleteEntered = Promise.withResolvers<void>();
      const deleteRelease = Promise.withResolvers<void>();
      let native: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>> | undefined;
      let admission: Promise<unknown> | undefined;
      let execution: Promise<void> | undefined;
      let claim: Promise<unknown> | undefined;
      let revoke: Promise<Response> | undefined;
      let claimSettled = false;
      let revokeSettled = false;
      let closing = false;
      let ownedCompletion: (() => void) | undefined;
      let restoreAccept: (() => void) | undefined;
      let restoreScheduler: (() => void) | undefined;
      let restoreEffect: (() => void) | undefined;
      const unblock = () => {
        closing = true;
        turnRelease.resolve();
        deleteRelease.resolve();
        ownedCompletion?.();
      };
      signal.addEventListener('abort', unblock, { once: true });
      try {
        vault
          .backend()
          .store({ referenceId, material, metadata: { ownerScope: 'workspace', workspaceId } });
        await createVaultReference(coreDb, {
          referenceId,
          ownerScope: 'workspace',
          workspaceId,
          displayName: 'Synthetic live Provider',
          secretKind: 'opaque',
          backendKind: 'encrypted-file',
          backendLocator: `encrypted-file://workspace/vault/${referenceId}`,
        });
        await createVaultGrant(coreDb, {
          grantId,
          vaultReferenceId: referenceId,
          ownerScope: 'workspace',
          workspaceId,
          lifetime: 'workspace',
          allowedInjectionPaths: ['backend-provider'],
        });
        const base = loadRuntimeConfig(coreDb.dataRoot);
        const gatewayConfig = createTestGatewayConfig();
        const logicalModelId = gatewayConfig.defaultLogicalModelId;
        if (
          !logicalModelId ||
          !gatewayConfig.logicalModels.some((model) => model.id === logicalModelId)
        )
          throw new Error('Live Provider fixture requires its existing configured default model.');
        const setup = createTestAgentSetup({
          logicalModelId,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        });
        await admitFactoryNativeEnvironment(coreDb, setup.manifest);
        const authored = AuthoredAgentConfigSchema.parse({
          ...setup.manifest,
          sandbox: {
            ...setup.manifest.sandbox,
            credentialDeclarations: [
              {
                id: 'live_provider',
                requirementId: 'live_provider',
                purpose: 'Use the granted static HTTP Provider.',
                required: true,
                visibility: 'sandbox-provider',
                provider: {
                  instanceId: 'live-provider-fixture',
                  type: 'generic',
                  credentialKey: 'GITHUB_TOKEN',
                  profileId: 'github_mcp',
                },
              },
            ],
          },
        });
        expect(base.workspaceConfigs.some((source) => source.workspaceId === workspaceId)).toBe(
          true
        );
        const configuration = createInMemoryRuntimeConfigSnapshot({
          ...base,
          dataRoot: coreDb.dataRoot,
          gatewayConfig: {
            ...gatewayConfig,
            providerAccessShapes: [
              {
                id: 'github_mcp',
                credentialKey: 'GITHUB_TOKEN',
                endpoints: [
                  {
                    name: 'github_api',
                    host: 'api.github.com',
                    port: 443,
                    binaries: ['/usr/bin/curl'],
                  },
                ],
              },
            ],
          },
          agentManifests: [authored],
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Static Provider relay metadata only',
              kind: 'local',
              baseUrl: 'http://127.0.0.1:0/v1',
              models: ['openai/gpt-5.2'],
            },
          ]),
          workspaceConfigs: base.workspaceConfigs.map((source) =>
            source.workspaceId !== workspaceId
              ? source
              : {
                  ...source,
                  config: WorkspaceConfigSchema.parse({
                    ...source.config,
                    workspace: {
                      ...source.config.workspace,
                      agents: [
                        {
                          agentId: authored.id,
                          credentialBindings: [
                            { requirementId: 'live_provider', vaultGrantId: grantId },
                          ],
                        },
                      ],
                    },
                  }),
                }
          ),
        });
        const interception = new PolicyInterception();
        native = await createNativeTaskAdmissionFixture(coreDb, store, {
          readRuntimeConfig: () => configuration,
          vaultBackend: () => vault.backend(),
          policyInterception: () => interception,
        });
        const f = native;
        const app = createAppWithWorkspaceAuthority({
          ...configuration,
          coreDb,
          store,
          dataRoot: coreDb.dataRoot,
          localUserId: ownerUserId,
          turnExecutor: f.executor,
          workerControlGateway: f.workerControlGateway,
          vaultUnlockState: vault,
          policyInterception: interception,
        });
        const exchange = f.sessionDispatch.objectExchange;
        if (!exchange)
          throw new Error('Expected NanoHost objectExchange on live admission fixture.');
        const stopSandbox = exchange.stopSandboxObject.bind(exchange);
        const runTransfer = exchange.runTransferObject.bind(exchange);
        const stopSpy = vi
          .spyOn(exchange, 'stopSandboxObject')
          .mockImplementation(async (request) => {
            deleteEntered.resolve();
            await deleteRelease.promise;
            return stopSandbox(request);
          });
        const transferSpy = vi
          .spyOn(exchange, 'runTransferObject')
          .mockImplementation(async (request) => {
            const binding =
              request.operation === 'reference.import' && request.spec.operation === 'import'
                ? (request.importPayload?.providerBinding as Record<string, unknown> | undefined)
                : undefined;
            if (!binding) return runTransfer(request);
            const result = await runTransfer({ ...request, consumeResult: undefined });
            expect(binding).toMatchObject({
              declarationId: 'live_provider',
              grantId,
              vaultReferenceId: referenceId,
              materialVersion: 1,
            });
            expect(binding.accessShape).toBeDefined();
            expect(JSON.stringify(request).includes(material)).toBe(false);
            const policy = createHash('sha256')
              .update('admitted-live-provider-effective-policy')
              .digest('hex');
            const enriched = {
              ...result,
              providerProtection: {
                declarationId: binding.declarationId,
                grantId,
                planId: binding.planId,
                receiptId: binding.receiptId,
                vaultReferenceId: referenceId,
                materialVersion: 1,
                mappingVersion: 1,
                openshellRelease: '0.1.10',
                profileDigest: createHash('sha256')
                  .update(JSON.stringify(binding.accessShape))
                  .digest('hex'),
                expectedPolicyDigest: policy,
                observedPolicyDigest: policy,
                placeholderOnly: true,
                exposure: 'sandbox-provider',
              },
            };
            await request.consumeResult?.(enriched);
            return enriched;
          });
        restoreEffect = () => {
          stopSpy.mockRestore();
          transferSpy.mockRestore();
        };
        const originalScheduler = schedulerOwners.runSchedulerDispatchLoop;
        if (vi.isMockFunction(originalScheduler))
          throw new Error('Unexpected mutable Scheduler alias.');
        const schedulerObservation = vi
          .spyOn(schedulerOwners, 'runSchedulerDispatchLoop')
          .mockImplementation((input) => {
            const original = originalScheduler(input);
            if (input.coreDb === coreDb) {
              const claims = [...schedulerOwners.getSchedulerPreparationClaims(coreDb).values()];
              expect(claims).toHaveLength(1);
              claim = claims[0];
              void claim!.then(
                () => {
                  claimSettled = true;
                },
                () => {
                  claimSettled = true;
                }
              );
            }
            return original;
          });
        restoreScheduler = () => schedulerObservation.mockRestore();
        const startOwner = f.executor.startTurn;
        if (!vi.isMockFunction(startOwner)) throw new Error('Native start observation is absent.');
        const startImplementation: typeof f.executor.startTurn | undefined =
          startOwner.getMockImplementation();
        if (!startImplementation) throw new Error('Native start implementation is absent.');
        startOwner.mockImplementation((...args: Parameters<typeof f.executor.startTurn>) => {
          const original = startImplementation.apply(f.executor, args);
          execution = original;
          void original.catch(() => {});
          return original;
        });
        const acceptOwner = f.runtime.acceptNanoHostHarnessCommand.bind(f.runtime);
        const acceptObservation = vi
          .spyOn(f.runtime, 'acceptNanoHostHarnessCommand')
          .mockImplementation(async (...args) => {
            const wire = await acceptOwner(...args);
            if (wire?.operation === 'turn.start') {
              const completion = f.executionFor(String(wire.body.turnId)).completion;
              ownedCompletion = () => completion.resolve();
              turnEntered.resolve(wire);
              if (closing) ownedCompletion();
              await turnRelease.promise;
            }
            return wire;
          });
        restoreAccept = () => acceptObservation.mockRestore();
        const commandRequestId = randomUUID();
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${randomUUID()}`,
          requestId: commandRequestId,
          requestedAgentId: authored.id,
          workspaceId,
          threadId: DEMO_THREAD_ID,
          turnId: deriveEntityId('tu', [
            JSON.stringify({ kind: 'user', id: ownerUserId }),
            workspaceId,
            DEMO_THREAD_ID,
            commandRequestId,
            null,
          ]),
          text: 'Use the live static Provider.',
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        const stagedInput = readWorkspaceQueueInput(coreDb.dataRoot, entry, entry.inputRef);
        if (!stagedInput) throw new Error('Expected verified staged Workspace input.');
        await createNativeCommandTurn(
          store,
          { requestId: commandRequestId, agentId: authored.id },
          entry.workspaceId,
          entry.threadId,
          stagedInput.text,
          entry.triggerActor,
          undefined,
          { turnId: entry.turnId, status: 'pending', executorKind: 'worker' }
        );
        const launchId = testEntityId('launch', randomUUID());
        admission = f.admitTurn(entry, {
          attemptId: testEntityId('attempt', randomUUID()),
          launchId,
          candidateLaunchId: launchId,
        });
        void admission.catch(() => {});
        const wire = await Promise.race([
          turnEntered.promise,
          admission.then(() => {
            throw new Error('Admission completed without the held actual start wire.');
          }),
        ]);
        expect(wire.body.turnId).toBe(entry.turnId);
        expect(execution).toBeDefined();
        expect(claim).toBeDefined();
        const receipt = listVaultInjectionReceipts(coreDb).find((item) => item.grantId === grantId);
        expect(receipt).toMatchObject({ revocationStatus: 'active' });
        expect(
          listVaultInjectionPlans(coreDb).find((plan) => plan.planId === receipt!.planId)
        ).toMatchObject({
          packageSnapshotId: wire.body.packageSnapshotId,
          grantId,
          injectionVisibility: 'backend-provider',
        });
        revoke = Promise.resolve(
          app.request(
            ...operationRequest(
              'vault.grant-revoke',
              {
                workspaceId,
                grantId,
              },
              { method: 'POST', headers: { 'content-type': 'application/json' } }
            )
          )
        );
        void revoke.then(
          () => {
            revokeSettled = true;
          },
          () => {
            revokeSettled = true;
          }
        );
        await vi.waitFor(() => expect(getVaultGrant(coreDb, grantId)?.status).toBe('revoked'));
        await vi.waitFor(() => {
          const withdrawnReceipt = listVaultInjectionReceipts(coreDb).find(
            (item) => item.receiptId === receipt!.receiptId
          );
          expect(withdrawnReceipt).toBeDefined();
          expect(withdrawnReceipt!.revocationStatus).not.toBe('active');
        });
        turnRelease.resolve();
        await Promise.race([
          deleteEntered.promise,
          revoke.then(() => {
            throw new Error('Revocation returned without actual whole-Sandbox removal.');
          }),
        ]);
        expect(revokeSettled).toBe(false);
        expect(claimSettled).toBe(false);
        expect(
          listVaultInjectionReceipts(coreDb)
            .filter((item) => item.grantId === grantId)
            .every((item) => item.revocationStatus !== 'active')
        ).toBe(true);
        const originalAttemptId = String(wire.body.leaseId);
        const original = readRetainedNanoHostSubmission(coreDb, originalAttemptId);
        if (!original) throw new Error('Grant removal has no original submitted attempt.');
        const originalExclusions = journalOwners.readExecutionJournalRoot(
          coreDb,
          original.lease.grant.execution
        ).exclusionRefs;
        expect(originalExclusions.length).toBeGreaterThan(0);
        const finalRead = unreadableFinal
          ? vi
              .spyOn(coreJournalNative, 'readNanoHostFinalCloseDecision')
              .mockImplementation(refuseWorkerFinalEvidence)
          : undefined;
        if (finalRead)
          onFinished(() => {
            finalRead.mockRestore();
          });
        deleteRelease.resolve();
        const response = await revoke;
        expect(response.status, await response.text()).toBe(200);
        if (finalRead) expect(finalRead).not.toHaveBeenCalled();
        await Promise.allSettled([admission, execution!, claim!]);
        expect(claimSettled).toBe(true);
        expect(f.effects.some((request) => request.kind === 'sandbox.delete')).toBe(true);
        const deletes = f.effects.filter((request) => request.kind === 'sandbox.delete');
        expect(deletes).toHaveLength(1);
        const create = f.effects.find((request) => request.kind === 'sandbox.create');
        expect(create).toBeDefined();
        expect(deletes[0]!.input.sandboxId).toBe(create!.input.sandboxId);
        expect(store.getTurnById(entry.turnId)).toMatchObject({ status: 'running' });
        expect(originalLaunch(coreDb, entry).launchId).toBe(launchId);
        expect(
          await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [entry])
        ).toBeNull();
        expect(attempts.requireSchedulerExecutionAttempt(coreDb, originalAttemptId)).toMatchObject({
          phase: 'closing',
          disposition: 'accepted',
          fenceRef: null,
        });
        expect(
          (
            await readAdmittedNanoHostNamed(coreDb, 'nanohost.core-final-readback', [
              originalAttemptId,
              null,
            ])
          ).readback
        ).toEqual({ state: 'no-native-final' });
        expect(
          store.getTurnEvents(entry.turnId).filter((event) => event.event === 'turn.completed')
        ).toEqual([]);
        expect(
          journalOwners.readExecutionJournalRoot(coreDb, original.lease.grant.execution)
            .exclusionRefs
        ).toEqual(originalExclusions);
        const endedSteps = await journalOwners
          .createExecutionStepJournalReader(coreDb, original.lease.grant.execution.owner)
          .readEndedSteps(original.lease.grant.execution);
        expect(
          endedSteps.filter((step) => step.state === 'completed' && step.control.kind === 'release')
        ).toEqual([]);
        expect(getVaultGrant(coreDb, grantId)?.status).toBe('revoked');
        expect(
          listVaultInjectionReceipts(coreDb).find((item) => item.receiptId === receipt!.receiptId)
        ).toBeDefined();
        expect(
          listVaultInjectionReceipts(coreDb)
            .filter((item) => item.grantId === grantId)
            .every((item) => item.revocationStatus !== 'active')
        ).toBe(true);
        expect(JSON.stringify(f.effects).includes(material)).toBe(false);
      } finally {
        unblock();
        await Promise.allSettled(
          [admission, execution, claim, revoke].filter(
            (value): value is Promise<unknown> => value !== undefined
          )
        );
        restoreAccept?.();
        restoreScheduler?.();
        restoreEffect?.();
        await native?.restore();
        await shutdownControlStoreWorkerClient();
        vault.lock();
        closeTestCoreDb(coreDb);
        rmSync(coreDb.dataRoot, { recursive: true, force: true });
        signal.removeEventListener('abort', unblock);
      }
    },
    60_000
  );
});
