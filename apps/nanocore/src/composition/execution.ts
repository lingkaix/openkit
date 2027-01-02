import { isDeepStrictEqual } from 'node:util';
import {
  OPERATION_DEFINITIONS,
  type TurnDeliveredFiles,
  type TurnSandboxDrain,
} from '@openkit/app-api-schemas';
import { isSealedTurnTerminal, responsibleUserIdForActor } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { computeReadiness, isAgentLaunchable } from '../agents/readiness.js';
import { selectAgent } from '../agents/selector.js';
import { resolveAgentSetup } from '../agents/setup-resolver.js';
import { evaluateOpenKitAccessTokenUsability } from '../auth/access-token.js';
import { DeploymentAdminRequiredError } from '../auth/access-token-store.js';
import { auditAuthenticationFromActor, resolveDelegatedBy } from '../auth/audit-attribution.js';
import { type Actor, isDeploymentAdminActor } from '../auth/identity.js';
import { readCoreAuthorityOffMain } from '../auth/identity-storage.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { scopeAuthorityFailure } from '../bootstrap/readiness.js';
import {
  captureCoverageOf,
  resolveDefaultAgentId,
  selectAdmittedTurnConfigRefs,
} from '../config/runtime-config.js';
import { projectedWorkspaceSettings } from '../config/workspace-config-lookup.js';
import { reportWorkerImageNotice } from '../diagnostics/setup.js';
import { filesSyncStorageOperations } from '../files/files-storage-operations.js';
import type { CapturedCall } from '../history/approved-commands.js';
import { closedThreadsOf, policyAuthorFacts } from '../history/thread-access.js';
import type { ExpectedAgentConfigPredicate } from '../history/turn-command-operations.js';
import type { ReadTurnExecutionFacts } from '../history/turn-operations.js';
import { getTurn, getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { createHostFenceOperations } from '../hosts/host-fence.js';
import { settleHostFencesOffMain } from '../hosts/host-fence-storage.js';
import { readWorkerImageEnvironmentOffMain } from '../hosts/nanohost-desired-objects-storage-ops.js';
import { prepareOperation, workspaceAuthority } from '../operation-admission.js';
import { type AdmittedOperationContext, publicOperationActor } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import {
  authorizeWorkspace,
  isCurrentDeploymentAdministrator,
  isUsablePresentedCredential,
  isWorkspaceOperationAuthorized,
  requireAdministratorOperation,
} from '../policy/operation-authorizer.js';
import {
  admissionOfApprovedCall,
  currentWorkerLineageWorkspaceAuthority,
  peopleBehindSchedulerAdmission,
  selectorForSchedulerAdmission,
} from '../policy/worker-lineage-authorizer.js';
import { assertAgentWorkNotPaused } from '../runtime/agent-work-pause.js';
import {
  type AutomationSelectionOutcome,
  mayPersonRunOccurrence,
  runAutomationScanOnce,
} from '../runtime/automation-admission.js';
import { createAutomationOperationImplementations } from '../runtime/automation-operations.js';
import { AutomationStore } from '../runtime/automation-store.js';
import { createDeletedWorkspaceStorageRemoval } from '../runtime/deleted-workspace-storages.js';
import { createEnvironmentOperationImplementations } from '../runtime/environment-operation-implementations.js';
import { createExecutionAttentionSource } from '../runtime/execution-attention.js';
import {
  findAdmissionOfWorkerRequestOffMain,
  findWorkerAdmissionForInferenceOffMain,
  type LiveTurnSandboxDrainInput,
  listOpenExecutionSandboxesOffMain,
  readEffectiveLaunchOffMain,
  readLiveTurnSandboxDrainOffMain,
} from '../runtime/execution-turn-storage-ops.js';
import { createExternalTriggerOperationImplementations } from '../runtime/external-trigger-operations.js';
import { buildTurnImageObjectInput } from '../runtime/nanohost-image-journal.js';
import { SHARED_SANDBOX_PARITY_UNAVAILABLE_MESSAGE } from '../runtime/sandbox-sharing-admission.js';
import { createSchedulerAdmissionOperationImplementations } from '../runtime/scheduler-admission-operations.js';
import { createStoppedWorkOperations } from '../runtime/stopped-work.js';
import { submissionIdOf } from '../runtime/submission-mark.js';
import {
  createTeamToolServers,
  readToolServersNotSupplied,
  requireCurrentDefinitionReview,
} from '../runtime/team-tools.js';
import { DEFINITION_REVIEW } from '../runtime/tool-definition-review.js';
import type { TurnExecution, TurnStart } from '../runtime/turn-execution.js';
import { concludeInstruction } from '../runtime/turn-steer-obligations.js';
import { findWorkerCheckpointByTurnOffMain } from '../runtime/worker-checkpoints.js';
import { readerOf } from '../runtime/worker-context.js';
import { readTakenContext } from '../runtime/worker-context-record.js';
import type { WorkerControlGateway } from '../runtime/worker-control-gateway.js';
import { createWorkerCredentialHelper } from '../runtime/worker-credential-helper.js';
import {
  createWorkerEnvironmentRuntimeEffects,
  type WorkerEnvironmentRuntimeEffects,
} from '../runtime/worker-environment-runtime-effects.js';
import { createWorkerHarnessBroker } from '../runtime/worker-harness-broker.js';
import { createWorkerLogin } from '../runtime/worker-login.js';
import { createWorkerObservationKeeper } from '../runtime/worker-observations.js';
import { createRecoveryOperationImplementations } from '../runtime/worker-recovery-operations.js';
import { admitWorkerSource } from '../runtime/worker-sources.js';
import {
  readWorkerStorageBindingOffMain,
  settleExpiredWorkerStoragePurgesOffMain,
} from '../runtime/worker-storage-binding-storage-ops.js';
import { createWorkerTools, type WorkerToolPorts } from '../runtime/worker-tools.js';
import { createWorkerTurnRunner, type WorkerTurnRunner } from '../runtime/worker-turn-runner.js';
import { storageGaveNoAnswer } from '../storage/control-store-errors.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { cancelMonotonicTimer, scheduleMonotonicTimer } from '../storage/core-write-time.js';
import type { CoreDb } from '../storage/db.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { activeWorkspaceTargets, workspaceTarget } from '../storage/workspace-target.js';
import { collectResolvedProviderIds } from '../turns/turn-admission.js';
import { admitStartedTurn, recordInputConsumed } from '../turns/turn-commands.js';
import type { StopWorkersOf } from '../vault/vault-operation-implementations.js';
import type { ReplaceSecretFile } from '../vault/worker-secret-bindings.js';
import {
  createWorkerEnvironmentActivation,
  createWorkerEnvironmentAffectedStorageDeriver,
  publishSelectedAgentConfigurationOffMain,
  type ReplaceWorkerEnvironmentResidentWork,
} from '../worker-environments/worker-environment-activation.js';
import { createWorkerEnvironmentOperationImplementations } from '../worker-environments/worker-environment-operation-implementations.js';
import { createWorkerEnvironmentOperations } from '../worker-environments/worker-environment-operations.js';
import {
  createWorkerEnvironmentPreparation,
  materializeRuntimeImage,
  readSelectedAgentConfigurationOffMain,
  type WorkerEnvironmentPreparationContext,
} from '../worker-environments/worker-environment-preparation.js';
import {
  closeInterruptedWorkerEnvironmentActivationsOffMain,
  type PreparationCredentialRef,
  readWorkerEnvironmentAudienceAndWorkOffMain,
} from '../worker-environments/worker-environment-storage-ops.js';
import {
  createWorkerImageUpkeep,
  type WorkerImageOutcomeHandler,
} from '../worker-environments/worker-image-upkeep.js';
import type { CoreModule, CoreServices } from './core-module.js';
import type { GatewayModule } from './gateway.js';
import type { HostsCoreModule } from './hosts.js';

/** Live Execution objects exported to later owner modules as Execution grows. */
export interface ExecutionCoreModule extends CoreModule {
  readonly automationStore: AutomationStore;
  /** Reads Execution-owned Turn facts (`contextPackageDigest` and `preparation`) for `turn.read`. */
  /** Runs a call of a Worker that a person approved. */
  readonly capturedCall: CapturedCall;
  readonly readTurnFacts: ReadTurnExecutionFacts;
  readonly readTurnSandboxDrain: (
    input: LiveTurnSandboxDrainInput,
    signal?: AbortSignal
  ) => Promise<TurnSandboxDrain | null>;
  /** Runs admitted Worker Turns. */
  readonly turnExecution: TurnExecution;
  /** The control channel of live Worker runs: their credential coordinates and session snapshots. */
  readonly workerControlGateway: WorkerControlGateway;
  /** Stops the Workers that got a withdrawn credential. */
  readonly stopWorkersOf: StopWorkersOf;
  readonly workspaceArchive: WorkerTurnRunner['workspaceArchive'];
  /** Gives a running Worker a newer version of a secret in the file that it has. */
  readonly replaceSecretFile: ReplaceSecretFile;
  readonly inspectWorkerImage: WorkerEnvironmentRuntimeEffects['inspectImage'];
  bindWorkerImageOutcome(handler: WorkerImageOutcomeHandler): void;
  /** The existing scan wakes one other pass. Null removes it. */
  bindKnowledgeScan(scan: (() => void) | null): void;
  /** The existing scan wakes the Goal timed-check pass (startAt, dueAt, review cadence). Null removes it. */
  bindGoalScan(scan: (() => void) | null): void;
  /** Binds the Turn interrupt admission owner so resident replacement enforces its predicate in the admitting tx. */
  bindTurnInterruptAdmission(
    admitInterrupt:
      | ((
          input: {
            readonly workspaceId: string;
            readonly threadId: string;
            readonly turnId: string;
            readonly requestId: string;
          },
          context: AdmittedOperationContext,
          options?: { readonly expectedAgentConfig?: ExpectedAgentConfigPredicate | undefined }
        ) => Promise<void>)
      | null
  ): void;
}

/** When Core looks at the time limits of the Volume deletions again after a look failed. */
const VOLUME_PURGE_RETRY_MS = 30_000;

/** Execution: Automations, Scheduler queue operations, Worker environments, and Worker execution loops. */
export function createExecutionModule(
  services: CoreServices,
  hosts: HostsCoreModule,
  gateway: GatewayModule
): ExecutionCoreModule {
  const { admission, dataRoot, mode, runtimeConfig, shutdown } = services;
  const automationStore = new AutomationStore({ dataRoot } as CoreDb);

  const requireCurrentAdministrator = async (actor: Actor): Promise<void> => {
    await withWorkerWorkspaceMembership(
      admission,
      { ...workspaceAuthority(admission, actor), mode: 'all' },
      () => {
        requireAdministratorOperation(admission, actor, 'workspace.configure');
      }
    );
  };

  const loadAdminClosed = (actor: Actor, workspaceIds: readonly string[]) => {
    const uniqueWorkspaceIds = [...new Set(workspaceIds.filter((id) => id.length > 0))];
    const extraUserIds = new Set<string>([actor.userId]);
    const includeAdminTokensForUserIds = new Set<string>();
    for (const workspaceId of uniqueWorkspaceIds) {
      const authors = policyAuthorFacts({ dataRoot }, workspaceId);
      for (const userId of authors.includeAdminTokensForUserIds ?? []) {
        includeAdminTokensForUserIds.add(userId);
      }
      for (const userId of authors.extraUserIds ?? []) extraUserIds.add(userId);
    }
    return withWorkerWorkspaceMembership(
      admission,
      {
        ...workspaceAuthority(admission, actor),
        ...(includeAdminTokensForUserIds.size > 0
          ? { includeAdminTokensForUserIds: [...includeAdminTokensForUserIds] }
          : {}),
        ...(uniqueWorkspaceIds.length === 1
          ? { mode: 'workspace' as const, workspaceId: uniqueWorkspaceIds[0]! }
          : { mode: 'all' as const }),
        extraUserIds: [...extraUserIds],
      },
      () =>
        closedThreadsOf({ dataRoot, runtimeConfig }, { kind: 'public', actor }, uniqueWorkspaceIds)
    );
  };

  /**
   * Null when the credential that started the preparation does not count any more. A person whose
   * credential still counts, but who may no longer prepare, is refused.
   */
  const resumePreparationActor = async (
    workspaceId: string,
    userId: string,
    originalAuth: PreparationCredentialRef
  ): Promise<WorkerEnvironmentPreparationContext | null> => {
    if (originalAuth.kind === 'local' && mode !== 'local') return null;
    const credential: Actor =
      originalAuth.kind === 'local'
        ? { kind: 'local', userId }
        : originalAuth.kind === 'session'
          ? { kind: 'session', userId, sessionId: originalAuth.id }
          : { kind: 'token', userId, tokenId: originalAuth.id, tokenScope: 'server-admin' };
    const { authority } = await readCoreAuthorityOffMain(dataRoot, {
      dataRoot,
      mode: 'none',
      actor: credential,
      includeAdminTokensForUserIds: [userId],
    });
    const user = authority.users[userId];
    if (!user?.active || (credential.kind === 'local' && user.kind !== 'local')) return null;
    const now = new Date();
    const usableTokens = (user.ownedServerAdminTokens ?? []).filter(
      (token) => evaluateOpenKitAccessTokenUsability(token, now).usable
    );
    const { tokenId: adminTokenId } =
      usableTokens.find(({ tokenId }) => tokenId === user.defaultServerAdminTokenId) ??
      usableTokens[0] ??
      {};
    const actor: Actor =
      credential.kind === 'session' && adminTokenId ? { ...credential, adminTokenId } : credential;
    const isUsable = await withWorkerWorkspaceMembership(
      admission,
      { ...workspaceAuthority(admission, actor), mode: 'all' },
      () => {
        if (!isUsablePresentedCredential(admission, actor)) return false;
        if (user.personalWorkspaceId !== workspaceId) throw new DeploymentAdminRequiredError();
        requireAdministratorOperation(admission, actor, 'workspace.configure');
        return true;
      }
    );
    if (!isUsable) return null;
    const closed = await loadAdminClosed(actor, [workspaceId]);
    return {
      actor,
      caller: { kind: 'user', userId, isDeploymentAdministrator: true, closed },
      signal: shutdown,
    };
  };

  const resolvePersonalWorkspaceId = async (userId: string): Promise<string> => {
    const reader = admission.readers.personalWorkspace;
    if (!reader) {
      throw new OperationError(
        'operation_unavailable',
        'Personal Workspace reader is unavailable.',
        503
      );
    }
    return reader(userId);
  };

  const readSelectedAgentConfig = (agentId: string, signal?: AbortSignal) =>
    readSelectedAgentConfigurationOffMain(dataRoot, agentId, signal ?? shutdown);

  const publishAgentConfig = (
    input: Parameters<typeof publishSelectedAgentConfigurationOffMain>[1]
  ) =>
    publishSelectedAgentConfigurationOffMain(
      { dataRoot, mode, runtimeConfig },
      { ...input, signal: input.signal ?? shutdown }
    );

  let volumePurgeExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  let volumePurgeScheduledAtMs: number | null = null;
  let volumePurgeSweepInFlight: Promise<void> | null = null;
  let volumePurgeSweepPending = false;
  let volumePurgeSweepPendingTimely = false;
  let unsubscribeStoragePurgeObserved: (() => void) | null = null;

  const armVolumePurgeExpiryTimer = (nextDeadlineAt: string | null): void => {
    if (shutdown.aborted) {
      cancelMonotonicTimer(volumePurgeExpiryTimer);
      volumePurgeExpiryTimer = undefined;
      volumePurgeScheduledAtMs = null;
      return;
    }
    if (!nextDeadlineAt) {
      cancelMonotonicTimer(volumePurgeExpiryTimer);
      volumePurgeExpiryTimer = undefined;
      volumePurgeScheduledAtMs = null;
      return;
    }
    const deadlineMs = Date.parse(nextDeadlineAt);
    if (!Number.isFinite(deadlineMs)) return;
    if (
      volumePurgeExpiryTimer !== undefined &&
      volumePurgeScheduledAtMs !== null &&
      volumePurgeScheduledAtMs <= deadlineMs
    ) {
      return;
    }
    cancelMonotonicTimer(volumePurgeExpiryTimer);
    volumePurgeScheduledAtMs = deadlineMs;
    const rawRemaining = deadlineMs - Date.now();
    const delayMs = rawRemaining <= 0 ? 0 : Math.min(2_147_483_647, Math.ceil(rawRemaining) + 1);
    volumePurgeExpiryTimer = scheduleMonotonicTimer(() => {
      volumePurgeExpiryTimer = undefined;
      volumePurgeScheduledAtMs = null;
      void runVolumePurgeSettlementSweep();
    }, delayMs);
    volumePurgeExpiryTimer.unref?.();
  };

  const runVolumePurgeSettlementSweep = (options?: {
    readonly storageRef?: string | undefined;
    readonly settleTimelyBeforeDeadline?: boolean | undefined;
  }): Promise<void> => {
    if (
      shutdown.aborted ||
      scopeAuthorityFailure(dataRoot, 'extension', 'nanohost')?.check === 'database'
    )
      return Promise.resolve();
    if (volumePurgeSweepInFlight) {
      volumePurgeSweepPending = true;
      if (options?.settleTimelyBeforeDeadline) volumePurgeSweepPendingTimely = true;
      return volumePurgeSweepInFlight;
    }
    const task = (async () => {
      try {
        const result = await settleExpiredWorkerStoragePurgesOffMain(dataRoot, {
          ...(options?.storageRef ? { storageRef: options.storageRef } : {}),
          ...(options?.settleTimelyBeforeDeadline ? { settleTimelyBeforeDeadline: true } : {}),
          signal: shutdown,
        });
        armVolumePurgeExpiryTimer(result.nextDeadlineAt);
      } catch (error) {
        if (
          !shutdown.aborted &&
          !(error instanceof ControlStoreWorkerError && error.code === 'not-open')
        ) {
          logRedactedErrorCause('worker_volume_purge_expiry_sweep_error', error, {});
          // The limits still hold, and nothing else would look at them before the next deletion.
          armVolumePurgeExpiryTimer(new Date(Date.now() + VOLUME_PURGE_RETRY_MS).toISOString());
        }
      } finally {
        volumePurgeSweepInFlight = null;
        if (volumePurgeSweepPending && !shutdown.aborted) {
          const timely = volumePurgeSweepPendingTimely;
          volumePurgeSweepPending = false;
          volumePurgeSweepPendingTimely = false;
          void runVolumePurgeSettlementSweep(
            timely ? { settleTimelyBeforeDeadline: true } : undefined
          );
        }
      }
    })();
    volumePurgeSweepInFlight = task;
    return task;
  };

  const workerEnvironmentRuntimeEffects = createWorkerEnvironmentRuntimeEffects({
    objectExchange: hosts.objectExchange,
  });

  const deletedWorkspaceStorages = createDeletedWorkspaceStorageRemoval({
    dataRoot,
    purgeStorage: workerEnvironmentRuntimeEffects.purgeStorage,
    waitForHost: (signal) => hosts.objectExchange.waitForSessionReady(signal),
    settle: (storageRef) =>
      runVolumePurgeSettlementSweep({ storageRef, settleTimelyBeforeDeadline: true }),
    shutdown,
  });

  const workerEnvironmentOperations = createWorkerEnvironmentOperations({
    dataRoot,
    admission,
    runtimeEffects: workerEnvironmentRuntimeEffects,
    onPurgePending: ({ deleteDeadlineAt }) => {
      armVolumePurgeExpiryTimer(deleteDeadlineAt);
    },
  });

  const deriveAffectedStorage = createWorkerEnvironmentAffectedStorageDeriver({
    dataRoot,
    admission,
  });

  const workerEnvironmentPreparation = createWorkerEnvironmentPreparation({
    dataRoot,
    shutdown,
    imageObjects: {
      waitForReady: (signal) => hosts.objectExchange.waitForSessionReady(signal),
      read: (objectId) => hosts.objectExchange.readImageObjectStatus(objectId),
      describe(operation, image) {
        return buildTurnImageObjectInput(
          operation,
          image.kind === 'reference'
            ? { imageReference: image.ref }
            : {
                ...image,
                dockerfile: image.input.content,
                dockerfileDigest: image.input.digest,
              }
        );
      },
      async admit({ objectId, operation, spec, dockerfileBody, settlementMeta, authorize }) {
        if (!(await authorize())) throw new Error('Worker image authorization changed.');
        await hosts.objectExchange.admitImageObject({
          objectId,
          operation,
          spec,
          ...(dockerfileBody ? { dockerfileBody } : {}),
          settlementMeta,
        });
      },
      result({ objectId, targetId }) {
        return hosts.objectExchange.waitForImageObject({
          objectId,
          targetId,
          requireDurableSettlement: true,
          observeHostLoss: true,
          signal: shutdown,
        });
      },
      withdraw: ({ objectId, targetId }) =>
        hosts.objectExchange.withdrawImageObject(objectId, targetId),
    },
    requireCurrentAdministrator,
    resumeActor: resumePreparationActor,
    resolvePersonalWorkspaceId,
    deriveAffectedStorage,
    readSelectedAgentConfig,
    runtimeEffects: workerEnvironmentRuntimeEffects,
  });

  let turnRunnerRef: WorkerTurnRunner | null = null;
  let turnInterruptAdmissionRef:
    | ((
        input: {
          readonly workspaceId: string;
          readonly threadId: string;
          readonly turnId: string;
          readonly requestId: string;
        },
        context: AdmittedOperationContext,
        options?: { readonly expectedAgentConfig?: ExpectedAgentConfigPredicate | undefined }
      ) => Promise<void>)
    | null = null;

  const replaceResidentWork: ReplaceWorkerEnvironmentResidentWork = async (input) => {
    const runner = turnRunnerRef;
    if (!runner) throw new Error('Worker turn runner is unavailable.');
    const { actor, affectedStorage, residentMembers, replaceNow, requestId, target } = input;
    if (affectedStorage.length !== 1) {
      throw new Error('Resident storage group is unavailable.');
    }
    const expected = affectedStorage[0]!;
    const personalWorkspaceId = await resolvePersonalWorkspaceId(actor.userId);
    const caller: StorageCaller = {
      kind: 'user',
      userId: actor.userId,
      isDeploymentAdministrator: isDeploymentAdminActor(actor),
      closed: await loadAdminClosed(
        actor,
        personalWorkspaceId
          ? [personalWorkspaceId, replaceNow.workspaceId]
          : [replaceNow.workspaceId]
      ),
    };
    const requireAuthority = async () => {
      const candidate = await workerEnvironmentPreparation.readResolved(
        { actor, caller, signal: shutdown },
        input.resolvedCandidate
      );
      await requireCurrentAdministrator(actor);
      await withWorkerWorkspaceMembership(
        admission,
        {
          ...workspaceAuthority(admission, actor),
          mode: 'workspace',
          workspaceId: replaceNow.workspaceId,
        },
        () => {
          if (
            !isWorkspaceOperationAuthorized(admission, actor, replaceNow.workspaceId, {
              mutating: true,
              policyOperation: 'workspace.configure',
            })
          ) {
            throw new Error('Worker environment authority changed.');
          }
        }
      );
      const binding = await readWorkerStorageBindingOffMain(dataRoot, expected.storageRef);
      if (!binding || binding.workspaceId !== replaceNow.workspaceId) {
        throw new Error('Worker storage association is unavailable.');
      }
      const threadIds = [
        replaceNow.threadId,
        ...binding.contributors.map((contributor) => contributor.threadId),
      ];
      const { visibleThreadIds } = await readWorkerEnvironmentAudienceAndWorkOffMain(dataRoot, {
        workspaceId: replaceNow.workspaceId,
        caller,
        threadIds,
        turnIds: [],
        signal: shutdown,
      });
      const visible = new Set(visibleThreadIds);
      if (
        !visible.has(replaceNow.threadId) ||
        !binding.contributors.every(
          (contributor) =>
            contributor.workspaceId === replaceNow.workspaceId &&
            contributor.responsibleUserId === actor.userId &&
            visible.has(contributor.threadId)
        )
      ) {
        throw new Error('Worker source audience changed.');
      }
      const selectedConfig = await readSelectedAgentConfigurationOffMain(
        dataRoot,
        target.agentId,
        shutdown
      );
      if (
        !selectedConfig ||
        !isDeepStrictEqual(selectedConfig.readSet, {
          ...candidate.resolved.configuration,
          expectedRevision: input.configuration.revision,
        }) ||
        selectedConfig.document.runtime.image.kind !== 'reference' ||
        selectedConfig.document.runtime.image.pullPolicy !== 'never' ||
        selectedConfig.document.runtime.image.ref !== candidate.resolved.image.digest
      ) {
        throw new Error('Selected Agent configuration revision or generation changed.');
      }
      return { binding, candidate };
    };

    const observeBindingDisposition = async (
      beforeBinding: NonNullable<Awaited<ReturnType<typeof readWorkerStorageBindingOffMain>>>,
      imageDigest: string
    ): Promise<'fenced' | 'reattached' | 'unchanged' | 'unknown'> => {
      const after = await readWorkerStorageBindingOffMain(dataRoot, expected.storageRef).catch(
        () => null
      );
      if (!after) return 'unknown';
      const openSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot, shutdown).catch(
        () => []
      );
      const liveSandbox =
        after.currentSandboxBindingRef !== null
          ? openSandboxes.find((row) => row.sandboxBindingRef === after.currentSandboxBindingRef)
          : undefined;
      if (
        after.state === 'attached' &&
        after.attachmentGeneration > beforeBinding.attachmentGeneration &&
        liveSandbox &&
        liveSandbox.imageDigest === imageDigest &&
        liveSandbox.lifecycleState === 'open'
      ) {
        return 'reattached';
      }
      if (after.state === 'idle' && after.currentSandboxBindingRef === null) {
        return 'fenced';
      }
      if (
        after.state === 'attached' &&
        after.currentSandboxBindingRef === beforeBinding.currentSandboxBindingRef &&
        after.attachmentGeneration === beforeBinding.attachmentGeneration
      ) {
        return 'unchanged';
      }
      return 'unknown';
    };

    // 1. Pre-interrupt authority and confirmation recheck. Failure before any interrupt leaves
    //    resident work untouched and reports "unchanged" (published, replacement not done).
    let before: NonNullable<Awaited<ReturnType<typeof readWorkerStorageBindingOffMain>>>;
    let candidate: Awaited<ReturnType<typeof workerEnvironmentPreparation.readResolved>>;
    try {
      const verified = await requireAuthority();
      before = verified.binding;
      candidate = verified.candidate;
    } catch {
      return [{ ...expected, disposition: 'unchanged' }];
    }
    if (before.revision !== expected.expectedRevision || !runner.turnExecution.canWait()) {
      return [{ ...expected, disposition: 'unchanged' }];
    }

    // 2. Only the Turn named by replaceNow.threadId is eligible for interruption.
    //    Sibling resident Turns sharing the storage are never interrupted.
    const namedMembers = residentMembers.filter(
      (member) => member.threadId === replaceNow.threadId && member.turnId !== null
    );
    if (namedMembers.length !== 1) {
      const disposition =
        before.state === 'idle' && before.currentSandboxBindingRef === null
          ? ('fenced' as const)
          : ('unchanged' as const);
      return [{ ...expected, disposition }];
    }
    const namedMember = namedMembers[0]!;
    const namedTurnId = namedMember.turnId!;

    const history = workspaceHistory(dataRoot, replaceNow.workspaceId, caller);

    // 3. Per-Turn interrupt admission: recheck live confirmation authority immediately before
    //    admitting interrupt. If the Turn already ended on its own, keep its own terminal result
    //    and do not start a successor ("nothing to replace").
    try {
      await requireAuthority();
    } catch {
      return [{ ...expected, disposition: 'unchanged' }];
    }
    const initialTurn = await getTurnMetadata(history, namedTurnId);
    if (isSealedTurnTerminal(initialTurn.status)) {
      return [
        {
          ...expected,
          disposition: await observeBindingDisposition(before, candidate.resolved.image.digest),
        },
      ];
    }

    const expectedAgentConfig: ExpectedAgentConfigPredicate = {
      agentId: target.agentId,
      expectedRevisionId: input.configuration.revision,
      targetGeneration: input.targetGeneration,
    };
    const interruptRequest = {
      workspaceId: replaceNow.workspaceId,
      threadId: namedMember.threadId,
      turnId: namedTurnId,
      requestId: deterministicUuid([
        'worker_environment.activate.interrupt',
        requestId,
        namedMember.threadId,
        namedTurnId,
      ]),
    };
    try {
      if (turnInterruptAdmissionRef) {
        const admitInterrupt = turnInterruptAdmissionRef;
        const prepared = await prepareOperation(
          admission,
          OPERATION_DEFINITIONS['turn.interrupt'],
          interruptRequest,
          { kind: 'public', actor }
        );
        await prepared.run(async ({ input: admittedInput, context }) => {
          if (context.kind === 'bootstrap') {
            throw new OperationError('core.auth.unauthenticated', 'Authentication required.', 401);
          }
          await admitInterrupt(
            admittedInput as {
              readonly workspaceId: string;
              readonly threadId: string;
              readonly turnId: string;
              readonly requestId: string;
            },
            context,
            { expectedAgentConfig }
          );
        });
      } else {
        try {
          await requireAuthority();
        } catch {
          return [
            {
              ...expected,
              disposition: await observeBindingDisposition(before, candidate.resolved.image.digest),
            },
          ];
        }
        await services.invoke('turn.interrupt', interruptRequest, { kind: 'public', actor });
      }
    } catch (error) {
      const provedInterruptRefusal =
        error instanceof OperationError &&
        error.code !== 'recovery_required' &&
        (error.status === 400 ||
          error.status === 401 ||
          error.status === 403 ||
          error.status === 404 ||
          error.status === 409);
      if (provedInterruptRefusal) {
        return [
          {
            ...expected,
            disposition: await observeBindingDisposition(before, candidate.resolved.image.digest),
          },
        ];
      }
      return [{ ...expected, disposition: 'unknown' }];
    }

    // 4. Wait for the named Turn to reach a terminal state. If it finishes on its own (not
    //    interrupted), keep its own terminal result and do not start a successor. If terminal
    //    status cannot be proved before the deadline, report unknown and start no successor.
    const deadline = Date.now() + 20_000;
    let settledTurn: Awaited<ReturnType<typeof getTurnMetadata>> | null = null;
    for (;;) {
      if (shutdown.aborted) {
        return [{ ...expected, disposition: 'unknown' }];
      }
      const turn = await getTurnMetadata(history, namedTurnId);
      if (isSealedTurnTerminal(turn.status)) {
        settledTurn = turn;
        break;
      }
      if (Date.now() >= deadline) {
        return [{ ...expected, disposition: 'unknown' }];
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (settledTurn.status !== 'interrupted' && settledTurn.status !== 'cancelled') {
      return [
        {
          ...expected,
          disposition: await observeBindingDisposition(before, candidate.resolved.image.digest),
        },
      ];
    }

    // 5. Prove old writers are fenced (storage released to idle with no active sandbox binding)
    //    before ordinary successor admission. An unproved fence blocks successor start and
    //    reports unknown — never "reattached".
    let released = await readWorkerStorageBindingOffMain(dataRoot, expected.storageRef).catch(
      () => null
    );
    const releaseDeadline = Math.min(deadline, Date.now() + 5_000);
    while (
      released &&
      released.state === 'attached' &&
      released.revision === before.revision &&
      Date.now() < releaseDeadline &&
      !shutdown.aborted
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      released = await readWorkerStorageBindingOffMain(dataRoot, expected.storageRef).catch(
        () => null
      );
    }
    const fenceProved =
      released !== null &&
      released.scopeDigest === before.scopeDigest &&
      released.layoutDigest === before.layoutDigest &&
      released.attachmentGeneration === before.attachmentGeneration &&
      released.state === 'idle' &&
      released.currentSandboxBindingRef === null &&
      (released.revision === before.revision + 1 ||
        (before.state === 'idle' && released.revision === before.revision));
    if (!fenceProved || !released) {
      return [{ ...expected, disposition: 'unknown' }];
    }

    // 6. Recheck publication, proved admitted environment, and current launch authority before
    //    admitting the ordinary successor Turn. Any refusal after fencing leaves storage "fenced"
    //    with no successor started.
    let snapshot: ReturnType<typeof runtimeConfig.current>;
    let selectedAgent: ReturnType<typeof selectAgent>;
    let setup: ReturnType<typeof resolveAgentSetup>['setup'];
    try {
      await requireAuthority();
      const admittedEnvironment = await readWorkerImageEnvironmentOffMain(dataRoot, {
        imageDigest: candidate.resolved.image.digest,
        inputDigest: commandInputHash(materializeRuntimeImage(candidate.authored.declaration)),
        mode: 'defaults',
      });
      if (
        !admittedEnvironment.defaults ||
        admittedEnvironment.defaults.imageDigest !== candidate.resolved.image.digest ||
        !candidate.resolved.image.environmentDefaults ||
        admittedEnvironment.defaults.defaultsDigest !==
          candidate.resolved.image.environmentDefaults.defaultsDigest
      ) {
        throw new Error('Prepared Worker environment is not proved.');
      }
      snapshot = runtimeConfig.current();
      assertAgentWorkNotPaused(snapshot.openKitConfig.security?.pauseAgentWork);
      await withWorkerWorkspaceMembership(
        admission,
        {
          ...workspaceAuthority(admission, actor),
          mode: 'workspace',
          workspaceId: replaceNow.workspaceId,
        },
        () => {
          if (
            !authorizeWorkspace(admission, actor, replaceNow.workspaceId, {
              mutating: true,
              policyOperation: 'turn.run',
            }) ||
            !authorizeWorkspace(admission, actor, replaceNow.workspaceId, {
              mutating: true,
              policyOperation: 'runtime.launch',
            })
          ) {
            throw new Error('Worker launch authority denied.');
          }
        }
      );
      const workspaceConfig = projectedWorkspaceSettings(snapshot, replaceNow.workspaceId)?.config;
      const userConfig = snapshot.userConfigs.find(({ userId }) => userId === actor.userId)?.config;
      selectedAgent = selectAgent(
        { defaultAgentId: resolveDefaultAgentId(snapshot, replaceNow.workspaceId, actor.userId) },
        { agentId: target.agentId },
        snapshot.agentManifests
      );
      if (!('id' in selectedAgent) || !isAgentLaunchable(computeReadiness(selectedAgent))) {
        throw new Error('Target Agent is not ready for replacement.');
      }
      const supply = await gateway.observeSupply(snapshot);
      const resolvedSetup = resolveAgentSetup(selectedAgent, {
        supportedRequiredFeatures: runner.turnExecution.supportedFeatures,
        releaseWorkerImage: services.releaseWorkerImage,
        gatewayConfig: snapshot.gatewayConfig,
        modelPresets: snapshot.modelPresets,
        providerRegistry: snapshot.providerRegistry,
        providerCredentialConfigured: supply.providerCredentialConfigured,
        subscriptionAccounts: supply.subscriptionAccounts,
        selectedProfileId: null,
        requestedLogicalModelId: null,
        workspaceId: replaceNow.workspaceId,
        ...(workspaceConfig ? { workspaceConfig } : {}),
        ...(userConfig ? { userConfig } : {}),
      });
      setup = resolvedSetup.setup;
      if (
        !setup ||
        resolvedSetup.diagnostics.length > 0 ||
        selectedAgent.runtime.image.kind !== 'reference' ||
        selectedAgent.runtime.image.pullPolicy !== 'never' ||
        selectedAgent.runtime.image.ref !== candidate.resolved.image.digest
      ) {
        throw new Error('Target Agent setup is not ready for replacement.');
      }
    } catch {
      return [{ ...expected, disposition: 'fenced' }];
    }

    // 7. Admit successor strictly through ordinary turn.start (enforcing no non-terminal Turn
    //    on replaceNow.threadId atomically) and report truthful post-start storage attachment.
    const workerStorageChoice = {
      kind: 'selected' as const,
      storageRef: before.storageRef,
      expectedRevision: released.revision,
      purpose: 'work' as const,
      goalId: null,
      taskId: null,
    };
    const providerIds = collectResolvedProviderIds(setup.logicalModels.allowed);
    const allowedModelIds = new Set(setup.logicalModels.allowed.map((model) => model.id));
    const usesModelPresets = snapshot.gatewayConfig.logicalModels.some(
      (model) => allowedModelIds.has(model.id) && model.routes === 'preset'
    );
    const catalogProviderKeys = new Set(Object.keys(snapshot.modelCatalog.providers));
    const usesModelCatalog =
      catalogProviderKeys.size > 0 &&
      providerIds.some((providerId) => {
        const profile = snapshot.providerRegistry.get(providerId);
        return (
          catalogProviderKeys.has(providerId) ||
          (profile?.vendor !== undefined && catalogProviderKeys.has(profile.vendor))
        );
      });
    const usesSupplyCatalog =
      (setup.manifest.skills?.length ?? 0) > 0 ||
      (setup.manifest.mcp?.length ?? 0) > 0 ||
      snapshot.workspaceMcpServerCatalogs.some(
        (c) => c.workspaceId === replaceNow.workspaceId && c.catalog.servers.length > 0
      );
    const usesWorkspaceDataSources = snapshot.workspaceDataSourceCatalogs.some(
      (c) => c.workspaceId === replaceNow.workspaceId && c.catalog.sources.length > 0
    );
    const configRefs = selectAdmittedTurnConfigRefs(snapshot, {
      workspaceId: replaceNow.workspaceId,
      userId: actor.userId,
      agentId: selectedAgent.id,
      providerIds,
      usesModelPresets,
      usesModelCatalog,
      usesSupplyCatalog,
      usesWorkspaceDataSources,
    });
    try {
      const { turn } = await admitStartedTurn(history, 'turn.start', {
        requestId,
        threadId: replaceNow.threadId,
        actor: { kind: 'user', id: actor.userId },
        authentication: auditAuthenticationFromActor(actor),
        expectedAgentConfig,
        choices: {
          agentId: target.agentId,
          workerStorageChoice,
        },
        facts: {
          agentId: selectedAgent.id,
          text: replaceNow.prompt,
          agentProfileId: null,
          configVersion: snapshot.version,
          captureCoverage: captureCoverageOf(snapshot, replaceNow.workspaceId),
          configRefs,
          ...(setup.manifest.models.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: setup.manifest.models.reasoningEffort }),
        },
      });
      await runner.turnExecution.begin(
        { workspaceId: replaceNow.workspaceId, threadId: replaceNow.threadId, turnId: turn.id },
        {
          requestId,
          modelId: null,
          storageChoice: workerStorageChoice,
          ...credentialOfActor(actor),
        }
      );
    } catch {
      return [
        {
          ...expected,
          disposition: await observeBindingDisposition(before, candidate.resolved.image.digest),
        },
      ];
    }

    let after = await readWorkerStorageBindingOffMain(dataRoot, expected.storageRef).catch(
      () => null
    );
    let openSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot, shutdown).catch(() => []);
    const findLiveSandbox = (
      binding: typeof after,
      sandboxes: typeof openSandboxes
    ): (typeof openSandboxes)[number] | undefined => {
      const ref = binding?.currentSandboxBindingRef ?? null;
      return ref !== null ? sandboxes.find((row) => row.sandboxBindingRef === ref) : undefined;
    };
    let liveSandbox = findLiveSandbox(after, openSandboxes);
    const attachDeadline = Math.min(deadline, Date.now() + 5_000);
    while (
      after &&
      after.state === 'attached' &&
      after.attachmentGeneration > before.attachmentGeneration &&
      liveSandbox?.lifecycleState === 'allocating' &&
      Date.now() < attachDeadline &&
      !shutdown.aborted
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      after = await readWorkerStorageBindingOffMain(dataRoot, expected.storageRef).catch(
        () => null
      );
      openSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot, shutdown).catch(() => []);
      liveSandbox = findLiveSandbox(after, openSandboxes);
    }
    const disposition = !after
      ? ('unknown' as const)
      : after.state === 'attached' &&
          after.attachmentGeneration > before.attachmentGeneration &&
          liveSandbox &&
          liveSandbox.imageDigest === candidate.resolved.image.digest &&
          liveSandbox.lifecycleState === 'open'
        ? ('reattached' as const)
        : after.state === 'idle' && after.currentSandboxBindingRef === null
          ? ('fenced' as const)
          : after.state === 'attached' &&
              after.currentSandboxBindingRef === before.currentSandboxBindingRef &&
              after.attachmentGeneration === before.attachmentGeneration
            ? ('unchanged' as const)
            : ('unknown' as const);
    return [{ ...expected, disposition }];
  };

  const image = services.releaseWorkerImage;
  const release =
    image.status === 'pinned' && image.releaseTag
      ? { reference: image.reference, releaseTag: image.releaseTag, platforms: image.platforms }
      : null;
  let handleWorkerImageOutcome: WorkerImageOutcomeHandler;
  const imageUpkeep = createWorkerImageUpkeep({
    onJudgment: (judgment) => handleWorkerImageOutcome(judgment),
    dataRoot,
    runtimeConfig,
    shutdown,
    release,
    readSelectedAgentConfig,
    exchange: hosts.objectExchange,
    effects: workerEnvironmentRuntimeEffects,
    notice: reportWorkerImageNotice,
  });
  let selection: Promise<void> | undefined;
  const workerEnvironmentActivation = createWorkerEnvironmentActivation({
    dataRoot,
    release,
    admission,
    runtimeEffects: workerEnvironmentRuntimeEffects,
    readSelectedAgentConfig,
    publishAgentConfig,
    preparation: workerEnvironmentPreparation,
    requireCurrentAdministrator,
    replaceResidentWork,
  });
  const readWorkerAdmission: WorkerToolPorts['readWorkerAdmission'] = (scope) =>
    findWorkerAdmissionForInferenceOffMain(dataRoot, scope, shutdown);
  const readAdmissionOfApprovedCall: WorkerToolPorts['readAdmissionOfApprovedCall'] = async (
    scope
  ) => {
    const record = await findAdmissionOfWorkerRequestOffMain(dataRoot, scope);
    return record && admissionOfApprovedCall(record);
  };
  const stoppedWork = createStoppedWorkOperations(dataRoot, hosts.listReadyTargets);
  const workerHarnessBroker = createWorkerHarnessBroker({
    dataRoot,
    gateway,
    runtimeConfig,
    readWorkerAdmission,
    isLingeringSandboxBinding: async (sandboxBindingRef, integrationBindingRef) => {
      const open = await listOpenExecutionSandboxesOffMain(dataRoot, shutdown);
      return open.some(
        (row) =>
          (sandboxBindingRef === null || row.sandboxBindingRef === sandboxBindingRef) &&
          row.sandboxIntegrationBindingRef === integrationBindingRef
      );
    },
    onRawOutputStop: async (scope) => {
      await turnRunnerRef?.turnExecution.stop(scope);
    },
    onInputConsumed: async (report) => {
      const { workspaceId, turnId, launchId, leaseId, submissionId, inputDigest } = report;
      if (submissionId !== submissionIdOf(leaseId))
        return concludeInstruction(dataRoot, leaseId, {
          kind: 'consumed',
          submissionId,
          inputDigest,
        });
      const history = { ...workspaceHistory(dataRoot, workspaceId, CORE_CALLER), signal: shutdown };
      const turn = await getTurn(history, turnId);
      const effectiveLaunch = await readEffectiveLaunchOffMain(
        dataRoot,
        { workspaceId, threadId: turn.threadId, turnId },
        shutdown
      );
      const packageSnapshotId =
        effectiveLaunch?.launchId === launchId ? effectiveLaunch.inputRef : null;
      const workerAdmission = packageSnapshotId
        ? await readWorkerAdmission({
            workspaceId,
            threadId: turn.threadId,
            turnId,
            launchId,
            packageSnapshotId,
          })
        : null;
      if (!workerAdmission || !packageSnapshotId) {
        throw new OperationError(
          'recovery_required',
          'The active admission for this Worker input report could not be found.',
          409
        );
      }
      const reader = await readerOf(
        { dataRoot, runtimeConfig },
        {
          workspaceId,
          turn,
          agentId: turn.agentId ?? 'agent_codex_host',
          launchId,
          packageSnapshotId,
          requestId: effectiveLaunch?.requestId ?? submissionId,
          authority: {
            workspaceId,
            triggerActor: workerAdmission.triggerActor,
            credentialRef: workerAdmission.credentialRef ?? null,
            serverAdminTokenId: workerAdmission.serverAdminTokenId,
          },
        }
      );
      const readerHistory = {
        ...workspaceHistory(dataRoot, workspaceId, reader.caller),
        signal: shutdown,
      };
      await recordInputConsumed(
        history,
        turn,
        { launchId, leaseId },
        { submissionId, inputDigest },
        readerHistory,
        reader.isOwnOpen ? readerHistory : history
      );
    },
    observationKeeper: ({ workspaceId, turnId }) =>
      createWorkerObservationKeeper(
        { ...workspaceHistory(dataRoot, workspaceId, CORE_CALLER), signal: shutdown },
        turnId,
        turnRunnerRef?.secretsOf(turnId) ?? []
      ),
    checkSharedSandboxParity: (input) =>
      turnRunnerRef
        ? turnRunnerRef.checkSharedSandboxParity(input)
        : Promise.resolve({
            allowed: false as const,
            status: 503 as const,
            code: 'shared_sandbox_parity_unavailable',
            message: SHARED_SANDBOX_PARITY_UNAVAILABLE_MESSAGE,
          }),
  });
  const turnRunner = createWorkerTurnRunner({
    dataRoot,
    hosts,
    gateway,
    runtimeConfig,
    releaseWorkerImage: services.releaseWorkerImage,
    runtimeEffects: workerEnvironmentRuntimeEffects,
    broker: workerHarnessBroker,
    vault: services.vault,
    automationStore,
    shutdown,
  });
  turnRunnerRef = turnRunner;
  const workerTools = createWorkerTools(services, {
    gateway: workerHarnessBroker.gateway,
    readWorkerAdmission,
    readAdmissionOfApprovedCall,
    captureFile: turnRunner.captureFile,
    secretsOf: turnRunner.secretsOf,
    teamServer: createTeamToolServers(services, gateway.workerMcpGateway, turnRunner.toolGrantOf),
  });

  const workerLogin = createWorkerLogin(services, {
    gateway: workerHarnessBroker.gateway,
    readWorkerAdmission,
    isFromSandboxOf: workerHarnessBroker.isFromSandboxOf,
    runOf: turnRunner.loginRunOf,
  });

  const workerCredentialHelper = createWorkerCredentialHelper({
    gateway: workerHarnessBroker.gateway,
    runOf: turnRunner.helperRunOf,
  });

  const resolveAutomationSelection = async (
    occurrence: Parameters<Parameters<typeof runAutomationScanOnce>[0]['resolveSelection']>[0]
  ): Promise<AutomationSelectionOutcome> => {
    const snapshot = runtimeConfig.current();
    if (snapshot.openKitConfig.security?.pauseAgentWork) {
      return { kind: 'refused', reason: 'authority_denied' };
    }
    const responsibleUserId = occurrence.snapshot.actor.responsibleUserId;
    if (!responsibleUserId) {
      return { kind: 'refused', reason: 'authority_denied' };
    }
    try {
      const allowed = await mayPersonRunOccurrence(services.admission, occurrence);
      if (!allowed) {
        return { kind: 'refused', reason: 'authority_denied', policyDenied: true };
      }
    } catch {
      return { kind: 'refused', reason: 'authority_denied' };
    }

    const workspaceConfig = projectedWorkspaceSettings(snapshot, occurrence.workspaceId)?.config;
    const userConfig = snapshot.userConfigs.find(
      ({ userId }) => userId === responsibleUserId
    )?.config;
    const {
      agentId: targetAgentId,
      profileId: targetProfileId,
      modelId: targetModelId,
    } = occurrence.snapshot;
    const requestedAgentId =
      targetAgentId ?? resolveDefaultAgentId(snapshot, occurrence.workspaceId, responsibleUserId);
    const agent = selectAgent(
      { defaultAgentId: requestedAgentId ?? null },
      targetAgentId ? { agentId: targetAgentId } : {},
      snapshot.agentManifests
    );
    if (!('id' in agent) || !isAgentLaunchable(computeReadiness(agent))) {
      return { kind: 'refused', reason: 'selection_unavailable' };
    }
    const supply = await gateway.observeSupply(snapshot);
    const { setup, diagnostics } = resolveAgentSetup(agent, {
      supportedRequiredFeatures: turnRunner.turnExecution.supportedFeatures,
      releaseWorkerImage: services.releaseWorkerImage,
      gatewayConfig: snapshot.gatewayConfig,
      modelPresets: snapshot.modelPresets,
      providerRegistry: snapshot.providerRegistry,
      providerCredentialConfigured: supply.providerCredentialConfigured,
      subscriptionAccounts: supply.subscriptionAccounts,
      selectedProfileId: targetProfileId ?? null,
      requestedLogicalModelId: targetModelId ?? null,
      workspaceId: occurrence.workspaceId,
      ...(workspaceConfig ? { workspaceConfig } : {}),
      ...(userConfig ? { userConfig } : {}),
    });
    if (!setup || diagnostics.length > 0) {
      return { kind: 'refused', reason: 'selection_unavailable' };
    }
    const usesModelPresets = Boolean(
      snapshot.gatewayConfig?.logicalModels.some(
        (m) => m.routes === 'preset' && setup.logicalModels.allowed.some((a) => a.id === m.id)
      )
    );
    const usesModelCatalog =
      snapshot.modelCatalog !== null &&
      snapshot.modelCatalog !== undefined &&
      Object.keys(snapshot.modelCatalog.providers).length > 0;
    const usesSupplyCatalog =
      snapshot.workspaceMcpServerCatalogs.some(
        (c) => c.workspaceId === occurrence.workspaceId && c.catalog.servers.length > 0
      ) || Boolean(agent.mcp && agent.mcp.length > 0);
    const usesWorkspaceDataSources = snapshot.workspaceDataSourceCatalogs.some(
      (c) => c.workspaceId === occurrence.workspaceId && c.catalog.sources.length > 0
    );
    const configRefs = selectAdmittedTurnConfigRefs(snapshot, {
      workspaceId: occurrence.workspaceId,
      agentId: agent.id,
      userId: responsibleUserId,
      providerIds: collectResolvedProviderIds(setup.logicalModels.allowed),
      usesModelPresets,
      usesModelCatalog,
      usesSupplyCatalog,
      usesWorkspaceDataSources,
    });
    return {
      kind: 'ready',
      agentId: agent.id,
      profileRef: targetProfileId ?? null,
      modelId: targetModelId ?? null,
      captureCoverage: captureCoverageOf(snapshot, occurrence.workspaceId),
      configRefs,
      backendId: 'openshell',
      readSource: () =>
        admitWorkerSource(
          snapshot,
          agent.id,
          workspaceHistory(dataRoot, occurrence.workspaceId, CORE_CALLER),
          { workspaceId: occurrence.workspaceId, threadId: occurrence.snapshot.threadId }
        ),
    };
  };

  let automationScanTimer: ReturnType<typeof setInterval> | null = null;
  let automationScanInFlight: Promise<void> | null = null;
  let knowledgeScan: (() => void) | null = null;
  let goalScan: (() => void) | null = null;
  const runScheduledScanTick = (): void => {
    if (!shutdown.aborted) {
      try {
        knowledgeScan?.();
      } catch (error) {
        logRedactedErrorCause('knowledge_daily_maintenance_failed', error, {});
      }
      try {
        goalScan?.();
      } catch (error) {
        logRedactedErrorCause('goal_timed_scan_failed', error, {});
      }
    }
    if (shutdown.aborted || automationScanInFlight) return;
    automationScanInFlight = (async () => {
      try {
        const results = await runAutomationScanOnce({
          schedules: automationStore,
          resolveSelection: resolveAutomationSelection,
          whileAdmitting: turnRunner.turnExecution.whileAdmitting,
          onError: (error) => {
            if (!shutdown.aborted) {
              logRedactedErrorCause('automation_scan_error', error, {});
            }
          },
        });
        // One of them can wait until its Thread is free. The others of this scan do not wait for that.
        // The next scan starts when all of them began or gave up, 20 seconds later at most.
        await Promise.all(
          results.map(async (result) => {
            if (result.status !== 'accepted') return;
            const { occurrence, turn } = result;
            const { workspaceId, queueEntryId } = occurrence;
            const { threadId } = occurrence.snapshot;
            await turnRunner
              .beginAutomationTurn({ workspaceId, threadId, turnId: turn.id, queueEntryId })
              .catch((error) => {
                if (!shutdown.aborted)
                  logRedactedErrorCause('automation_dispatch_error', error, {
                    ...{ workspaceId, turnId: turn.id },
                  });
              });
          })
        );
      } catch (error) {
        if (!shutdown.aborted) {
          logRedactedErrorCause('automation_scan_tick_error', error, {});
        }
      }
    })().finally(() => {
      automationScanInFlight = null;
    });
  };

  const readTurnSandboxDrain = (input: LiveTurnSandboxDrainInput, signal?: AbortSignal) =>
    readLiveTurnSandboxDrainOffMain(
      dataRoot,
      {
        ...input,
        preparingBeforePlacement:
          input.preparingBeforePlacement ??
          Boolean(
            input.turn && turnRunner.turnExecution.isPreparingBeforePlacement?.(input.turn.id)
          ),
      },
      signal
    );

  const readTurnDeliveries = async (
    { workspaceId, threadId, turnId }: { workspaceId: string; threadId: string; turnId: string },
    context: AdmittedOperationContext
  ) => {
    const mayReadArtifacts =
      authorizeWorkspace(admission, publicOperationActor(context), workspaceId, {
        mutating: false,
        policyOperation: 'artifact.read',
      }) !== null;
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
    const delivered = await getCoreStorageClient(dataRoot).read(
      target,
      filesSyncStorageOperations.ops.syncList,
      {
        workspaceId,
        caller: context.caller,
        query: { kind: 'turn-deliveries', threadId, turnId, mayReadArtifacts },
      },
      { signal: context.signal }
    );
    return delivered as TurnDeliveredFiles;
  };

  const readTurnFacts: ReadTurnExecutionFacts = async (input, context, found) => {
    // Membership is enough to read the Turn. What the Workspace has needs its own right at this moment.
    const mayReadWorkspace =
      found?.agentId &&
      !found.internalExecution &&
      authorizeWorkspace(admission, publicOperationActor(context), input.workspaceId, {
        mutating: false,
        policyOperation: 'workspace.read',
      }) !== null;
    const [contextPackageDigest, toolServersNotSupplied, deliveredFiles, prepared] =
      await Promise.all([
        readTakenContext(
          {
            ...workspaceHistory(dataRoot, input.workspaceId, context.caller),
            signal: context.signal,
          },
          input
        ),
        mayReadWorkspace ? readToolServersNotSupplied(dataRoot, input, context.signal) : null,
        found?.agentId && !found.internalExecution
          ? readTurnDeliveries(input, context).catch((error: unknown) => {
              // A damaged collection must not take the Turn itself away from its reader.
              if (storageGaveNoAnswer(error)) throw error;
              const { workspaceId, turnId } = input;
              logRedactedErrorCause('turn_deliveries_read_failed', error, { workspaceId, turnId });
              return null;
            })
          : null,
        workerEnvironmentPreparation
          .observe(
            {
              actor: publicOperationActor(context),
              caller: context.caller,
              signal: context.signal,
            },
            input
          )
          .catch((error: unknown) => {
            // Without an answer of storage nobody can tell whether this Turn is a preparation.
            if (storageGaveNoAnswer(error)) throw error;
            return undefined;
          }),
      ]);
    const startWait = turnRunner.turnExecution.startWait(input.turnId);
    const endedAt = turnRunner.turnExecution.endedAt(input.turnId);
    const liveTurn = prepared?.turn ?? found ?? null;
    const sandboxDrain = await readTurnSandboxDrain(
      {
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        turn: liveTurn,
        isWorkerTurn: Boolean(liveTurn?.agentId) && liveTurn?.internalExecution === undefined,
        startWait:
          startWait && liveTurn && !liveTurn.completedAt && liveTurn.status === 'pending'
            ? startWait
            : null,
      },
      context.signal
    );
    return {
      contextPackageDigest,
      ...(toolServersNotSupplied ? { toolServersNotSupplied } : {}),
      ...(deliveredFiles ? { deliveredFiles } : {}),
      ...(prepared ? { prepared } : {}),
      ...(startWait ? { startWait } : {}),
      ...(sandboxDrain ? { sandboxDrain } : {}),
      ...(endedAt ? { resultStorage: { state: 'waiting' as const, endedAt } } : {}),
    };
  };

  return {
    inspectWorkerImage: workerEnvironmentRuntimeEffects.inspectImage,
    bindWorkerImageOutcome(handler) {
      handleWorkerImageOutcome = handler;
    },
    bindKnowledgeScan: (scan) => {
      knowledgeScan = scan;
    },
    bindGoalScan: (scan) => {
      goalScan = scan;
    },
    bindTurnInterruptAdmission: (admitInterrupt) => {
      turnInterruptAdmissionRef = admitInterrupt;
    },
    stopWorkersOf: turnRunner.stopWorkersOf,
    workspaceArchive: turnRunner.workspaceArchive,
    replaceSecretFile: turnRunner.replaceSecretFile,
    owner: 'Execution',
    facts: { waitingTurnResults: turnRunner.waitingResults },
    commandIntentChecks: {
      [DEFINITION_REVIEW]: async ({ workspaceId, governedIntent }, actor) => {
        if (!isCurrentDeploymentAdministrator(admission, actor))
          throw new OperationError(
            'forbidden',
            'Only an administrator can accept the Tools of a server.',
            403
          );
        await requireCurrentDefinitionReview(dataRoot, workspaceId, governedIntent);
      },
    },
    automationStore,
    readTurnFacts,
    readTurnSandboxDrain,
    capturedCall: workerTools.capturedCall,
    turnExecution: turnRunner.turnExecution,
    workerControlGateway: workerHarnessBroker.gateway,
    selfAuthenticatedRoutes: (app) => {
      workerHarnessBroker.mountRoutes(app);
      workerTools.mountRoutes(app);
      workerLogin.mountRoutes(app);
      workerCredentialHelper.mountRoutes(app);
    },
    operations: {
      ...createAutomationOperationImplementations({
        automationStore,
        dataRoot,
        access: admission,
      }),
      ...createExternalTriggerOperationImplementations({
        dataRoot,
        automationStore,
        resolveSelection: resolveAutomationSelection,
        whileAdmitting: turnRunner.turnExecution.whileAdmitting,
        beginAutomationTurn: (input) => turnRunner.beginAutomationTurn(input),
        shutdown,
      }),
      ...createSchedulerAdmissionOperationImplementations({
        dataRoot,
        runtimeConfig,
      }),
      ...createRecoveryOperationImplementations({
        dataRoot,
      }),
      ...stoppedWork.operations,
      ...createHostFenceOperations({
        dataRoot,
        mode: services.mode,
        hosts,
        releaseSandboxes: turnRunner.releaseSandboxes,
      }),
      ...createEnvironmentOperationImplementations({
        dataRoot,
      }),
      ...createWorkerEnvironmentOperationImplementations({
        operations: workerEnvironmentOperations,
        preparation: workerEnvironmentPreparation,
        activation: workerEnvironmentActivation,
      }),
    },
    readers: {
      worker: async (entry, operation) => {
        const { actor, lineage, turnMayBeOver } = entry;
        const record = turnMayBeOver
          ? await readAdmissionOfApprovedCall(lineage)
          : await readWorkerAdmission(lineage);
        if (!record) return null;
        const { workspaceId, turnId } = lineage;
        const turn = await getTurnMetadata(
          workspaceHistory(dataRoot, workspaceId, CORE_CALLER),
          turnId
        );
        const { agentId } = turn;
        // The authority of a Worker ends with the credential that started its Turn.
        const evaluated = await withWorkerWorkspaceMembership(
          admission,
          selectorForSchedulerAdmission(record),
          () => {
            const authority = currentWorkerLineageWorkspaceAuthority(
              admission,
              record,
              actor,
              operation,
              true
            );
            return authority
              ? { authority, people: peopleBehindSchedulerAdmission(admission, record) }
              : null;
          }
        );
        if (!agentId || !evaluated) return null;
        const workerActor = {
          kind: 'agent' as const,
          id: agentId,
          responsibleUserId: responsibleUserIdForActor(turn.triggerActor),
        };
        const expectedDelegatedBy = resolveDelegatedBy({
          kind: 'handover',
          actor: workerActor,
          previousActor: turn.triggerActor,
          previousDelegatedBy: turn.delegatedBy,
        });
        if (
          entry.delegatedBy !== undefined &&
          !isDeepStrictEqual(entry.delegatedBy, expectedDelegatedBy)
        ) {
          throw new OperationError(
            'delegation_attribution_conflict',
            'Worker delegation chain contradicts its admitted Turn.',
            409
          );
        }
        // A pre-update AEP passes delegatedBy: undefined explicitly; leave it absent without guessing.
        const delegatedBy = Object.hasOwn(entry, 'delegatedBy')
          ? entry.delegatedBy
          : expectedDelegatedBy;
        return { agentId, ...evaluated, ...(delegatedBy ? { delegatedBy } : {}) };
      },
      automation: (automationId) => automationStore.getAutomationLineage(automationId),
      attempt: stoppedWork.attempt,
      recoveryCheckpoint: async (workspaceId, turnId) => {
        const checkpoint = await findWorkerCheckpointByTurnOffMain(dataRoot, workspaceId, turnId);
        if (!checkpoint) {
          throw new OperationError('not_found', 'Worker checkpoint not found.', 404);
        }
        return {
          workspaceId: checkpoint.workspaceId,
          threadId: checkpoint.threadId,
        };
      },
    },
    attention: createExecutionAttentionSource(dataRoot, turnRunner.attemptDeadlines),
    recover: async () => {
      const nanoHostHeld =
        scopeAuthorityFailure(dataRoot, 'extension', 'nanohost')?.check === 'database';
      if (!nanoHostHeld) {
        // No decision about a Host can run now, so the state of each Host tells what came of its request.
        await settleHostFencesOffMain(dataRoot, {
          hostId: null,
          notDoneBecause: 'nanohost_fence_interrupted',
        }).catch((error: unknown) => {
          logRedactedErrorCause('nanohost_fence_outcome_not_recorded', error, {});
        });
        await runVolumePurgeSettlementSweep();
      }
      await imageUpkeep.recordActive();
      await turnRunner.recover();
      const targets = await activeWorkspaceTargets(dataRoot).catch(() => []);
      for (const target of targets) {
        if (shutdown.aborted) break;
        const workspaceId = target.dbKey.slice('workspace:'.length);
        await closeInterruptedWorkerEnvironmentActivationsOffMain(
          dataRoot,
          workspaceId,
          shutdown
        ).catch((error) => {
          if (!shutdown.aborted) {
            logRedactedErrorCause('worker_env_activation_recovery_error', error, { workspaceId });
          }
        });
      }
    },
    start: () => {
      unsubscribeStoragePurgeObserved?.();
      unsubscribeStoragePurgeObserved =
        hosts.onStoragePurgeObserved?.(({ storageRef }) => {
          void runVolumePurgeSettlementSweep({
            storageRef,
            settleTimelyBeforeDeadline: true,
          });
        }) ?? null;
      void runVolumePurgeSettlementSweep();
      deletedWorkspaceStorages.start();
      turnRunner.start();
      selection = imageUpkeep.select().catch((error) => {
        if (!shutdown.aborted) logRedactedErrorCause('worker_image_selection_failed', error, {});
      });
      runScheduledScanTick();
      automationScanTimer = setInterval(runScheduledScanTick, 500);
      automationScanTimer.unref?.();
      void activeWorkspaceTargets(dataRoot)
        .then((targets) =>
          workerEnvironmentPreparation.resumePendingInWorkspaces(
            targets.map((target) => target.dbKey.slice('workspace:'.length))
          )
        )
        .catch((error) => {
          if (!shutdown.aborted)
            logRedactedErrorCause('worker_environment_preparations_not_resumed', error, {});
        });
    },
    stop: async () => {
      unsubscribeStoragePurgeObserved?.();
      unsubscribeStoragePurgeObserved = null;
      cancelMonotonicTimer(volumePurgeExpiryTimer);
      volumePurgeExpiryTimer = undefined;
      volumePurgeScheduledAtMs = null;
      await deletedWorkspaceStorages.stop();
      await volumePurgeSweepInFlight?.catch(() => {});
      if (automationScanTimer) {
        clearInterval(automationScanTimer);
        automationScanTimer = null;
      }
      await automationScanInFlight?.catch(() => {});
      await selection;
      await turnRunner.stop();
    },
  };
}

function credentialOfActor(actor: Actor): Pick<TurnStart, 'credential' | 'serverAdminTokenId'> {
  const { kind, tokenId, tokenScope, sessionId, adminTokenId } = actor;
  if (kind === 'token') {
    return {
      credential: tokenId ? { kind, id: tokenId } : null,
      serverAdminTokenId: tokenScope === 'server-admin' ? (tokenId ?? null) : null,
    };
  }
  return {
    credential: kind === 'session' && sessionId ? { kind, id: sessionId } : null,
    serverAdminTokenId: kind === 'session' ? (adminTokenId ?? null) : null,
  };
}

function deterministicUuid(parts: readonly string[]): string {
  const hex = sha256CanonicalJson(parts);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}
