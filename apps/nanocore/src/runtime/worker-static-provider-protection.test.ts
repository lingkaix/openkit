// Contract: docs/core/credentials.md and docs/core/policy.md: a static Provider starts only
// after governed exact protection through vault.binding-deliver; wrong-policy or unknown
// protection leaves injection receipts empty, blocks backend submission, and starts no Turn.
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { loadRuntimeConfig } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { PolicyInterception } from '../policy/interception.js';
import { listExportableWorkspacePermissionDecisions } from '../policy/permission-decisions.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import {
  getVaultGrant,
  getVaultReference,
  listVaultInjectionReceipts,
} from '../storage/vault-native-codecs.js';
import { createAppWithWorkspaceAuthority } from '../test-support/app.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { operationRequest } from '../test-support/operation-request.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { admitSupplyResident } from '../test-support/worker-supply-resident.js';
import { createVaultGrant } from '../vault/vault-grants.js';
import { createVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { createVaultInjectionPlan } from '../vault-injection-plans.js';
import type { NanoHostSessionEffectRequest } from './nanohost-session-dispatch.js';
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
});
