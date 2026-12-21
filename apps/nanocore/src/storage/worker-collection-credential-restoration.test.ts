// Contract: docs/core/sandbox.md and docs/core/vault.md: collection credential restoration
// resolves the exact original injected Vault version with audit per use and refuses corrupt,
// tampered, revoked, or completed bindings without mutating Core.
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { type AgentEnvironmentPackage, WorkspaceConfigSchema } from '@openkit/config-schema';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-backend.js';
import { mutateAdmittedTestNanoHost, readTestEvidence } from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  createNativeFactoryCoreDb,
  publishFactoryAdmission,
  requireWorkerGovernanceBackend,
} from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { type VaultBackend, VaultBackendError } from '../vault/vault-backend.js';
import { createVaultGrant, revokeVaultGrant } from '../vault/vault-grants.js';
import {
  advanceActiveVaultReferenceVersion,
  createVaultReference,
} from '../vault/vault-references.js';
import { listVaultUseRecords } from '../vault/vault-use-records.js';
import { listVaultInjectionPlans } from '../vault-injection-plans.js';
import { listVaultInjectionReceipts } from '../vault-injection-receipts.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import type { WorkspaceDb } from './db.js';

interface CollectionCredentialRestorer extends WorkerGovernanceBackend {
  readonly sessions: Map<
    string,
    {
      harnessHandleId: string;
      environmentPackage: AgentEnvironmentPackage;
      runtimeCredentialValues: Record<string, string> | null;
    }
  >;
  restoreCollectionRuntimeCredentials(
    session: unknown,
    workspaceDb: WorkspaceDb
  ): Promise<Record<string, string>>;
}

function requireCollectionCredentialRestorer(
  executionBackend: unknown
): CollectionCredentialRestorer {
  const backend = requireWorkerGovernanceBackend(executionBackend);
  const candidate = backend as Partial<CollectionCredentialRestorer>;
  if (
    !(candidate.sessions instanceof Map) ||
    typeof candidate.restoreCollectionRuntimeCredentials !== 'function'
  ) {
    throw new Error('Expected NanoHost collection credential restorer on executionBackend.');
  }
  return backend as CollectionCredentialRestorer;
}

