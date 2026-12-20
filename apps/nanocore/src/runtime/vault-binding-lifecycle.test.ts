// Contract: docs/core/vault.md and docs/core/policy.md: credential binding delivery is Worker-accessible while
// live replacement and revocation require authenticated human authority, honor generation, Policy mediation,
// linked Audit, and the shared Workspace mutation fence, and never expose secret material.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker as NativeWorker } from 'node:worker_threads';
import type {
  AgentEnvironmentPackage,
  WorkerCredentialFileBinding,
  WorkerGovernanceBackendCapabilities,
} from '@openkit/config-schema';
import { allocateEntityId, type PolicyDocumentV1, workspaceIdForOwner } from '@openkit/protocol';
import { buildWorkerCanonicalTerminalEventRecord } from '@openkit/worker-protocol';
import { describe, expect, it, vi } from 'vitest';
import { listServerAuditEvents, listWorkspaceAuditEvents } from '../audit-events.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createAdministrationConfiguration } from '../config/administration-configuration.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { createOperationEngine } from '../operation-invocation.js';
import { type DeterministicPolicyParticipant, PolicyInterception } from '../policy/interception.js';
import { listExportableWorkspacePermissionDecisions } from '../policy/permission-decisions.js';
import type { PolicyProposal } from '../policy/statements.js';
import { requireSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { openWorkspaceReleaseReadDb } from '../storage/control-store-read-metadata.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import { nanoHostWorkerLineage } from '../storage/nanohost-worker-binding.js';
import {
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readAdmittedResidentWorker,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createAppWithLocalIdentity as createApp } from '../test-support/app.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import {
  retainPreparedTestNanoHostSubmission,
  seedTestNanoHostWorkerLaunch,
} from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { createNativeCommandTurn } from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { admitTestWorkerTurn } from '../test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createVaultGrant, getVaultGrant } from '../vault/vault-grants.js';
import { createVaultOperationImplementations } from '../vault/vault-operation-implementations.js';
import {
  advanceActiveVaultReferenceVersion,
  createVaultReference,
} from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { listVaultUseRecords } from '../vault/vault-use-records.js';
import { listVaultInjectionPlans } from '../vault-injection-plans.js';
import { listVaultInjectionReceipts } from '../vault-injection-receipts.js';
import * as executionAttempts from './execution-attempt-records.js';
import * as nativeExecutionAttempts from './execution-attempts.js';
import { commandInputHash } from './idempotent-command.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import { WorkerGovernanceTurnExecutor } from './worker-governance-turn-executor.js';
import { workerStorageDefaultWorkSlotRef } from './worker-storage-bindings.js';

const DEMO_WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000001';
const DEMO_THREAD_ID = 'th_00000000-0000-7000-8000-000000000001';

class VaultLifecycleBackend implements WorkerGovernanceBackend {
  public readonly id = 'nanohost';
  public readonly calls: string[] = [];
  public readonly fileCredentialCheckValues: string[] = [];
  public lastPackage: AgentEnvironmentPackage | null = null;
  public lastContext: Parameters<WorkerGovernanceBackend['materialize']>[1] | null = null;
  private readonly sandboxId = testEntityId('sbxi', 'vault-binding-lifecycle');

  public async describeCapabilities(): Promise<WorkerGovernanceBackendCapabilities> {
    return {
      capabilities: ['container', 'transcript-sink', 'worker-control'],
      dynamicCapabilities: [],
      kind: 'openshell',
      version: '0.0.63',
    };
  }

  public validatePackage() {
    return [];
  }

  public planSession(environmentPackage: AgentEnvironmentPackage) {
    return {
      launchId: environmentPackage.scope.launchId,
      backendKind: 'openshell' as const,
      backendSessionId: this.sandboxId,
      deploymentId: 'deployment_vault_lifecycle',
      packageSnapshotId: environmentPackage.snapshotId,
      runtimeTargetId: 'target_vault_lifecycle',
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${environmentPackage.snapshotId}`,
      transientProviderInstanceId: null,
    };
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

  public async release(input: Parameters<WorkerGovernanceBackend['release']>[0]) {
    this.calls.push('release');
    const { proof: _proof, ...correlation } = input;
    return { ...correlation, state: 'released' as const, fenceRef: `sha256:${'a'.repeat(64)}` };
  }

  public async prepareLaunch(
    _environmentPackage: AgentEnvironmentPackage,
    _session: unknown,
    deliver?: () => Promise<void>
  ) {
    this.calls.push('prepareLaunch');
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
      credentialReceipts: input.credentialBindings?.map(realizedProof),
    };
  }

  public async inspect(input: Parameters<WorkerGovernanceBackend['inspect']>[0]) {
    this.calls.push('inspect');
    return {
      ...input,
      disposition: 'accepted' as const,
      execution: 'terminal' as const,
      fenceRef: null,
      outcomeRef: null,
    };
  }

  public async cancel(input: Parameters<WorkerGovernanceBackend['cancel']>[0]) {
    this.calls.push('cancel');
    return {
      ...input,
      disposition: 'accepted' as const,
      execution: 'terminal' as const,
      fenceRef: 'fixture-cancel-proof',
      outcomeRef: null,
    };
  }

  public async collectEvidence() {
    this.calls.push('collectEvidence');
    return [];
  }

  public async collectWorkspaceChanges() {
    this.calls.push('collectWorkspaceChanges');
    return [];
  }

  public readonly canonicalFinals = new Map<string, string>();

  public async collectTranscript() {
    this.calls.push('collectTranscript');
    if (!this.lastPackage) throw new Error('Package was not materialized.');
    const canonical = this.canonicalFinals.get(this.lastPackage.snapshotId);
    return {
      credentialCheckValues: {
        sensitiveValues: [
          ...this.fileCredentialCheckValues,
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
          text: 'Vault lifecycle turn complete.',
        },
      })}\n`,
    };
  }

  public async cleanupSession() {
    this.calls.push('cleanupSession');
  }
}

