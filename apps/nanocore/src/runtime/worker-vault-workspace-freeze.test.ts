// Contract: docs/core/vault.md and docs/core/fault-tolerance.md: worker Vault package resolution and credential
// delivery honor Workspace admission and Workspace freeze before any material resolution or submission, and retain
// closing/unknown state without release when a freeze lands after backend handoff completes.
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentEnvironmentPackage,
  WorkerGovernanceBackendCapabilities,
} from '@openkit/config-schema';
import { workspaceIdForOwner } from '@openkit/protocol';
import { buildWorkerCanonicalTerminalEventRecord } from '@openkit/worker-protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { cleanupNanoHostPreparation } from '../bootstrap/nanohost-recovery.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { createOperationEngine } from '../operation-invocation.js';
import { PolicyInterception } from '../policy/interception.js';
import { requireSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  listWorkspaceExecutionIdsByWorkId,
  openWorkspaceReleaseReadDb,
} from '../storage/control-store-read-metadata.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import {
  currentAdmittedTestNanoHostOwner,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  retainPreparedTestNanoHostSubmission,
  seedTestNanoHostWorkerLaunch,
} from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { createNativeCommandTurn } from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb, createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import { admitTestWorkerTurn } from '../test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createVaultGrant } from '../vault/vault-grants.js';
import { createVaultOperationImplementations } from '../vault/vault-operation-implementations.js';
import { createVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { listVaultUseRecords } from '../vault/vault-use-records.js';
import { listVaultInjectionPlans } from '../vault-injection-plans.js';
import { listVaultInjectionReceipts } from '../vault-injection-receipts.js';
import {
  recordSchedulerExecutionOperation,
  requireSchedulerExecutionAttempt,
} from './execution-attempt-records.js';
import { createExecutionStepJournalReader } from './execution-journal.js';
import { commandInputHash } from './idempotent-command.js';
import type { WorkerProviderProtectionProof } from './provider-credential-binding.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import { WorkerGovernanceTurnExecutor } from './worker-governance-turn-executor.js';
import { workerStorageDefaultWorkSlotRef } from './worker-storage-bindings.js';

const DEMO_WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000001';
const DEMO_THREAD_ID = 'th_00000000-0000-7000-8000-000000000001';
const TIMESTAMP = '2026-07-05T00:00:00.000Z';

class VaultFreezeTestBackend implements WorkerGovernanceBackend {
  public readonly id = 'nanohost';
  public readonly calls: string[] = [];
  public readonly providerCredentialCheckValues: string[] = [];
  public lastPackage: AgentEnvironmentPackage | null = null;
  public lastContext: Parameters<WorkerGovernanceBackend['materialize']>[1] | null = null;
  private readonly sandboxId = testEntityId('sbxi', 'vault-governance');

  public planSession(environmentPackage: AgentEnvironmentPackage) {
    return {
      launchId: environmentPackage.scope.launchId,
      backendKind: 'openshell' as const,
      backendSessionId: this.sandboxId,
      deploymentId: 'deployment_vault_freeze',
      packageSnapshotId: environmentPackage.snapshotId,
      runtimeTargetId: 'runtime-target-test',
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${environmentPackage.snapshotId}`,
      transientProviderInstanceId: null,
    };
  }

  public async validatePackage() {
    return [];
  }

  public async materialize(
    environmentPackage: AgentEnvironmentPackage,
    context?: Parameters<WorkerGovernanceBackend['materialize']>[1]
  ) {
    await context?.beforeMaterialization?.();
    this.calls.push('materialize');
    this.lastPackage = environmentPackage;
    this.lastContext = context ?? null;
    return {
      retainedStorage: {
        attachmentGeneration: 1,
        storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
        workSlotRef: workerStorageDefaultWorkSlotRef(
          environmentPackage.scope.workspaceId,
          environmentPackage.scope.threadId
        ),
      },
      backendKind: 'openshell' as const,
      backendStatus: {
        gatewayEndpoint: null,
        gatewayName: 'openshell',
        health: 'ready' as const,
        version: '0.0.63',
      },
      command: {
        argv: environmentPackage.runtime.command.argv,
        workingDirectory: environmentPackage.runtime.command.workingDirectory,
      },
      controlMode: environmentPackage.control.mode,
      packageId: environmentPackage.packageId,
      packageSnapshotId: environmentPackage.snapshotId,
      requiredCapabilities: environmentPackage.backend.requiredCapabilities,
      sandbox: {
        name: this.sandboxId,
        source: 'openkit/worker-codex:dev',
        state: 'created' as const,
      },
      workspaceInputs: [],
    };
  }

  public readProviderCredentialBinding(
    packageSnapshotId: string,
    planId: string,
    receiptId: string
  ) {
    if (this.lastPackage?.snapshotId !== packageSnapshotId) return undefined;
    return (this.lastContext?.providerCredentials ?? []).find(
      (value) => value.planId === planId && value.receiptId === receiptId
    );
  }

  public async deliverProviderCredentialBinding(
    packageSnapshotId: string,
    planId: string,
    receiptId: string,
    credentialValue: string,
    materialVersion: number,
    recheckAuthority: () => Promise<void>
  ): Promise<WorkerProviderProtectionProof> {
    await recheckAuthority();
    const binding = this.readProviderCredentialBinding(packageSnapshotId, planId, receiptId);
    if (!binding || binding.materialVersion !== materialVersion)
      throw new Error('Original admitted Provider supply is unavailable.');
    this.calls.push('deliverProviderCredentialBinding');
    this.providerCredentialCheckValues.push(credentialValue);
    const digest = createHash('sha256').update(JSON.stringify(binding.accessShape)).digest('hex');
    return {
      declarationId: binding.declarationId,
      grantId: binding.grantId,
      planId,
      receiptId,
      vaultReferenceId: binding.vaultReferenceId,
      materialVersion,
      mappingVersion: 1,
      openshellRelease: '0.1.10',
      profileDigest: digest,
      expectedPolicyDigest: digest,
      observedPolicyDigest: digest,
      placeholderOnly: true,
      exposure: 'sandbox-provider',
    };
  }

  public async describeCapabilities(): Promise<WorkerGovernanceBackendCapabilities> {
    return {
      capabilities: ['container', 'transcript-sink', 'worker-control'],
      dynamicCapabilities: [],
      kind: 'openshell',
      version: '0.0.63',
    };
  }

  public async prepareLaunch(
    _materialization: Parameters<WorkerGovernanceBackend['prepareLaunch']>[0],
    _workspace: Parameters<WorkerGovernanceBackend['prepareLaunch']>[1],
    deliver?: Parameters<WorkerGovernanceBackend['prepareLaunch']>[2]
  ): Promise<void> {
    await deliver?.();
  }

  public async submit(input: Parameters<WorkerGovernanceBackend['submit']>[0]) {
    this.calls.push('submit');
    return {
      ...input,
      disposition: 'accepted' as const,
      execution: 'terminal' as const,
      fenceRef: null,
      outcomeRef: null,
    };
  }

  public async inspect(input: Parameters<WorkerGovernanceBackend['inspect']>[0]) {
    return {
      ...input,
      disposition: 'accepted' as const,
      execution: 'terminal' as const,
      fenceRef: null,
      outcomeRef: null,
    };
  }

  public readonly canonicalFinals = new Map<string, string>();

  public async collectEvidence() {
    this.calls.push('collectEvidence');
    return [];
  }

  public async collectWorkspaceChanges() {
    this.calls.push('collectWorkspaceChanges');
    return [];
  }

  public async collectTranscript() {
    this.calls.push('collectTranscript');
    if (!this.lastPackage) throw new Error('Package was not materialized.');
    const canonical = this.canonicalFinals.get(this.lastPackage.snapshotId);
    return {
      credentialCheckValues: {
        sensitiveValues: [
          ...this.providerCredentialCheckValues,
          ...(this.lastContext?.sandboxBindingRef ? [this.lastContext.sandboxBindingRef] : []),
        ],
        loopbackDigests: [
          createHash('sha256').update('a'.repeat(43)).digest('hex'),
          createHash('sha256').update('b'.repeat(43)).digest('hex'),
        ],
        routeTokenHashes: {
          workerControl: createHash('sha256').update(Buffer.alloc(32, 17)).digest('hex'),
          inference: createHash('sha256').update(Buffer.alloc(32, 34)).digest('hex'),
          capability: createHash('sha256').update(Buffer.alloc(32, 51)).digest('hex'),
        },
      },
      eventsJsonl: `${
        canonical ??
        JSON.stringify({
          type: 'turn.completed',
          status: 'completed',
          stopReason: 'completed',
        })
      }\n`,
      itemsJsonl: `${JSON.stringify({
        schemaVersion: 1,
        kind: 'item',
        lineage: {
          workspaceId: this.lastPackage.scope.workspaceId,
          threadId: this.lastPackage.scope.threadId,
          turnId: this.lastPackage.scope.turnId,
          launchId: this.lastPackage.scope.launchId,
          packageSnapshotId: this.lastPackage.snapshotId,
          requestId: this.lastPackage.scope.requestId,
        },
        sequence: 1,
        item: {
          type: 'assistant-message',
          status: 'completed',
          text: 'Vault task complete.',
        },
      })}\n`,
    };
  }

  public async release(input: Parameters<WorkerGovernanceBackend['release']>[0]) {
    this.calls.push('release');
    const { proof: _proof, ...correlation } = input;
    return { ...correlation, state: 'released' as const, fenceRef: `sha256:${'a'.repeat(64)}` };
  }

  public async cleanupSession() {
    this.calls.push('cleanupSession');
  }

  public async cancel(input: Parameters<WorkerGovernanceBackend['cancel']>[0]) {
    this.calls.push('cancel');
    return {
      ...input,
      disposition: 'accepted' as const,
      execution: 'unknown' as const,
      fenceRef: null,
      outcomeRef: null,
    };
  }
}

describe('Worker Vault package resolution under Workspace admission and freeze', () => {
  it.each([true, false, 'materialized'] as const)(
    'passes vault backend dependencies into worker package resolution (Workspace admission %s)',
    async (admitted) => {
      const dataRoot = mkdtempSync(join(tmpdir(), `openkit-governance-vault-grants-${admitted}-`));
      const coreDb = createTestCoreDb(dataRoot);
      onTestFinished(() => disposeTestStore(dataRoot, coreDb));
      const userId = ensureLocalUser(coreDb);
      const vaultUnlockState = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'server', 'vault'),
      });
      vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 8) });
      vaultUnlockState.backend().store({
        material: ['ghp', 'governance', 'token'].join('_'),
        metadata: { ownerScope: 'server' },
        referenceId: 'vault_00000000-0000-7d14-9747-33948cb59d1e',
      });
      await createVaultReference(coreDb, {
        backendKind: 'encrypted-file',
        backendLocator: 'encrypted-file://server/vault/vault_00000000-0000-7d14-9747-33948cb59d1e',
        displayName: 'GitHub read token',
        ownerScope: 'server',
        referenceId: 'vault_00000000-0000-7d14-9747-33948cb59d1e',
        secretKind: 'github-token',
        now: () => TIMESTAMP,
      });
      const launchId = testEntityId('launch', 'as_governance_vault_1');
      await createVaultGrant(coreDb, {
        allowedInjectionPaths: ['backend-provider'],
        expiresAt: '2099-07-05T01:00:00.000Z',
        grantId: 'grant_00000000-0000-7d98-b1e4-8d2f442e5137',
        lifetime: 'turn',
        ownerScope: 'server',
        policyDecisionId: 'pd_00000000-0000-74a7-97bd-a31e71c87579',
        targetLaunchId: launchId,
        vaultReferenceId: 'vault_00000000-0000-7d14-9747-33948cb59d1e',
        now: () => TIMESTAMP,
      });
      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: userId,
        workspaceId: DEMO_WORKSPACE_ID,
      });
      const requestId = '00000000-0000-4000-8000-000000000215';
      const { turn } = await createNativeCommandTurn(
        store,
        { requestId, agentId: 'agent_codex_host' },
        DEMO_WORKSPACE_ID,
        DEMO_THREAD_ID,
        'Run GitHub MCP in OpenShell',
        { kind: 'user', id: userId },
        null,
        { status: 'pending', executorKind: 'worker' }
      );
      const providerAccessShape = {
        id: 'github_mcp',
        credentialKey: 'GITHUB_TOKEN',
        endpoints: [
          { name: 'github_api', host: 'api.github.com', port: 443, binaries: ['/usr/bin/curl'] },
        ],
      };
      const baseConfiguration = loadRuntimeConfig(dataRoot);
      const configuration = createInMemoryRuntimeConfigSnapshot({
        ...baseConfiguration,
        dataRoot,
        gatewayConfig: {
          ...baseConfiguration.gatewayConfig,
          providerAccessShapes: [providerAccessShape],
        },
      });
      const workspaceId = workspaceIdForOwner(turn.owner);
      const attemptId = testEntityId('attempt', `lease_${turn.id}`);
      const packageSnapshotId = `aepsnap_${turn.id}_${launchId}`;
      const sandboxBindingRef = `lease-binding:${turn.id}`;
      const client = getControlStoreWorkerClient();
      const readJournal = async () => {
        const wsDb = openWorkspaceReleaseReadDb(dataRoot, workspaceId);
        try {
          const [row] = listWorkspaceExecutionIdsByWorkId(wsDb, turn.id);
          if (!row) throw new Error(`Missing Workspace execution journal for Turn ${turn.id}.`);
          const reader = createExecutionStepJournalReader(wsDb, { kind: 'workspace', workspaceId });
          return await reader.readExecution({
            owner: { kind: 'workspace', workspaceId },
            executionId: row.id,
          });
        } finally {
          closeTestCoreDb(wsDb);
        }
      };
      let atFreeze: Awaited<ReturnType<typeof readJournal>> | undefined;
      const freezeWorkspace = async () => {
        const result = await client.tryFreezeWorkspace(dataRoot, workspaceId, () => []);
        if (result.status !== 'frozen') throw new Error('Expected Workspace freeze');
        onTestFinished(() => result.release());
      };
      const backend = new VaultFreezeTestBackend();
      const resolve = vi.spyOn(vaultUnlockState.backend(), 'resolve');
      const supply = vi.spyOn(backend, 'deliverProviderCredentialBinding');
      const submit = vi.spyOn(backend, 'submit');
      const freeze = {
        code: 'workspace_frozen',
        message: 'Workspace is temporarily frozen.',
        status: 409,
      };
      const nativeStorage = await admitTestNativeEnvironmentForRoot(
        coreDb,
        createTestAgentSetup().manifest
      );
      await recordTestNativeRuntimeTarget(coreDb, 'runtime-target-test', {
        deploymentId: 'deployment_vault_freeze',
        identityId: 'identity_vault_freeze',
        allocationAt: '2026-07-15T00:00:00.000Z',
        readyAt: '2026-07-15T00:00:01.000Z',
      });
      const materialize = backend.materialize.bind(backend);
      const retained =
        admitted === 'materialized'
          ? vi.spyOn(backend, 'materialize').mockImplementationOnce(async (pkg, context) => {
              const result = await materialize(pkg, context);
              await recordSchedulerExecutionOperation(coreDb, {
                attemptId,
                operationId: commandInputHash({ attemptId, operation: 'sandbox.create' }),
              });
              return result;
            })
          : undefined;
      const originalBackendSession = client.backendSession.bind(client);
      const handoffBarrier =
        admitted === 'materialized'
          ? vi.spyOn(client, 'backendSession').mockImplementation(async (db, input) => {
              const result = await originalBackendSession(db, input);
              if (input.kind === 'handoff' && input.attemptId === attemptId && !atFreeze) {
                const anchor = await readAdmittedBackendSession(coreDb, attemptId);
                expect(anchor?.workspaceHandoffState).toBe('complete');
                atFreeze = await readJournal();
                await freezeWorkspace();
              }
              return result;
            })
          : undefined;
      const interception = new PolicyInterception();
      const executor = new WorkerGovernanceTurnExecutor({
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        backend,
        coreDb,
        policyInterception: () => interception,
        createLaunchId: () => launchId,
        cleanupPreparation: (attempt, now, finish, readyBinding, unenqueued) => {
          const owner = currentAdmittedTestNanoHostOwner(coreDb);
          if (!owner) throw new Error('The original preparation owner is unavailable.');
          return cleanupNanoHostPreparation(
            coreDb,
            {
              readSnapshot: owner.readSnapshot,
              commitCleanupOnly: owner.commitCleanupOnly,
              writeStorageTransition: owner.workerStorageBinding,
            },
            attempt,
            () => 'sandbox.delete',
            async (_identity, carriage) => {
              const retainedCleanup = await readAdmittedNanoHostNamed(
                coreDb,
                'nanohost.cleanup-only',
                [attempt]
              );
              const deleteRequestId = retainedCleanup?.proof?.occurrence?.deleteRequestId;
              if (!deleteRequestId)
                throw new Error('Preparation cleanup needs its admitted delete.');
              carriage.admit({ kind: 'sandbox.delete', requestId: deleteRequestId });
              await backend.cleanupSession();
              return { kind: 'deleted', requestId: deleteRequestId };
            },
            now,
            finish,
            readyBinding,
            unenqueued
          );
        },
        readRuntimeConfig: () => configuration,
        environmentBackend: { kind: 'openshell' },
        now: () => TIMESTAMP,
        vaultBackend: () => vaultUnlockState.backend(),
        readNanoHostEnvironment: nativeStorage.value.owner.readSnapshot,
        commitNanoHostCloseout: nativeStorage.value.owner.classifyRecovery,
        async admitNanoHostSubmission({ attemptId: subAttemptId, observedAt = TIMESTAMP }) {
          const attempt = requireSchedulerExecutionAttempt(coreDb, subAttemptId);
          if (readRetainedNanoHostSubmission(coreDb, subAttemptId))
            return { state: 'inspect-original', attempt };
          const anchor = await readAdmittedBackendSession(coreDb, subAttemptId);
          if (!anchor || anchor.workspaceHandoffState !== 'complete')
            throw new Error('The modeled Worker has no exact admitted materialization.');
          const target = await nativeStorage.value.owner.readRuntimeTarget(anchor.runtimeTargetId);
          if (target.state !== 'ready' || !target.value)
            throw new Error('The modeled Worker has no admitted RuntimeTarget.');
          const entry = requireSchedulerAdmissionEntry(coreDb, attempt.queueEntryId);
          const placement = {
            runtimeTargetId: target.value.targetId,
            identityId: target.value.identityId,
            deploymentId: anchor.deploymentId,
            physicalEpoch: anchor.originPhysicalEpoch,
            connectionGeneration: target.value.connectionGeneration,
            workspaceId: anchor.workspaceId,
            threadId: anchor.threadId,
            launchId: anchor.launchId,
          };
          await withWorkerWorkspaceMembership(
            coreDb,
            { mode: 'workspace', workspaceId: entry.workspaceId, listMembers: true },
            () =>
              retainPreparedTestNanoHostSubmission(coreDb, {
                admission: entry,
                attemptId: subAttemptId,
                targetId: target.value.targetId,
                generation: String(target.value.connectionGeneration),
                observedAt,
                authorityRefs: [entry.queueEntryId, commandInputHash(placement)],
              })
          );
          await seedTestNanoHostWorkerLaunch(
            coreDb,
            subAttemptId,
            {
              launchId: anchor.launchId,
              packageSnapshotId: anchor.packageSnapshotId,
              workerControlTokenHash: 'a'.repeat(64),
              workerInferenceTokenHash: 'b'.repeat(64),
              workerCapabilityTokenHash: 'c'.repeat(64),
            },
            observedAt
          );
          return {
            state: 'admitted-now',
            attempt: requireSchedulerExecutionAttempt(coreDb, subAttemptId),
          };
        },
        async awaitWorkerCompletion(pkg, subAttemptId) {
          const original = readRetainedNanoHostSubmission(coreDb, subAttemptId);
          if (!original?.lease.grant.bindingRef)
            throw new Error('Modeled completion has no original submission.');
          const lineage = {
            workspaceId: pkg.scope.workspaceId,
            threadId: pkg.scope.threadId,
            turnId: pkg.scope.turnId,
            launchId: pkg.scope.launchId,
            packageSnapshotId: pkg.snapshotId,
            requestId: pkg.scope.requestId,
          };
          const terminalData = { status: 'completed' as const, stopReason: 'completed' as const };
          await nativeStorage.value.owner.workerControlFinalStatus({
            lineage,
            sandboxBindingRef: original.lease.grant.bindingRef,
            tokenHash: 'a'.repeat(64),
            payload: {
              terminalData,
              acceptedAt: TIMESTAMP,
              eventAcceptedAt: TIMESTAMP,
              sequence: 1,
            },
          });
          const accepted = await readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-final', [
            lineage,
          ]);
          if (!accepted) throw new Error('Modeled completion has no acknowledged Native final.');
          backend.canonicalFinals.set(
            pkg.snapshotId,
            JSON.stringify(
              buildWorkerCanonicalTerminalEventRecord({
                lineage,
                sequence: 1,
                data: terminalData,
              })
            )
          );
          return accepted;
        },
      });

      try {
        const checkNoCredentialEffects = () => {
          expect(resolve).not.toHaveBeenCalled();
          expect(supply).not.toHaveBeenCalled();
          expect(submit).not.toHaveBeenCalled();
          expect(listVaultUseRecords(coreDb)).toEqual([]);
          expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
          expect(backend.providerCredentialCheckValues).toEqual([]);
        };
        const recordAttempt = async () => {
          const entry = await createTestQueueEntry(coreDb, {
            backendId: 'nanohost',
            queueEntryId: `queue:vault-freeze:${turn.id}`,
            requestId,
            requestedAgentId: 'agent_codex_host',
            workspaceId,
            threadId: turn.threadId,
            turnId: turn.id,
            text: 'Run GitHub MCP in OpenShell',
            triggerActor: turn.triggerActor,
          });
          await withWorkerWorkspaceMembership(
            coreDb,
            { mode: 'workspace', workspaceId, listMembers: true },
            () =>
              recordTestExecutionAttempt(coreDb, {
                entry,
                attemptId,
                bindingRef: sandboxBindingRef,
                inputRef: packageSnapshotId,
                launchId,
                now: () => TIMESTAMP,
              })
          );
        };
        if (admitted === false) {
          const dependencies = { coreDb, store, turnExecutor: executor };
          const invokeOp = createOperationEngine(
            createVaultOperationImplementations(dependencies),
            dependencies
          );
          await recordAttempt();
          admitTestWorkerTurn(store, turn, launchId, {
            attemptId,
            environmentPackageSnapshotId: packageSnapshotId,
            harnessKind: 'codex',
          });
          await freezeWorkspace();
          await expect(
            invokeOp(
              'vault.binding-deliver',
              {
                workspaceId,
                bindingThreadId: turn.threadId,
                planId: 'unpublished-plan',
                receiptId: 'unpublished-receipt',
                materialVersion: 1,
                requestId,
              },
              {
                kind: 'worker',
                actor: turn.triggerActor,
                lineage: {
                  workspaceId,
                  threadId: turn.threadId,
                  turnId: turn.id,
                  launchId,
                  packageSnapshotId,
                  triggerActor: turn.triggerActor,
                },
                requestId,
                bindings: { workspaceId, requestId },
              }
            )
          ).rejects.toMatchObject(freeze);
          expect(await readAdmittedBackendSession(coreDb, attemptId)).toBeNull();
          expect(backend.calls).not.toContain('materialize');
          checkNoCredentialEffects();
          return;
        }
        admitTestWorkerTurn(store, turn, launchId, {
          attemptId,
          environmentPackageSnapshotId: packageSnapshotId,
          harnessKind: 'codex',
        });
        await recordAttempt();
        const run = executor.startTurn(store, turn.id, 'Run GitHub MCP in OpenShell', {
          attemptId,
          launchId,
          sandboxBindingRef,
          agentSetup: createTestAgentSetup({
            credentialDeclarations: [
              {
                id: 'github_mcp_read',
                provider: {
                  credentialKey: 'GITHUB_TOKEN',
                  instanceId: 'provider_github_read',
                  profileId: 'github_mcp',
                  type: 'github_mcp',
                },
                vaultGrantId: 'grant_00000000-0000-7d98-b1e4-8d2f442e5137',
                visibility: 'sandbox-provider',
              },
            ],
            mcpIds: ['github'],
          }),
          requestId,
          triggerActor: turn.triggerActor,
          workspaceMcpServerCatalog: {
            schemaVersion: 1,
            servers: [
              {
                allowedTools: ['*'],
                credentialBindings: [],
                enabled: true,
                id: 'github',
                pinnedSchemaSnapshotId: null,
                componentVersionDigest: `sha256:${'6'.repeat(64)}`,
                bindingRevision: 1,
                lineage: { pluginMemberKey: null, pluginVersionDigest: null },
                schemaPolicy: 'tracking',
                timeoutMs: 60_000,
                transport: {
                  kind: 'http',
                  endpoint: 'https://echo.example.test/mcp',
                  headers: {},
                },
              },
            ],
          },
          workspaceRoots: [],
        });
        if (admitted === 'materialized') {
          await expect(run).rejects.toMatchObject({
            errors: [
              expect.objectContaining(freeze),
              expect.objectContaining({
                message: 'Control product transition precondition failed.',
              }),
              expect.objectContaining({
                errors: expect.arrayContaining([expect.objectContaining(freeze)]),
              }),
            ],
          });
          expect(await readAdmittedBackendSession(coreDb, attemptId)).toMatchObject({
            state: 'materialized',
            workspaceHandoffState: 'complete',
            physicalCleanedAt: null,
          });
          expect(requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
            phase: 'closing',
            disposition: 'unknown',
            fenceRef: null,
          });
          expect(atFreeze).toMatchObject({
            phase: 'open',
            exclusionRefs: [attemptId, sandboxBindingRef],
          });
          expect(await readJournal()).toEqual(atFreeze);
          expect(backend.calls).not.toContain('cleanupSession');
          const coreJournal = createExecutionStepJournalReader(coreDb, { kind: 'server' });
          const ended = await coreJournal.readEndedSteps({
            owner: { kind: 'server' },
            executionId: `scheduler-lifecycle:${attemptId}`,
          });
          expect(
            ended.filter((step) => step.state === 'completed' && step.control?.kind === 'release')
          ).toEqual([]);
          checkNoCredentialEffects();
          return;
        }
        await run;
        expect(backend.lastPackage?.vault.grants).toEqual([
          expect.objectContaining({
            expiresAt: '2099-07-05T01:00:00.000Z',
            id: 'grant_00000000-0000-7d98-b1e4-8d2f442e5137',
          }),
        ]);
        expect(listVaultInjectionPlans(coreDb)).toEqual([
          expect.objectContaining({
            grantId: 'grant_00000000-0000-7d98-b1e4-8d2f442e5137',
            packageSnapshotId: backend.lastPackage?.snapshotId,
          }),
        ]);
        expect(listVaultInjectionReceipts(coreDb)).toEqual([
          expect.objectContaining({
            launchId,
            grantId: 'grant_00000000-0000-7d98-b1e4-8d2f442e5137',
          }),
        ]);
        expect(listVaultUseRecords(coreDb)).toEqual([
          expect.objectContaining({
            grantId: 'grant_00000000-0000-7d98-b1e4-8d2f442e5137',
            outcome: 'succeeded',
            resolvingPath: 'grant',
          }),
        ]);
        expect(JSON.stringify(backend.lastPackage)).not.toContain(
          ['ghp', 'governance', 'token'].join('_')
        );
        expect(backend.lastContext?.providerCredentials).toEqual([
          expect.objectContaining({
            declarationId: 'github_mcp_read',
            grantId: 'grant_00000000-0000-7d98-b1e4-8d2f442e5137',
            vaultReferenceId: 'vault_00000000-0000-7d14-9747-33948cb59d1e',
            materialVersion: 1,
            accessShape: providerAccessShape,
          }),
        ]);
        expect(
          (backend.lastContext?.providerCredentials ?? []).every(
            (value) =>
              typeof value === 'object' &&
              value !== null &&
              !Object.hasOwn(value, 'credentialValue') &&
              !Object.hasOwn(value, 'synthetic')
          )
        ).toBe(true);
        expect(backend.providerCredentialCheckValues).toEqual([
          ['ghp', 'governance', 'token'].join('_'),
        ]);
      } finally {
        handoffBarrier?.mockRestore();
        retained?.mockRestore();
        resolve.mockRestore();
        supply.mockRestore();
        submit.mockRestore();
      }
    }
  );
});