describe('worker collection credential restoration', () => {
  it('restores the exact injected Vault version and refuses unavailable or incomplete evidence', async () => {
    const referenceId = testEntityId('vault', 'collection-versions');
    const grantId = testEntityId('grant', 'collection-versions');
    const originalMaterial = randomUUID();
    const currentMaterial = randomUUID();
    let currentVersion = 7;
    let workspaceId = '';
    const resolveMaterial = (input: { referenceId: string; version?: number }) =>
      input.version === 7 ? originalMaterial : currentMaterial;
    const resolve = vi.fn(resolveMaterial);
    const vault = {
      kind: 'encrypted-file',
      health: vi.fn(() => ({
        kind: 'encrypted-file',
        state: 'available',
        diagnostic: 'available',
      })),
      listReferences: () => [
        {
          referenceId,
          backendKind: 'encrypted-file',
          ownerScope: 'workspace',
          workspaceId,
          currentVersion,
          versionCount: currentVersion,
          revoked: false,
        },
      ],
      // This fixture retains version 7 through advancement to 8; validation must not resolve it again.
      assertResolutionCurrent: (input: { referenceId: string; version?: number }) => {
        if (input.referenceId !== referenceId)
          throw new VaultBackendError('reference-not-found', 'Synthetic reference is unavailable.');
        const version = input.version ?? currentVersion;
        if (!Number.isSafeInteger(version) || version <= 0)
          throw new VaultBackendError('backend-unavailable', 'Synthetic version is invalid.');
        if (version < 7 || version > currentVersion)
          throw new VaultBackendError('reference-not-found', 'Synthetic version is unavailable.');
      },
      resolve,
    } as unknown as VaultBackend;

    const coreDb = await createNativeFactoryCoreDb('openkit-collection-credentials-');
    const ownerUserId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    workspaceId = DEMO_WORKSPACE_ID;
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
    const launchId = testEntityId('launch', 'collection-versions');
    const setup = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
      credentialDeclarations: [
        {
          id: 'collection-version',
          requirementId: 'collection-version',
          visibility: 'runtime-env',
          targetEnvVarName: 'TOKEN',
        },
      ],
    });
    await createVaultReference(coreDb, {
      referenceId,
      ownerScope: 'workspace',
      workspaceId,
      displayName: 'Collection version fixture',
      secretKind: 'github-token',
      backendKind: 'encrypted-file',
      backendLocator: 'synthetic-collection-reference',
    });
    for (let version = 2; version <= 7; version++) {
      await advanceActiveVaultReferenceVersion(coreDb, {
        expectedWriterGeneration: 0,
        referenceId,
        currentVersion: version,
      });
    }
    await createVaultGrant(coreDb, {
      grantId,
      vaultReferenceId: referenceId,
      ownerScope: 'workspace',
      workspaceId,
      targetAgentId: setup.manifest.id,
      targetLaunchId: launchId,
      allowedInjectionPaths: ['runtime-env'],
      lifetime: 'workspace',
    });
    const runtimeConfig = loadRuntimeConfig(coreDb.dataRoot);
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...runtimeConfig,
      agentManifests: [setup.manifest],
      workspaceConfigs: [
        ...runtimeConfig.workspaceConfigs.filter((entry) => entry.workspaceId !== workspaceId),
        {
          workspaceId,
          path: join(coreDb.dataRoot, 'workspaces', workspaceId, 'workspace.yaml'),
          config: WorkspaceConfigSchema.parse({
            schemaVersion: 1,
            workspace: {
              name: 'Collection version fixture',
              agents: [
                {
                  agentId: setup.manifest.id,
                  credentialBindings: [
                    { requirementId: 'collection-version', vaultGrantId: grantId },
                  ],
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
          displayName: 'Collection version fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => configuration,
      vaultBackend: () => vault,
    });
    // Delivery proof precedes receipt publication; join the original session's actual native ACK.
    const receiptSettled = Promise.withResolvers<void>();
    void receiptSettled.promise.catch(() => undefined);
    const nativeClient = getControlStoreWorkerClient();
    const nativeVault = nativeClient.vault.bind(nativeClient);
    const receiptObservation = vi.spyOn(nativeClient, 'vault').mockImplementation(((
      db,
      kind,
      record,
      beforeSubmit
    ) => {
      const result = nativeVault(db, kind, record, beforeSubmit);
      const receipt = record as { readonly grantId?: string; readonly launchId?: string };
      if (
        db === coreDb &&
        kind === 'receipt-create' &&
        receipt.grantId === grantId &&
        receipt.launchId === launchId
      ) {
        void result.then(() => receiptSettled.resolve(), receiptSettled.reject);
      }
      return result;
    }) as typeof nativeClient.vault);
    const workspaceDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
    const admitted: Awaited<ReturnType<typeof native.admitTurn>>[] = [];
    onTestFinished(async () => {
      receiptObservation.mockRestore();
      for (const turn of admitted) {
        await turn.cleanup();
      }
      await native.restore();
      await shutdownControlStoreWorkerClient();
      workspaceDb.sqlite.close();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });

    const collector = requireCollectionCredentialRestorer(native.executor.executionBackend);
    const admit = async (label: string) => {
      const turnId = testEntityId('tu', `collection-versions-${label}`);
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:collection-versions-${label}`,
        requestId: turnId.slice(3),
        requestedAgentId: setup.manifest.id,
        workspaceId,
        threadId: DEMO_THREAD_ID,
        turnId,
        text: 'Collect with original credential authority.',
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishFactoryAdmission(store, entry);
      const turn = await native.admitTurn(entry, {
        attemptId: testEntityId('attempt', `collection-versions-${label}`),
        launchId,
        candidateLaunchId: launchId,
      });
      admitted.push(turn);
      await native.waitForStartup(turnId);
      // Reused Turns keep this session-static receipt; they do not create another receipt.
      await receiptSettled.promise;
      return turn;
    };

    const original = await admit('original');
    const real = collector.sessions.get(original.pkg.snapshotId);
    if (!real) throw new Error('Expected live NanoHost session for admitted Turn.');
    const originalPlan = listVaultInjectionPlans(coreDb).find(
      (plan) =>
        plan.packageSnapshotId === real.environmentPackage.snapshotId && plan.grantId === grantId
    );
    expect(originalPlan, 'Setup must retain the original producer plan.').toBeDefined();
    expect(listVaultInjectionReceipts(coreDb)).toContainEqual(
      expect.objectContaining({
        planId: originalPlan!.planId,
        grantId,
        launchId: real.environmentPackage.scope.launchId,
      })
    );

    // Current version moves to 8 while the original one-shot Sandbox is still live.
    await advanceActiveVaultReferenceVersion(coreDb, {
      expectedWriterGeneration: 0,
      referenceId,
      currentVersion: 8,
    });
    currentVersion = 8;

    // Losing live material requires an audited reread of the exact original version.
    {
      const previous = new Set(listVaultUseRecords(workspaceDb).map((use) => use.useId));
      resolve.mockClear();
      real.runtimeCredentialValues = null;
      expect(await collector.restoreCollectionRuntimeCredentials(real, workspaceDb)).toEqual({
        TOKEN: originalMaterial,
      });
      expect(resolve).toHaveBeenCalledExactlyOnceWith({ referenceId, version: 7 });
      const uses = listVaultUseRecords(workspaceDb).filter((use) => !previous.has(use.useId));
      expect(uses).toEqual([
        expect.objectContaining({
          grantId,
          planId: originalPlan!.planId,
          vaultReferenceId: referenceId,
          materialVersion: 7,
          outcome: 'succeeded',
          launchId: real.environmentPackage.scope.launchId,
        }),
      ]);
    }

    const readHandleFields = async () =>
      (await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `SELECT schema_version AS schemaVersion, runtime_env_check_versions_json AS versions
             FROM harness_handles WHERE harness_handle_id = ?`
          )
          .get(real.harnessHandleId)
      )) as { schemaVersion: number; versions: string };
    const savedBinding = await readHandleFields();
    const write = async (versions: string | null) =>
      await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `UPDATE harness_handles
             SET runtime_env_check_versions_json = ?
             WHERE harness_handle_id = ?`
          )
          .run(versions, real.harnessHandleId)
      );

    {
      const previous = new Set(listVaultUseRecords(workspaceDb).map((use) => use.useId));
      resolve.mockClear();
      real.runtimeCredentialValues = null;
      expect(await collector.restoreCollectionRuntimeCredentials(real, workspaceDb)).toEqual({
        TOKEN: originalMaterial,
      });
      real.runtimeCredentialValues = null;
      expect(await collector.restoreCollectionRuntimeCredentials(real, workspaceDb)).toEqual({
        TOKEN: originalMaterial,
      });
      expect(resolve).toHaveBeenNthCalledWith(1, { referenceId, version: 7 });
      expect(resolve).toHaveBeenNthCalledWith(2, { referenceId, version: 7 });
      const uses = listVaultUseRecords(workspaceDb).filter((use) => !previous.has(use.useId));
      // Vault-Use Audit Emission requires evidence for each actual original-version resolution.
      expect.soft(uses).toHaveLength(2);
      for (const use of uses) {
        expect.soft(use).toMatchObject({
          grantId,
          planId: originalPlan!.planId,
          vaultReferenceId: referenceId,
          materialVersion: 7,
          outcome: 'succeeded',
          launchId: real.environmentPackage.scope.launchId,
        });
      }
    }

    for (const versions of [
      null,
      'invalid',
      '{}',
      '[null]',
      '[]',
      JSON.stringify([
        { targetEnvVarName: 'TOKEN', vaultReferenceId: referenceId, materialVersion: 0 },
      ]),
      JSON.stringify([
        {
          targetEnvVarName: 'TOKEN',
          vaultReferenceId: referenceId,
          materialVersion: Number.MAX_SAFE_INTEGER + 1,
        },
      ]),
      JSON.stringify([{ targetEnvVarName: 'TOKEN', vaultReferenceId: '', materialVersion: 7 }]),
    ]) {
      await write(versions);
      await expect(
        collector.restoreCollectionRuntimeCredentials(real, workspaceDb)
      ).rejects.toThrow('check_values_unavailable');
    }

    // Old env/ref/version-only evidence grants no original authority.
    await write(
      JSON.stringify([
        { targetEnvVarName: 'TOKEN', vaultReferenceId: referenceId, materialVersion: 7 },
      ])
    );
    const resolutionsBeforeMissingLineage = resolve.mock.calls.length;
    await expect
      .soft(collector.restoreCollectionRuntimeCredentials(real, workspaceDb))
      .rejects.toThrow('check_values_unavailable');
    expect.soft(resolve).toHaveBeenCalledTimes(resolutionsBeforeMissingLineage);

    await write(savedBinding.versions);
    vi.mocked(vault.health).mockReturnValueOnce({
      kind: 'encrypted-file',
      state: 'unavailable',
      diagnostic: 'unavailable',
    } as ReturnType<VaultBackend['health']>);
    await expect(collector.restoreCollectionRuntimeCredentials(real, workspaceDb)).rejects.toThrow(
      'check_values_unavailable'
    );

    resolve.mockImplementation(() => {
      throw new Error('version expired');
    });
    await expect(collector.restoreCollectionRuntimeCredentials(real, workspaceDb)).rejects.toThrow(
      'check_values_unavailable'
    );
    const storedVersions = await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
      sqlite.prepare('SELECT runtime_env_check_versions_json FROM harness_handles').all()
    );
    expect(JSON.stringify(storedVersions)).not.toContain(originalMaterial);
    resolve.mockImplementation(resolveMaterial);

    // Only deliberate negative faults alter retained authority after its real owners created it.
    workspaceDb.sqlite
      .prepare("UPDATE vault_grants SET issuance = 'imported-history' WHERE grant_id = ?")
      .run(grantId);
    try {
      const resolutions = resolve.mock.calls.length;
      await expect
        .soft(collector.restoreCollectionRuntimeCredentials(real, workspaceDb))
        .rejects.toThrow('check_values_unavailable');
      expect.soft(resolve).toHaveBeenCalledTimes(resolutions);
    } finally {
      workspaceDb.sqlite
        .prepare("UPDATE vault_grants SET issuance = 'target' WHERE grant_id = ?")
        .run(grantId);
    }

    await write(savedBinding.versions);
    const rewriteBinding = async (schemaVersion: number, versions: string) =>
      await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `UPDATE harness_handles
             SET schema_version = ?, runtime_env_check_versions_json = ?
             WHERE harness_handle_id = ?`
          )
          .run(schemaVersion, versions, real.harnessHandleId)
      );
    await rewriteBinding(2, '{');
    const corruptedBinding = await readHandleFields();
    expect(corruptedBinding).toEqual({ schemaVersion: 2, versions: '{' });
    const retained = coreDb.sqlite.serialize();
    const resolutions = resolve.mock.calls.length;
    await expect(
      collector.restoreCollectionRuntimeCredentials(real, workspaceDb)
    ).rejects.toMatchObject({
      name: 'WorkspaceCollectionError',
      outcome: 'recovery_required',
      cause: 'check_values_unavailable',
    });
    expect(resolve).toHaveBeenCalledTimes(resolutions);
    expect(await readHandleFields()).toEqual(corruptedBinding);
    expect(coreDb.sqlite.serialize().equals(retained)).toBe(true);
    await rewriteBinding(savedBinding.schemaVersion, savedBinding.versions);
    expect(await readHandleFields()).toEqual(savedBinding);

    await original.complete();
    expect(store.getTurnById(original.pkg.scope.turnId)).toMatchObject({ status: 'completed' });
    resolve.mockClear();
    real.runtimeCredentialValues = null;
    await expect(collector.restoreCollectionRuntimeCredentials(real, workspaceDb)).rejects.toThrow(
      'check_values_unavailable'
    );
    expect(resolve).not.toHaveBeenCalled();

    // M7 and participant_contract.admission.bind require a live resident for reuse.
    const resident = () =>
      readTestEvidence(coreDb, (sqlite) =>
        sqlite
          .prepare(
            "SELECT participant_id FROM participant_launches WHERE launch_id = ? AND state IN ('claimed', 'closing')"
          )
          .all(launchId)
      );
    expect(resident()).toEqual([]);
    await expect(admit('successor')).rejects.toThrow(/participant run reservation/i);
    expect(resident()).toEqual([]);

    // Cached material still requires current original-grant authority before it can be used.
    real.runtimeCredentialValues = { TOKEN: originalMaterial };
    await revokeVaultGrant(coreDb, { grantId });
    const resolutionsAfterRevocation = resolve.mock.calls.length;
    await expect
      .soft(collector.restoreCollectionRuntimeCredentials(real, workspaceDb))
      .rejects.toThrow('check_values_unavailable');
    expect.soft(resolve).toHaveBeenCalledTimes(resolutionsAfterRevocation);
  });
});