function realizedProof(binding: WorkerCredentialFileBinding) {
  return {
    declarationId: binding.declarationId,
    planId: binding.planId,
    receiptId: binding.receiptId,
    materialVersion: binding.material.version,
    access: 'read-only' as const,
    realizedProtection: {
      ephemeral: true as const,
      outsideRetainedStorage: true as const,
      excludedFromCapture: true as const,
      excludedFromExport: true as const,
    },
  };
}

describe('credential carrier unified Vault operation acceptance', () => {
  it.each([
    'removed',
    'unknown',
    'weak-replace',
    'large-unrelated-package',
    'lost-replacement-ack-closing-failure',
    'external-removed',
    'external-unknown',
    'policy-deny',
    'policy-allow',
    'policy-authority-change',
    'policy-effect-authority-change',
    'policy-stale',
    'policy-observe',
  ] as const)(
    'uses current authority, generations, Policy, Audit and the shared mutation fence (%s)',
    async (ending) => {
      const dataRoot = mkdtempSync(join(tmpdir(), `openkit-vault-lifecycle-${ending}-`));
      const coreDb = createTestCoreDb(dataRoot);
      const timestamp = '2026-07-15T00:00:03.000Z';
      const admittedAt = '2026-07-15T00:00:01.000Z';
      const removalUnknown = ending === 'unknown' || ending === 'external-unknown';
      const publishFinal =
        ending === 'removed' ||
        ending === 'large-unrelated-package' ||
        ending === 'external-removed';
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const effectEntered = Promise.withResolvers<void>();
      const effectRelease = Promise.withResolvers<void>();
      const vault = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'vault'),
      });
      let execution: Promise<void> | undefined;
      let replacementStage: ReturnType<typeof vi.spyOn> | undefined;
      let closingStage: ReturnType<typeof vi.spyOn> | undefined;
      let acknowledgement: ReturnType<typeof vi.spyOn> | undefined;

      try {
        ensureLocalUser(coreDb);
        const store = await createDemoStore({ dataRoot });
        recordWorkspaceOwnerMembership({
          coreDb,
          ownerUserId: LOCAL_USER_ID,
          workspaceId: DEMO_WORKSPACE_ID,
        });
        const requestId = '00000000-0000-4000-8000-000000000270';
        const { turn } = await createNativeCommandTurn(
          store,
          { requestId, agentId: 'agent_codex_host' },
          DEMO_WORKSPACE_ID,
          DEMO_THREAD_ID,
          'Prepare worker context',
          { kind: 'user', id: LOCAL_USER_ID },
          null,
          { status: 'pending', executorKind: 'worker' }
        );
        const contextItemId = testEntityId('it', `it_context_vault_${ending}`);
        const workerRequest = JSON.stringify({
          schemaVersion: 1,
          objective: 'Prepare the accepted worker context.',
          acceptanceCriteria: ['The requested context is available.'],
          contextRefs: [{ kind: 'item', id: contextItemId }],
          resources: [],
          expectedArtifacts: [],
          constraints: { maxContextTokens: 12000, maxWorkerIterations: 1 },
          verification: [{ kind: 'manual', description: 'Inspect the worker context.' }],
          reviewPolicy: {
            required: true,
            reviewers: ['human'],
            instructions: 'Review the accepted context.',
          },
          escalationConditions: [],
          reviewContext: null,
        });
        await store.createItem({
          completedAt: turn.startedAt,
          createdAt: turn.startedAt ?? admittedAt,
          id: contextItemId,
          status: 'completed',
          text: 'Existing Thread context.',
          threadId: turn.threadId,
          turnId: turn.id,
          type: 'assistant-message',
          owner: { kind: 'workspace', workspaceId: DEMO_WORKSPACE_ID },
        });
        const launchId = testEntityId('launch', `as_vault_${ending}`);
        const attemptId = testEntityId('attempt', `lease_${turn.id}`);
        const packageSnapshotId = `aepsnap_${turn.id}_${launchId}`;
        const sandboxBindingRef = `lease-binding:vault-${ending}`;
        const queueEntry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:vault-lifecycle:${turn.id}`,
          requestId,
          requestedAgentId: 'agent_codex_host',
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: turn.threadId,
          turnId: turn.id,
          text: workerRequest,
          triggerActor: turn.triggerActor,
        });
        await withWorkerWorkspaceMembership(
          coreDb,
          { mode: 'workspace', workspaceId: DEMO_WORKSPACE_ID, listMembers: true },
          async () => {
            await recordTestExecutionAttempt(coreDb, {
              entry: queueEntry,
              attemptId,
              bindingRef: sandboxBindingRef,
              inputRef: packageSnapshotId,
              launchId,
              now: () => admittedAt,
            });
          }
        );
        admitTestWorkerTurn(store, turn, launchId, {
          attemptId,
          environmentPackageSnapshotId: packageSnapshotId,
          harnessKind: 'codex',
        });

        const workspaceId = workspaceIdForOwner(turn.owner);
        const threadId = turn.threadId;
        const material = randomUUID() + randomUUID();
        const replacement = randomUUID() + randomUUID();
        const targetPath = `/sandbox/${randomUUID()}`;
        const referenceId = testEntityId('vault', randomUUID());
        const grantId = testEntityId('grant', randomUUID());
        vault.unlock({
          masterKey: Buffer.from(
            (randomUUID() + randomUUID()).replaceAll('-', '').slice(0, 64),
            'hex'
          ),
        });
        vault
          .backend()
          .store({ referenceId, material, metadata: { ownerScope: 'workspace', workspaceId } });
        await createVaultReference(coreDb, {
          referenceId,
          ownerScope: 'workspace',
          workspaceId,
          displayName: 'Synthetic static file',
          secretKind: 'opaque',
          backendKind: 'encrypted-file',
          backendLocator: `encrypted-file://workspace/${workspaceId}/vault/${referenceId}`,
          now: () => timestamp,
        });
        await createVaultGrant(coreDb, {
          grantId,
          vaultReferenceId: referenceId,
          ownerScope: 'workspace',
          workspaceId,
          lifetime: 'workspace',
          allowedInjectionPaths: ['runtime-file'],
          now: () => timestamp,
        });

        let effectReadbackRejected = false;
        let activeReceipt: string | undefined;
        let replacementCalls = 0;
        let revokeCalls = 0;
        let weakReplacement = false;
        let cancelled = false;
        const backend = Object.assign(new VaultLifecycleBackend(), {
          async deliverCredentialBinding(
            packageSnapshotId: string,
            planId: string,
            receiptId: string,
            credentialValue: string,
            materialVersion: number,
            recheckAuthority: () => Promise<void>
          ) {
            await recheckAuthority();
            const supplied = backend.lastContext?.runtimeFileCredentials?.[0];
            expect(
              supplied !== undefined && !Object.hasOwn(supplied, 'credentialValue'),
              'preparation carried material before deciding Policy'
            ).toBe(true);
            expect(
              JSON.stringify(backend.lastContext).includes(material),
              'preparation context contains material'
            ).toBe(false);
            expect(backend.lastPackage?.snapshotId === packageSnapshotId).toBe(true);
            expect(
              credentialValue === material &&
                materialVersion === supplied?.materialVersion &&
                materialVersion === 1 &&
                supplied?.planId === planId &&
                supplied?.receiptId === receiptId
            ).toBe(true);
            expect(
              listVaultInjectionReceipts(coreDb).length,
              'receipt preceded actual delivery'
            ).toBe(0);
            if (!supplied) throw new Error('Admitted private file supply missing.');
            backend.fileCredentialCheckValues.push(credentialValue);
            activeReceipt = receiptId;
            return {
              declarationId: supplied.declarationId,
              planId,
              receiptId,
              materialVersion: supplied.materialVersion,
              access: 'read-only' as const,
              realizedProtection: {
                ephemeral: true as const,
                outsideRetainedStorage: true as const,
                excludedFromCapture: true as const,
                excludedFromExport: true as const,
              },
            };
          },
          async replaceCredentialBinding(
            input: Parameters<NonNullable<WorkerGovernanceBackend['replaceCredentialBinding']>>[0],
            recheckAuthority: () => Promise<void>
          ) {
            if (ending === 'policy-effect-authority-change') {
              effectEntered.resolve();
              await effectRelease.promise;
            }
            try {
              await recheckAuthority();
            } catch (error) {
              effectReadbackRejected = true;
              throw error;
            }
            replacementCalls += 1;
            expect(
              input.expectedReceiptId === activeReceipt,
              'placement received stale replacement authority'
            ).toBe(true);
            expect(
              input.credentialValue === replacement,
              'private replacement lost current Vault generation'
            ).toBe(true);
            expect(
              input.binding.material.referenceId === referenceId &&
                input.binding.material.version === 2
            ).toBe(true);
            backend.fileCredentialCheckValues.push(input.credentialValue);
            activeReceipt = input.binding.receiptId;
            const result = realizedProof(input.binding);
            return weakReplacement
              ? ({
                  ...result,
                  realizedProtection: {
                    ...result.realizedProtection,
                    excludedFromExport: false,
                  },
                } as unknown as typeof result)
              : result;
          },
          async cancel(input: Parameters<WorkerGovernanceBackend['cancel']>[0]) {
            cancelled = true;
            release.resolve();
            return {
              ...input,
              disposition: 'accepted' as const,
              execution: 'terminal' as const,
              fenceRef: publishFinal ? null : 'fixture-cancel-proof',
              outcomeRef: null,
            };
          },
          async revokeCredentialBinding(
            input: Parameters<NonNullable<WorkerGovernanceBackend['revokeCredentialBinding']>>[0]
          ) {
            revokeCalls += 1;
            expect(cancelled, 'removal preceded existing cancellation/join').toBe(true);
            const pending = listVaultInjectionReceipts(coreDb).find(
              (row) => row.receiptId === input.receiptId
            );
            expect(
              pending?.revocationStatus === 'stale-session',
              'revocation published removal before placement proof'
            ).toBe(true);
            expect(
              listVaultInjectionPlans(coreDb).find((row) => row.planId === input.planId)?.status ===
                'revoked',
              'binding authority survived into removal await'
            ).toBe(true);
            expect(
              input.receiptId === activeReceipt,
              'revocation addressed another generation'
            ).toBe(true);
            if (publishFinal) {
              expect(store.getTurnById(turn.id).status).toBe('running');
              expect(
                store.getTurnEvents(turn.id).filter((event) => event.event === 'turn.completed')
              ).toHaveLength(0);
            }
            return {
              state: removalUnknown ? ('unknown' as const) : ('removed' as const),
              fenceRef: removalUnknown ? null : 'fixture-removal-proof',
            };
          },
        });

        const agentSetup = createTestAgentSetup({
          credentialDeclarations: [
            {
              id: 'static_file',
              requirementId: 'static_file',
              vaultGrantId: grantId,
              visibility: 'runtime-file',
              targetPath,
            },
          ],
        });
        const unrelatedDockerfile = `FROM busybox:1.37\n#${'x'.repeat(1024 * 1024)}\n`;
        if (ending === 'large-unrelated-package') {
          agentSetup.manifest.runtime.image = {
            arguments: {},
            contextDigest:
              'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
            contextRef: 'build-context://empty/v1',
            egress: [{ host: 'registry.example.invalid', port: 443 }],
            input: {
              content: unrelatedDockerfile,
              digest: `sha256:${createHash('sha256').update(unrelatedDockerfile, 'utf8').digest('hex')}`,
              kind: 'dockerfile',
            },
            kind: 'build',
            layerLimit: 128,
            outputLimitBytes: 21_474_836_480,
            timeLimitSeconds: 1800,
          };
        }

        const nativeEnv = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
        const owner = nativeEnv.value.owner;
        await recordTestNativeRuntimeTarget(coreDb, 'target_vault_lifecycle', {
          deploymentId: 'deployment_vault_lifecycle',
          identityId: 'runtime-target-vault-lifecycle',
          allocationAt: admittedAt,
          readyAt: admittedAt,
        });

        mkdirSync(join(dataRoot, 'config'), { recursive: true });
        const serverConfig = join(dataRoot, 'config/server.jsonc');
        if (!existsSync(serverConfig))
          writeFileSync(serverConfig, JSON.stringify({ schemaVersion: 1 }));
        const manager = createRuntimeConfigManager({ dataRoot });
        let participantInvoke: DeterministicPolicyParticipant['invoke'] | undefined;
        const interception = new PolicyInterception({
          id: 'synthetic-carrier-participant',
          version: `sha256:${'1'.repeat(64)}`,
          invoke: (input) => {
            if (!participantInvoke)
              throw new Error('No participant was activated for this fixture.');
            return participantInvoke(input);
          },
        });

        const executor = new WorkerGovernanceTurnExecutor({
          backend,
          coreDb,
          fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
          policyInterception: () => interception,
          readRuntimeConfig: () => manager.current(),
          createLaunchId: () => launchId,
          environmentBackend: { kind: 'openshell' },
          now: () => timestamp,
          vaultBackend: () => vault.backend(),
          readNanoHostEnvironment: owner.readSnapshot,
          commitNanoHostCloseout: owner.classifyRecovery,
          async admitNanoHostSubmission({ attemptId: subAttemptId, observedAt = timestamp }) {
            const attempt = executionAttempts.requireSchedulerExecutionAttempt(
              coreDb,
              subAttemptId
            );
            if (readRetainedNanoHostSubmission(coreDb, subAttemptId))
              return { state: 'inspect-original', attempt };
            const anchor = await readAdmittedBackendSession(coreDb, subAttemptId);
            if (!anchor || anchor.workspaceHandoffState !== 'complete')
              throw new Error('The modeled Worker has no exact admitted materialization.');
            const target = await owner.readRuntimeTarget(anchor.runtimeTargetId);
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
              attempt: executionAttempts.requireSchedulerExecutionAttempt(coreDb, subAttemptId),
            };
          },
          awaitWorkerCompletion: async (pkg, runningAttemptId) => {
            ready.resolve();
            await release.promise;
            const completion = cancelled
              ? {
                  acceptedAt: timestamp,
                  status: 'interrupted' as const,
                  stopReason: publishFinal ? ('aborted' as const) : ('interrupted' as const),
                }
              : {
                  acceptedAt: timestamp,
                  status: 'completed' as const,
                  stopReason: 'completed' as const,
                };
            if (publishFinal) {
              const original = readRetainedNanoHostSubmission(coreDb, runningAttemptId);
              if (!original) throw new Error('Modeled completion has no original Core grant.');
              const lineage = nanoHostWorkerLineage(original);
              const terminalData = {
                status: completion.status,
                stopReason: completion.stopReason,
              };
              await owner.workerControlFinalStatus({
                lineage,
                sandboxBindingRef: original.lease.grant.bindingRef!,
                tokenHash: 'a'.repeat(64),
                payload: {
                  terminalData,
                  acceptedAt: completion.acceptedAt,
                  eventAcceptedAt: completion.acceptedAt,
                  sequence: 1,
                },
              });
              const accepted = await readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-final', [
                lineage,
              ]);
              if (!accepted)
                throw new Error('Modeled completion has no acknowledged Native final.');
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
            }
            return completion;
          },
        });

        const app = createApp({
          coreDb,
          dataRoot,
          store,
          turnExecutor: executor,
          vaultUnlockState: vault,
          runtimeConfigManager: manager,
          policyInterception: interception,
        });

        const nativeClient = getControlStoreWorkerClient();
        const nativeVault = nativeClient.vault.bind(nativeClient);
        const replacementRequests: string[] = [];
        let originalUnknown: unknown;
        if (
          ending === 'large-unrelated-package' ||
          ending === 'lost-replacement-ack-closing-failure'
        ) {
          replacementStage = vi.spyOn(nativeClient, 'vault').mockImplementation((async (
            db,
            kind,
            record,
            beforeSubmit
          ) => {
            if (kind === 'binding-replace-complete')
              replacementRequests.push(JSON.stringify(record));
            try {
              return await nativeVault(db, kind, record, beforeSubmit);
            } catch (error) {
              if (kind === 'binding-replace-complete') originalUnknown = error;
              throw error;
            }
          }) as typeof nativeClient.vault);
        }
        let closingFailure: unknown;
        const markClosing = nativeExecutionAttempts.markSchedulerExecutionAttemptClosing;
        if (ending === 'lost-replacement-ack-closing-failure') {
          closingStage = vi
            .spyOn(nativeExecutionAttempts, 'markSchedulerExecutionAttemptClosing')
            .mockImplementation(async (...args) => {
              try {
                return await markClosing(...args);
              } catch (error) {
                closingFailure = error;
                throw error;
              }
            });
        }
        const emit = NativeWorker.prototype.emit;
        let droppedReplacementAck = false;
        if (ending === 'lost-replacement-ack-closing-failure') {
          acknowledgement = vi.spyOn(NativeWorker.prototype, 'emit').mockImplementation(function (
            this: NativeWorker,
            event: string | symbol,
            ...args: unknown[]
          ): boolean {
            if (event !== 'message' || droppedReplacementAck) {
              return emit.call(this, event, ...args);
            }
            const raw = args[0];
            const reply = (
              typeof raw === 'object' && raw !== null && 'reply' in raw && raw.reply
                ? raw.reply
                : raw
            ) as { operation?: string; status?: string; result?: { kind?: string } } | undefined;
            if (
              reply?.operation === 'vault' &&
              reply.status === 'ok' &&
              reply.result?.kind === 'binding-replace-complete'
            ) {
              droppedReplacementAck = true;
              void this.terminate();
              return true;
            }
            return emit.call(this, event, ...args);
          });
        }

        execution = executor.startTurn(store, turn.id, workerRequest, {
          attemptId,
          launchId,
          agentSetup,
          requestId,
          sandboxBindingRef,
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        });
        void execution.catch(() => {});
        await Promise.race([
          ready.promise,
          execution.then(
            () => {
              throw new Error('Execution ended before the live-operation crossing.');
            },
            (error: unknown) => {
              throw error instanceof Error ? error : new Error(String(error));
            }
          ),
        ]);

        const initial = listVaultInjectionReceipts(coreDb);
        expect(initial.length, 'accepted submit did not publish one receipt').toBe(1);
        const first = initial[0]!;
        const pkg = backend.lastPackage!;

        const workerDependencies = {
          coreDb,
          dataRoot,
          store,
          turnExecutor: executor,
          policyInterception: interception,
          readRuntimePolicy: () => manager.current().openKitConfig.policy?.mediation,
          repositoryWorkspaceDb: (id: string) => createTestWorkspaceDb(dataRoot, id),
        };
        const invoke = createOperationEngine(
          createVaultOperationImplementations(workerDependencies),
          workerDependencies
        );
        const worker = (opRequestId: string) => ({
          kind: 'worker' as const,
          actor: pkg.scope.triggerActor,
          lineage: { ...pkg.scope, packageSnapshotId: pkg.snapshotId },
          requestId: opRequestId,
          bindings: { workspaceId, bindingThreadId: threadId, requestId: opRequestId },
        });
        const observations = () => {
          const db = openWorkspaceReleaseReadDb(dataRoot, workspaceId);
          try {
            return {
              decisions: listExportableWorkspacePermissionDecisions(db, workspaceId).filter((row) =>
                row.enforcementPoint.startsWith('vault.binding-')
              ),
              audit: listWorkspaceAuditEvents(db, workspaceId),
            };
          } finally {
            closeTestCoreDb(db);
          }
        };
        const assertPolicyAndAudit = (
          operation: string,
          opRequestId?: string,
          outcome = 'succeeded'
        ) => {
          const observed = observations();
          const decisions = observed.decisions.filter(
            (row) =>
              row.enforcementPoint === `${operation}@decide` &&
              row.result === 'allow' &&
              row.action === 'vault.use'
          );
          expect(decisions.length > 0, 'operation bypassed current PermissionDecision').toBe(true);
          expect(
            decisions.every((row) => observed.audit.some((event) => event.id === row.auditEventId)),
            'PermissionDecision lost linked Audit'
          ).toBe(true);
          expect(
            listServerAuditEvents(coreDb).some(
              (event) =>
                event.action === operation &&
                event.outcome === outcome &&
                (!opRequestId || event.requestId === opRequestId)
            ),
            'operation lost canonical Audit result'
          ).toBe(true);
        };

        assertPolicyAndAudit('vault.binding-deliver');

        if (ending.startsWith('policy-')) {
          const userId =
            pkg.scope.triggerActor.kind === 'user' ? pkg.scope.triggerActor.id : LOCAL_USER_ID;
          const administrator = { kind: 'local' as const, userId };
          const personal = await store.ensureQuickChatWorkspace(userId);
          const reviewThread = await store.createThread(
            personal.id,
            'Synthetic Policy review',
            allocateEntityId('th'),
            'administration',
            { visibility: 'private', privateOwnerUserId: userId }
          );
          const reviewTurn = await store.createTurn(
            personal.id,
            reviewThread.id,
            'Review this exact reference-only gate.',
            { kind: 'user', id: userId },
            null
          );
          const files = new RuntimeConfigFileService({
            dataRoot,
            userId,
            workspaceIds: [workspaceId, personal.id],
            runtimeConfigManager: manager,
            readRuntimeConfigStatus: () => manager.status(),
          });
          const handles: ReturnType<typeof createTestWorkspaceDb>[] = [];
          try {
            const configuration = createAdministrationConfiguration({
              actor: administrator,
              coreDb,
              store,
              files,
              runtimeConfig: () => manager.current(),
              reload: async () => await manager.reload({ mode: 'safe', dryRun: false }),
              repositoryWorkspaceDb: (id) => {
                const db = createTestWorkspaceDb(dataRoot, id);
                handles.push(db);
                return db;
              },
              inflightCommands: new WeakMap(),
            });
            const propose = (proposed: PolicyDocumentV1) =>
              configuration.propose(
                {
                  targetFamily: 'policy',
                  targetId: 'server',
                  expectedRevision: files.readFile('server.jsonc').file.revision!,
                  changes: {
                    proposed,
                    rationale: 'Synthetic acceptance of this exact reference-only operation.',
                  },
                },
                { threadId: reviewThread.id, turnId: reviewTurn.id, requestId: randomUUID() }
              );
            const principal = { kind: 'human' as const, id: userId };
            const anchor = {
              owner: { kind: 'workspace' as const, workspaceId },
              kind: 'workspace',
              id: workspaceId,
            };
            const scope = {
              subjects: [principal],
              actions: ['vault.use'],
              resources: [{ kind: 'container' as const, container: anchor }],
            };
            const document: PolicyDocumentV1 = {
              schemaVersion: 1,
              statements: [
                {
                  id: 'synthetic-vault-participant',
                  kind: 'binding',
                  author: principal,
                  authority: { kind: 'human', userId },
                  authoredAt: new Date().toISOString(),
                  state: 'active',
                  scope,
                  lifetime: { anchor },
                  operation: 'vault.binding-replace',
                  stage: ending === 'policy-observe' ? 'completed' : 'decide',
                  mode: ending === 'policy-observe' ? 'observe' : 'gate',
                  participant: {
                    kind: 'deterministic',
                    id: 'synthetic-carrier-participant',
                    version: `sha256:${'1'.repeat(64)}`,
                  },
                  inputDisclosure: scope,
                  order: 0,
                  timeoutMs: 5000,
                  failure: 'error',
                  circuit: { failures: 1, recoveryAfterMs: 60000 },
                },
              ],
            };
            const proposed = await propose(document);
            expect(
              manager
                .current()
                .openKitConfig.policy?.mediation?.statements.some(
                  (row) => row.id === 'synthetic-vault-participant'
                ) ?? false,
              'candidate creation activated participant authority'
            ).toBe(false);
            let refused = false;
            await configuration
              .apply({
                requestId: randomUUID(),
                candidate: proposed.candidate,
                confirmation: {
                  ...proposed.confirmation,
                  contentDigest: `sha256:${'0'.repeat(64)}`,
                },
              })
              .catch(() => {
                refused = true;
              });
            expect(refused, 'unconfirmed candidate changed Policy').toBe(true);
            const applied = await configuration.apply({
              requestId: randomUUID(),
              candidate: proposed.candidate,
              confirmation: proposed.confirmation,
            });
            expect(
              applied.persisted && applied.reload === 'applied',
              'real candidate did not activate'
            ).toBe(true);

            const disableActor = async () => {
              const disabled = await app.request(
                ...operationRequest(
                  'user.disable',
                  { targetUserId: userId },
                  {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ requestId: randomUUID() }),
                  }
                )
              );
              expect(disabled.status, 'canonical user.disable failed').toBe(200);
            };

            let participantSettled = false;
            let staleChangeApplied = false;
            const participant = {
              id: 'synthetic-carrier-participant',
              version: `sha256:${'1'.repeat(64)}`,
              invoke: vi.fn(async ({ proposal }: { proposal: unknown }) => {
                const encoded = JSON.stringify(proposal);
                const safe = proposal as PolicyProposal;
                expect(
                  safe.operation === 'vault.binding-replace' &&
                    safe.workspaceId === workspaceId &&
                    safe.capabilityCallId === null &&
                    typeof safe.resource === 'object' &&
                    typeof safe.inputReferences === 'object' &&
                    Object.values(safe.inputReferences).includes(first.planId) &&
                    Object.values(safe.inputReferences).includes(first.receiptId) &&
                    safe.inputAttributes.contract === 'operation-reference-summary-v1' &&
                    safe.inputAttributes.materialVersion === 2 &&
                    safe.inputAttributes.access === 'read-only' &&
                    !('serverId' in safe) &&
                    !('toolName' in safe),
                  'participant was given the wrong operation contract'
                ).toBe(true);
                expect(
                  [material, replacement, targetPath].some((value) => encoded.includes(value)),
                  'participant received material or a credential destination'
                ).toBe(false);
                if (ending === 'policy-observe') {
                  expect(replacementCalls > 0, 'completed observation preceded the effect').toBe(
                    true
                  );
                  participantSettled = true;
                  return { observed: true };
                }
                if (ending === 'policy-authority-change') await disableActor();
                if (ending === 'policy-stale') {
                  const changed = await propose({
                    schemaVersion: 1,
                    statements: [
                      ...document.statements,
                      {
                        ...document.statements[0]!,
                        id: 'synthetic-vault-inactive-revision-marker',
                        state: 'inactive',
                      },
                    ],
                  });
                  await configuration.apply({
                    requestId: randomUUID(),
                    candidate: changed.candidate,
                    confirmation: changed.confirmation,
                  });
                  staleChangeApplied = true;
                }
                participantSettled = true;
                return { decision: ending === 'policy-deny' ? 'deny' : 'allow' };
              }),
            };
            participantInvoke = participant.invoke;
            const rotated = vault.backend().rotate({ referenceId, material: replacement });
            await advanceActiveVaultReferenceVersion(coreDb, {
              expectedWriterGeneration: 0,
              referenceId,
              currentVersion: rotated.currentVersion,
              now: () => timestamp,
            });
            const replaceOpId = randomUUID();
            const pendingResponse = app.request(
              ...operationRequest(
                'vault.binding-replace',
                {},
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    workspaceId,
                    bindingThreadId: threadId,
                    planId: first.planId,
                    expectedReceiptId: first.receiptId,
                    materialVersion: 2,
                    requestId: replaceOpId,
                  }),
                }
              )
            );
            if (ending === 'policy-effect-authority-change') {
              await effectEntered.promise;
              await disableActor();
              effectRelease.resolve();
            }
            const response = await pendingResponse;
            const outcome = await response.json();
            expect(
              participant.invoke.mock.calls.length,
              'real admitted operation bypassed its Policy participant'
            ).toBe(1);
            expect(participantSettled, 'participant did not return its intended assessment').toBe(
              true
            );
            if (ending === 'policy-stale')
              expect(
                staleChangeApplied,
                'stale-Policy control did not activate its successor'
              ).toBe(true);
            const permits = ending === 'policy-allow' || ending === 'policy-observe';
            expect(
              response.status === 200,
              'participant or current Policy did not control effect release'
            ).toBe(permits);
            expect(replacementCalls, 'Policy released the wrong number of effects').toBe(
              permits ? 1 : 0
            );
            expect(
              listVaultInjectionReceipts(coreDb).length,
              'Policy refusal created a delivery receipt'
            ).toBe(permits ? 2 : 1);
            const db = openWorkspaceReleaseReadDb(dataRoot, workspaceId);
            handles.push(db);
            const decisions = listExportableWorkspacePermissionDecisions(db, workspaceId).filter(
              (row) => row.mediation?.operation === 'vault.binding-replace'
            );
            if (ending === 'policy-effect-authority-change') {
              expect(effectReadbackRejected, 'held effect did not recheck current authority').toBe(
                true
              );
              const final = decisions.filter((row) => row.mediation?.role === 'final');
              expect(final.length, 'same-effect readback decided or consumed again').toBe(1);
              expect(
                final[0]?.result,
                'authority control did not first reach actual Policy allow'
              ).toBe('allow');
            }
            if (permits || ending === 'policy-deny')
              expect(
                decisions.some(
                  (row) => row.mediation?.role === 'final' && row.mediation.kernel !== null
                ),
                'participant replaced the final real Kernel decision'
              ).toBe(true);
            expect(
              [material, replacement].some((value) =>
                JSON.stringify([
                  outcome,
                  decisions,
                  listServerAuditEvents(coreDb),
                  listWorkspaceAuditEvents(db, workspaceId),
                ]).includes(value)
              ),
              'Policy or operation evidence exposed material'
            ).toBe(false);
          } finally {
            for (const db of handles) closeTestCoreDb(db);
          }
          return;
        }

        // Real Worker read/list operations remain authorized for the active Worker lineage.
        const inspect = await invoke(
          'vault.injection-receipt-list',
          { workspaceId },
          { ...worker(randomUUID()), bindings: { workspaceId } }
        );
        expect(
          inspect.items.some((row) => row.receiptId === first.receiptId),
          'agent cannot inspect its admitted binding receipt'
        ).toBe(true);
        const plans = await invoke(
          'vault.injection-plan-list',
          { workspaceId },
          { ...worker(randomUUID()), bindings: { workspaceId } }
        );
        expect(
          plans.items.some((row) => row.planId === first.planId),
          'agent cannot inspect its admitted binding plan'
        ).toBe(true);

        const rotated = vault.backend().rotate({ referenceId, material: replacement });
        await advanceActiveVaultReferenceVersion(coreDb, {
          expectedWriterGeneration: 0,
          referenceId,
          currentVersion: rotated.currentVersion,
          now: () => timestamp,
        });

        const requestOpId = randomUUID();
        const replaceInput = {
          workspaceId,
          bindingThreadId: threadId,
          planId: first.planId,
          expectedReceiptId: first.receiptId,
          materialVersion: 2,
          requestId: requestOpId,
        };

        // Explicit Worker refusal on human-only replace and revoke operations.
        const workerReplaceId = randomUUID();
        await expect(
          invoke(
            'vault.binding-replace',
            { ...replaceInput, requestId: workerReplaceId },
            worker(workerReplaceId)
          )
        ).rejects.toMatchObject({ status: 403 });
        expect(replacementCalls, 'Worker replace reached placement effect').toBe(0);

        const workerRevokeId = randomUUID();
        await expect(
          invoke(
            'vault.binding-revoke',
            {
              workspaceId,
              bindingThreadId: threadId,
              planId: first.planId,
              expectedReceiptId: first.receiptId,
              requestId: workerRevokeId,
            },
            worker(workerRevokeId)
          )
        ).rejects.toMatchObject({ status: 403 });
        expect(revokeCalls, 'Worker revoke reached placement effect').toBe(0);

        const sendHumanOperation = (
          operation:
            | 'vault.binding-replace'
            | 'vault.binding-revoke'
            | 'vault.injection-receipt-list',
          body: Record<string, unknown>
        ) =>
          app.request(
            ...operationRequest(
              operation,
              {},
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
              }
            )
          );

        // Stale receipt rejection through authenticated human operation request.
        const staleReceiptResponse = await sendHumanOperation('vault.binding-replace', {
          ...replaceInput,
          expectedReceiptId: randomUUID(),
        });
        expect(
          staleReceiptResponse.status !== 200 && replacementCalls === 0,
          'stale receipt reached placement effect'
        ).toBe(true);
        assertPolicyAndAudit('vault.binding-replace', requestOpId, 'failed');

        // Stale Vault generation rejection.
        const staleVersionId = randomUUID();
        const staleVersionResponse = await sendHumanOperation('vault.binding-replace', {
          ...replaceInput,
          materialVersion: 1,
          requestId: staleVersionId,
        });
        expect(
          staleVersionResponse.status !== 200 && replacementCalls === 0,
          'stale Vault generation reached placement effect'
        ).toBe(true);

        // Unauthorized / forged actor rejection.
        const unauthorizedId = randomUUID();
        await expect(
          invoke(
            'vault.binding-replace',
            { ...replaceInput, requestId: unauthorizedId },
            {
              kind: 'public',
              actor: { kind: 'local', userId: testEntityId('usr', randomUUID()) },
            }
          )
        ).rejects.toThrow();
        expect(replacementCalls, 'forged authority reached placement effect').toBe(0);

        // Shared Workspace mutation fence refusal.
        const frozenId = randomUUID();
        await getControlStoreWorkerClient().closeWorkspaceMutations(dataRoot, workspaceId);
        try {
          const frozenResponse = await sendHumanOperation('vault.binding-replace', {
            ...replaceInput,
            requestId: frozenId,
          });
          expect(
            frozenResponse.status !== 200 && replacementCalls === 0,
            'binding effect bypassed Workspace mutation closure'
          ).toBe(true);
        } finally {
          getControlStoreWorkerClient().reopenWorkspaceMutations(dataRoot, workspaceId);
        }

        // Actual live replacement through authenticated human operation request.
        weakReplacement = ending === 'weak-replace';
        const replacementId = randomUUID();
        const cleanupsBeforeReplacement = backend.calls.filter(
          (call) => call === 'cleanupSession'
        ).length;
        const replaceResponse = await sendHumanOperation('vault.binding-replace', {
          ...replaceInput,
          requestId: replacementId,
        });
        const replaceOutcome = await replaceResponse.json();
        const rejected = replaceResponse.status !== 200;
        let result: unknown = replaceOutcome;

        expect(replacementCalls, 'replacement did not reach the live placement').toBe(1);
        const after = listVaultInjectionReceipts(coreDb);
        if (ending === 'large-unrelated-package') {
          expect(pkg.runtime.image.kind).toBe('build');
          expect(Buffer.byteLength(JSON.stringify(pkg))).toBeGreaterThan(1024 * 1024);
          expect(JSON.stringify(pkg.runtime.image)).toContain(unrelatedDockerfile.slice(25, 100));
          expect(replacementRequests).toHaveLength(1);
          expect(replacementRequests[0]).not.toContain(unrelatedDockerfile.slice(25, 100));
          expect(Buffer.byteLength(replacementRequests[0]!)).toBeLessThan(1024 * 1024);
        }
        if (ending === 'lost-replacement-ack-closing-failure') {
          expect(rejected).toBe(true);
          expect(droppedReplacementAck).toBe(true);
          expect(replacementRequests).toHaveLength(1);
          expect(originalUnknown).toBeInstanceOf(ControlStoreWorkerError);
          expect(originalUnknown).toMatchObject({ commit: 'unknown' });
          expect(replaceResponse.status).toBe(409);
          expect(replaceOutcome).toMatchObject({
            code: 'recovery_required',
          });
          expect(closingFailure).toBeInstanceOf(ControlStoreWorkerError);
          expect(closingFailure).toMatchObject({ commit: 'not-committed' });
          expect(backend.calls.filter((call) => call === 'cleanupSession')).toHaveLength(
            cleanupsBeforeReplacement + 1
          );
          expect(executionAttempts.requireSchedulerExecutionAttempt(coreDb, attemptId).phase).toBe(
            'open'
          );
          expect(after).toHaveLength(2);
          expect(after.find((row) => row.receiptId === first.receiptId)?.revocationStatus).toBe(
            'revoked'
          );
          expect(after.filter((row) => row.revocationStatus === 'active')).toHaveLength(1);
          expect(
            [material, replacement].some((value) =>
              JSON.stringify([replaceOutcome, after, replacementRequests]).includes(value)
            )
          ).toBe(false);
          return;
        }

        if (ending === 'weak-replace') {
          expect(rejected, 'weaker realized protection admitted').toBe(true);
          expect(after.length, 'unproved replacement created a durable receipt').toBe(1);
          expect(
            executionAttempts.requireSchedulerExecutionAttempt(coreDb, attemptId).phase ===
              'closing',
            'unproved replacement left execution usable'
          ).toBe(true);
          assertPolicyAndAudit('vault.binding-replace', replacementId, 'failed');
        } else {
          expect(rejected, 'exact placement proof refused').toBe(false);
          expect(after.length).toBe(2);
          const successor = after.find((row) => row.receiptId !== first.receiptId)!;
          expect(
            successor.revocationStatus === 'active' &&
              after.find((row) => row.receiptId === first.receiptId)?.revocationStatus ===
                'revoked',
            'replacement did not advance the exact receipt generation'
          ).toBe(true);
          const actual = JSON.parse(successor.backendSummary);
          expect(
            actual.materialVersion === 2 &&
              actual.replacesReceiptId === first.receiptId &&
              actual.realizedProtection.excludedFromExport === true
          ).toBe(true);
          assertPolicyAndAudit('vault.binding-replace', replacementId);

          const duplicateResponse = await sendHumanOperation('vault.binding-replace', {
            ...replaceInput,
            requestId: replacementId,
          });
          expect(
            duplicateResponse.status !== 200 && replacementCalls === 1,
            'duplicate replacement overwrote its successor'
          ).toBe(true);

          const revokeId = randomUUID();
          const revokeInput = {
            workspaceId,
            bindingThreadId: threadId,
            planId: first.planId,
            expectedReceiptId: successor.receiptId,
            requestId: revokeId,
          };
          const revokeResponse = await sendHumanOperation('vault.binding-revoke', revokeInput);
          const removed = await revokeResponse.json();
          const revokeRejected = revokeResponse.status !== 200;
          expect(revokeCalls).toBe(1);
          expect(
            revokeRejected === removalUnknown,
            `unproved removal was reported as completed (status=${revokeResponse.status}, body=${JSON.stringify(removed)})`
          ).toBe(true);
          expect(
            getVaultGrant(coreDb, grantId)?.status === 'active',
            'binding revoke incorrectly revoked the reusable grant'
          ).toBe(true);
          if (removalUnknown) {
            expect(
              executionAttempts.requireSchedulerExecutionAttempt(coreDb, attemptId).phase ===
                'closing',
              'unknown removal left execution usable'
            ).toBe(true);
          } else {
            expect(
              listVaultInjectionReceipts(coreDb).every((row) => row.revocationStatus === 'revoked'),
              'removed binding retained active receipts'
            ).toBe(true);
            expect(
              listVaultInjectionPlans(coreDb).find((row) => row.planId === first.planId)?.status ===
                'revoked'
            ).toBe(true);
          }
          assertPolicyAndAudit(
            'vault.binding-revoke',
            revokeId,
            removalUnknown ? 'failed' : 'succeeded'
          );
          if (publishFinal) {
            const terminalEvents = () =>
              store.getTurnEvents(turn.id).filter((event) => event.event === 'turn.completed');
            const originalTerminals = terminalEvents();
            expect(originalTerminals).toHaveLength(1);
            expect(originalTerminals[0]?.data).toMatchObject({
              type: 'turn-completed',
              stopReason: 'aborted',
              turn: { status: 'interrupted' },
            });
            expect(await readAdmittedResidentWorker(coreDb, { workspaceId, threadId })).toBeNull();
            const originalReceipts = listVaultInjectionReceipts(coreDb);
            const replayResponse = await sendHumanOperation('vault.binding-revoke', revokeInput);
            expect(replayResponse.status).toBe(200);
            expect(await replayResponse.json()).toEqual(removed);
            expect(terminalEvents()).toEqual(originalTerminals);
            expect(listVaultInjectionReceipts(coreDb)).toEqual(originalReceipts);
            expect(revokeCalls).toBe(1);
          }
          if (ending === 'external-removed') {
            const historyResolution = vi.spyOn(vault.backend(), 'resolve');
            try {
              const historyResponse = await sendHumanOperation('vault.injection-receipt-list', {
                workspaceId,
              });
              expect(historyResponse.status).toBe(200);
              const history = (await historyResponse.json()) as {
                items: Array<{ receiptId: string; revocationStatus: string }>;
              };
              expect(
                history.items.some(
                  (row) =>
                    row.receiptId === successor.receiptId && row.revocationStatus === 'revoked'
                ),
                'proved removal erased authorized inspection history'
              ).toBe(true);
              expect(
                historyResolution,
                'history inspection resolved material'
              ).not.toHaveBeenCalled();
              expect(revokeCalls, 'history inspection contacted placement cleanup').toBe(1);
            } finally {
              historyResolution.mockRestore();
            }
          }
          result = [result, removed];
        }

        const retained = [
          result,
          inspect,
          plans,
          listServerAuditEvents(coreDb),
          observations(),
          listVaultInjectionPlans(coreDb),
          listVaultInjectionReceipts(coreDb),
          listVaultUseRecords(coreDb),
        ];
        expect(
          [material, replacement].some((value) => JSON.stringify(retained).includes(value)),
          'material crossed operation or retained evidence surface'
        ).toBe(false);
      } finally {
        acknowledgement?.mockRestore();
        closingStage?.mockRestore();
        replacementStage?.mockRestore();
        release.resolve();
        await execution?.catch(() => {});
        vault.lock();
        closeTestCoreDb(coreDb);
        await disposeTestStore(dataRoot);
      }
    }
  );
});
