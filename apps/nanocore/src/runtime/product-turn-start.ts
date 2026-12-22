import { isDeepStrictEqual } from 'node:util';
import type { ActorRef, SubmitTurnInputRequestSchema, TurnSchema } from '@openkit/protocol';
import { deriveEntityId, workspaceIdForOwner } from '@openkit/protocol';
import type { z } from 'zod';
import type { AgentManifest } from '../agents/manifest.js';
import {
  type AgentReadiness,
  agentNotReadyMessage,
  computeReadiness,
} from '../agents/readiness.js';
import { selectAgent } from '../agents/selector.js';
import {
  type AgentSetupResolverDependencies,
  readSupportedAgentSetupFeatures,
  resolveAgentSetup,
} from '../agents/setup-resolver.js';
import type { Actor } from '../auth/identity.js';
import { currentWorkspaceAuthority } from '../auth/operation-authorizer.js';
import {
  captureCoverageOf,
  type RuntimeConfigSnapshot,
  resolveDefaultAgentId,
} from '../config/runtime-config.js';
import { StructuredWorkerDelegationRequestSchema } from '../internal-agents/delegation.js';
import { type CommandRequestRecord, type FsStore, StoreRecordNotFoundError } from '../lib/store.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import type { ProviderCredentialResolver } from '../providers/registry.js';
import {
  type CoreSchedulerQueueEntry,
  findSchedulerAdmissionForStart,
  requireSchedulerAdmissionEntry,
  SchedulerAdmissionTransitionError,
  type SchedulerWorkerStorageChoice,
  schedulerQueueKey,
} from '../scheduler-records.js';
import { assertAgentWorkNotPaused } from '../security/agent-work-pause.js';
import type { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import type { WorkInputRef } from '../storage/control-kernel-port.js';
import {
  type ExternalSourceSchema,
  WorkspaceQueueInputRefSchema,
} from '../storage/control-store-admission-codecs.js';
import { frameControlScalarText } from '../storage/control-store-input.js';
import type { ControlStorePublicationGuard } from '../storage/control-store-worker-client.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import {
  findWorkspaceQueueInputRef,
  readWorkspaceQueueInput,
} from '../storage/workspace-queue-inputs.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { assertRunSkillSelectionsIncluded } from './agent-environment.js';
import { listSchedulerExecutionAttemptsForTurn } from './execution-attempt-records.js';
import { commandInputHash, type IdempotentCommandReceipt } from './idempotent-command.js';
import { assertAgentManifestSupportsModel, TurnStartValidationError } from './orchestrator.js';
import { admitCoreScheduler } from './scheduler-admission-operations.js';
import { readFrozenSchedulerInput } from './scheduler-dispatch-frozen-input.js';
import {
  getSchedulerPreparationClaims,
  runSchedulerDispatchLoop,
} from './scheduler-dispatch-loop.js';
import { stageSchedulerStartInput } from './scheduler-input-staging.js';
import { materializeWorkspaceRootsForTurn } from './turn-workspace-context.js';
import type { TurnExecutor } from './types.js';
import { workspaceHistory } from './work-history.js';
import { createAutomationTurn } from './work-history-writes.js';
import { getWorkerCheckpoint, parseWorkerCheckpointContextAssembly } from './worker-checkpoints.js';

/** Product turn inputs needed for scheduler admission and worker startup. */
interface StartProductTurnInput
  extends Pick<
    AgentSetupResolverDependencies,
    'providerCredentialConfigured' | 'subscriptionAccounts'
  > {
  /** Original initiating command facts committed with the first native Turn publication. */
  readonly commandReceipt?: IdempotentCommandReceipt;
  readonly goalTaskScope?: true;
  /** Exact selected Worker conversation response, including its original routing metadata. */
  readonly commandReceiptResponse?: CommandRequestRecord['response'];
  /** Required Core database for durable scheduler admission. */
  readonly coreDb?: CoreDb;
  /** Parsed protocol turn-start request. */
  readonly input: Extract<z.infer<typeof SubmitTurnInputRequestSchema>, { input: string }>;
  /** The Pending owner already froze the exact Worker outcome manifest for this Turn. */
  readonly frozenOutcomeBatch?: true;
  /** Exact actor that triggered this scheduler admission. */
  readonly triggerActor: ActorRef;
  /** Known native entry cause, separate from actor identity and unavailable to model input. */
  readonly triggerSource?: z.infer<typeof TurnSchema>['triggerSource'];
  /** Authenticating request actor when the caller still holds the HTTP credential context. */
  readonly requestActor?: Actor;
  /** Resolver used to prove provider profile credentials before worker admission. */
  readonly providerCredentialResolver: ProviderCredentialResolver;
  /** Runtime config snapshot captured for this turn. */
  readonly snapshot: RuntimeConfigSnapshot;
  /** Live containment read; queued execution must not inherit an earlier admission snapshot. */
  readonly agentWorkPaused?: () => boolean;
  /** Actor-scoped store. */
  readonly store: FsStore;
  /** Runtime executor used to start worker turns. */
  readonly turnExecutor: TurnExecutor;
  /** Deployment placement is descriptive and never selects a backend identity. */
  readonly workerPlacement: 'local' | 'remote';
  /** Optional worker id selected by an upper-level coordinator. */
  readonly requestedAgentId?: string | null;
  /** Conversation checked the Agent before publishing the origin or pending Worker Turn. */
  readonly agentReadinessCheckedBeforePublication?: true | undefined;
  /** Optional turn id reserved by an upper-level worker loop. */
  readonly reservedTurnId?: string;
  /** Explicit retained-storage choice captured with scheduler admission. */
  readonly workerStorageChoice?: SchedulerWorkerStorageChoice;
  /** Verified originals accepted by conversation submission and published before dispatch eligibility. */
  readonly fileInputs?: z.infer<typeof TurnSchema>['fileInputs'];
  /** Private sources consumed by the first canonical Turn publication. */
  readonly filePayloadPaths?: readonly string[];
  /** Shared runtime disk owner; never persisted or projected. */
  readonly fileWriteAdmission?: FileStorageAdmission;
  /** Prepared asynchronous reservation for zero-probe synchronous file publication. */
  readonly fileWriteReservation?: ReturnType<FileStorageAdmission['reserve']>;
  /** Synchronous live file-input admission immediately before publication. */
  readonly assertFileInputAdmission?: () => void;
  /** Awaitable off-loop capacity recheck before publication. */
  readonly assertFileInputCapacity?: () => Promise<void>;
  /** Exact external source consumed in the same native queue savepoint. */
  readonly stagedInput?: WorkInputRef;
  readonly externalAdmission?: z.infer<typeof ExternalSourceSchema>;
  /** Rechecks current readonly source facts after native open while the source admission remains held. */
  readonly validateAdmissionSource?: () => void | Promise<void>;
  /** Materialize the isolated event Thread after checking the live poll. */
  readonly prepareEventThread?: () => Promise<void>;
  /**
   * The Core scheduler writer's own posting record for this admission. It is set only once the
   * post began, so a refusal while it is unset proves that nothing was submitted.
   */
  readonly schedulerPublicationGuard?: ControlStorePublicationGuard;
  /** Observes only the already FULL-acknowledged original admission; never writes Core. */
  readonly onAdmissionCommitted?: (entry: CoreSchedulerQueueEntry) => void;
  /**
   * Optional callback once this admission's Turn and resolved setup are durable, carrying its nullable AgentSession while queued acceptance remains independent of execution.
   *
   * The initiating entry invokes this once after its pending Turn and exact admission are durable, before dispatch eligibility.
   */
  readonly onTurnCreated?: (
    turn: z.infer<typeof TurnSchema>,
    launchId: string | null
  ) => void | Promise<void>;
}

/** Resolves the exact explicit or inherited Agent selection used by product Turn admission. */
export function resolveAgentForProductTurn(input: {
  readonly snapshot: RuntimeConfigSnapshot;
  readonly workspaceId: string;
  readonly responsibleUserId?: string | undefined;
  readonly requestedAgentId?: string | null;
}): AgentManifest {
  const defaultAgentId = resolveDefaultAgentId(
    input.snapshot,
    input.workspaceId,
    input.responsibleUserId
  );
  const selectedAgent = selectAgent(
    { defaultAgentId },
    input.requestedAgentId ? { agentId: input.requestedAgentId } : {},
    input.snapshot.agentManifests
  );
  if (!('id' in selectedAgent)) {
    throw new TurnStartValidationError(selectedAgent.error.code, selectedAgent.error.message, 409);
  }
  return selectedAgent;
}

/** Checks the selected Agent before a caller publishes a fresh Worker Turn or its origin. */
export function checkAgentReadinessForAdmission(manifest: AgentManifest): AgentReadiness {
  const readiness = computeReadiness(manifest);
  if (readiness.status === 'disabled') {
    throw new TurnStartValidationError(
      'agent_not_ready',
      agentNotReadyMessage(manifest.id, readiness.status),
      409
    );
  }
  return readiness;
}

function refuseWorkspaceInputStaging(error: unknown): never {
  if (error instanceof OperationError) throw error;
  throw new TurnStartValidationError(
    'recovery_required',
    'Original Workspace input could not be staged.',
    409
  );
}

/**
 * Accepts the exact pending product Turn and supplied initiating receipt before independent preparation and execution.
 *
 * @param input Product turn startup input.
 * @returns Accepted turn handle.
 * @throws TurnStartValidationError when repository, model, scheduler, or dispatch validation fails.
 */
export async function startProductTurn(input: StartProductTurnInput) {
  const paused =
    input.agentWorkPaused ?? (() => input.snapshot.openKitConfig.security?.pauseAgentWork === true);
  assertAgentWorkNotPaused(paused());
  if (!input.coreDb) {
    throw new TurnStartValidationError(
      'scheduler_unavailable',
      'Durable scheduler storage is required to start product turns.',
      503
    );
  }

  const canonicalTriggerActor: ActorRef =
    input.triggerActor.kind === 'user'
      ? { kind: 'user', id: input.triggerActor.id }
      : {
          kind: input.triggerActor.kind,
          id: input.triggerActor.id,
          responsibleUserId: input.triggerActor.responsibleUserId,
        };
  const presentedServerAdminTokenId =
    input.requestActor?.kind === 'session'
      ? (input.requestActor.adminTokenId ?? null)
      : input.requestActor?.kind === 'token' && input.requestActor.tokenScope === 'server-admin'
        ? (input.requestActor.tokenId ?? null)
        : null;
  const requireLaunchAuthority = () => {
    if (
      !currentWorkspaceAuthority(
        input.coreDb!,
        input.input.workspaceId,
        canonicalTriggerActor,
        'runtime.launch',
        true,
        input.requestActor
      )
    ) {
      throw new TurnStartValidationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
    }
  };
  if (!input.stagedInput) requireLaunchAuthority();
  input.store.getWorkspace(input.input.workspaceId);
  const responsibleUserId =
    canonicalTriggerActor.kind === 'user'
      ? canonicalTriggerActor.id
      : canonicalTriggerActor.responsibleUserId;
  const selectedAgent = resolveAgentForProductTurn({
    snapshot: input.snapshot,
    workspaceId: input.input.workspaceId,
    responsibleUserId: responsibleUserId ?? undefined,
    requestedAgentId: input.requestedAgentId ?? input.input.agentId ?? null,
  });
  const readiness = input.agentReadinessCheckedBeforePublication
    ? computeReadiness(selectedAgent)
    : checkAgentReadinessForAdmission(selectedAgent);
  assertAgentManifestSupportsModel(selectedAgent, input.input.modelId);

  const workspaceRoots = materializeWorkspaceRootsForTurn(
    input.snapshot,
    input.store,
    input.input.workspaceId,
    selectedAgent
  );
  const workspaceCwd =
    workspaceRoots.find((root) => root.sourceKind === 'remote-git')?.workerPath ?? null;

  const requestedAgentId = selectedAgent.id;

  const queueEntryId = schedulerQueueKey(
    canonicalTriggerActor,
    input.input.workspaceId,
    input.input.threadId,
    input.input.requestId,
    input.reservedTurnId
  );
  const turnId =
    input.reservedTurnId ??
    deriveEntityId('tu', [
      JSON.stringify(canonicalTriggerActor),
      input.input.workspaceId,
      input.input.threadId,
      input.input.requestId,
      null,
    ]);
  // Repeat the existing pending predicate after opening, immediately before FIFO submission.
  function requireAvailableThread(): void {
    const activeTurn =
      'readThreadNavigationFacts' in input.store
        ? input.store.readThreadNavigationFacts(input.input.workspaceId, input.input.threadId)
            .activeTurn
        : undefined;
    const hasOtherActiveTurn =
      activeTurn !== undefined
        ? activeTurn !== null && activeTurn.id !== turnId
        : input.store
            .listThreadTurns(input.input.workspaceId, input.input.threadId)
            .some(
              (turn) =>
                turn.id !== turnId && (turn.status === 'pending' || turn.status === 'running')
            );
    if (
      hasOtherActiveTurn ||
      input
        .coreDb!.sqlite.prepare(
          "SELECT 1 FROM scheduler_admission_entries WHERE workspace_id = ? AND thread_id = ? AND turn_id <> ? AND status = 'queued' LIMIT 1"
        )
        .get(input.input.workspaceId, input.input.threadId, turnId)
    )
      throw new TurnStartValidationError(
        'thread_busy',
        'Thread already has a nonterminal Turn.',
        409
      );
  }
  if (!input.stagedInput) requireAvailableThread();

  const backend = input.turnExecutor.executionBackend;
  if (!backend)
    throw new TurnStartValidationError(
      'scheduler_unavailable',
      'Configured execution backend is required.',
      503
    );
  const setup = resolveAgentSetup(selectedAgent, {
    supportedRequiredFeatures: readSupportedAgentSetupFeatures(backend),
    gatewayConfig: input.snapshot.gatewayConfig,
    providerRegistry: input.snapshot.providerRegistry,
    providerCredentialConfigured: input.providerCredentialConfigured,
    subscriptionAccounts: input.subscriptionAccounts,
    selectedProfileId: input.input.profileId ?? null,
    requestedLogicalModelId: input.input.modelId ?? null,
    workspaceId: input.input.workspaceId,
    ...(input.snapshot.workspaceConfigs.find(
      (record) => record.workspaceId === input.input.workspaceId
    )?.config
      ? {
          workspaceConfig: input.snapshot.workspaceConfigs.find(
            (record) => record.workspaceId === input.input.workspaceId
          )!.config,
        }
      : {}),
    ...(input.snapshot.userConfigs.find((record) => record.userId === responsibleUserId)?.config
      ? {
          userConfig: input.snapshot.userConfigs.find(
            (record) => record.userId === responsibleUserId
          )!.config,
        }
      : {}),
  });
  if (!setup.setup || setup.diagnostics.length)
    throw new TurnStartValidationError(
      'agent_not_ready',
      setup.diagnostics.map((diagnostic) => diagnostic.message).join(' '),
      409
    );
  assertRunSkillSelectionsIncluded(setup.setup.manifest.skills ?? [], input.input.skillSelections);
  const reasoningEffort =
    input.input.reasoningEffort ?? setup.setup.manifest.models.reasoningEffort;
  if (input.fileInputs?.length) {
    input.assertFileInputAdmission?.();
    await input.assertFileInputCapacity?.();
    input.assertFileInputAdmission?.();
  }
  try {
    const inputScope = {
      workspaceId: input.input.workspaceId,
      threadId: input.input.threadId,
      turnId,
    };
    let frozenInputRef: WorkInputRef | null = null;
    if (input.frozenOutcomeBatch) {
      try {
        const root = input.store.getDataRoot();
        if (root && root === input.coreDb.dataRoot) {
          frozenInputRef = findWorkspaceQueueInputRef(root, inputScope, {
            inputId: turnId,
            originalInvocationId: turnId,
          });
        }
      } catch {
        // The admitted Workspace could not prove the original delivery input.
      }
      if (!frozenInputRef)
        throw new TurnStartValidationError(
          'recovery_required',
          'The original outcome batch is unavailable.',
          409
        );
    }
    const selected = findSchedulerAdmissionForStart(input.coreDb, { queueEntryId, turnId });
    let replayDigest: string | undefined;
    if (selected && !frozenInputRef) {
      try {
        replayDigest = frameControlScalarText(input.input.input).digest;
      } catch (error) {
        refuseWorkspaceInputStaging(error);
      }
    }
    if (
      selected &&
      (selected.queueEntryId !== queueEntryId ||
        (frozenInputRef
          ? !isDeepStrictEqual(frozenInputRef, selected.inputRef)
          : replayDigest !== `sha256:${selected.inputRef.digest}`))
    )
      throw new TurnStartValidationError(
        'scheduler_admission_denied',
        'Scheduler admission request conflicts with its retained input.',
        409
      );
    const inputRef =
      selected?.inputRef ??
      frozenInputRef ??
      input.stagedInput ??
      (await stageSchedulerStartInput(
        input.coreDb.dataRoot,
        inputScope,
        input.input.requestId,
        input.input.input
      ).catch(refuseWorkspaceInputStaging));
    const originalAvailable = frozenInputRef
      ? readFrozenSchedulerInput(input.coreDb.dataRoot, inputScope, inputRef) !== null
      : !selected ||
        readWorkspaceQueueInput(input.coreDb.dataRoot, inputScope, inputRef)
          ?.originalInvocationId === input.input.requestId;
    if (!originalAvailable)
      throw new TurnStartValidationError(
        'recovery_required',
        'The original scheduled input is unavailable.',
        409
      );
    const admissionCaller: StorageCaller =
      canonicalTriggerActor.kind === 'user'
        ? {
            kind: 'user',
            userId: canonicalTriggerActor.id,
            isDeploymentAdministrator: presentedServerAdminTokenId !== null,
          }
        : CORE_CALLER;
    const result = await admitCoreScheduler(
      input.coreDb,
      {
        mode: 'create',
        caller: admissionCaller,
        entry: {
          backendId: backend.id,
          modelId: input.input.modelId ?? null,
          ...(input.input.reasoningEffort !== undefined
            ? { reasoningEffort: input.input.reasoningEffort }
            : {}),
          profileRef: input.input.profileId ?? null,
          queueEntryId,
          requestId: input.input.requestId,
          requestedAgentId,
          threadId: input.input.threadId,
          turnId,
          inputRef: WorkspaceQueueInputRefSchema.parse(inputRef),
          ...(input.workerStorageChoice ? { workerStorageChoice: input.workerStorageChoice } : {}),
          triggerActor: canonicalTriggerActor,
          serverAdminTokenId: presentedServerAdminTokenId,
          credentialRef:
            input.requestActor?.kind === 'token' && input.requestActor.tokenId
              ? { kind: 'token', id: input.requestActor.tokenId }
              : input.requestActor?.kind === 'session' && input.requestActor.sessionId
                ? { kind: 'session', id: input.requestActor.sessionId }
                : null,
          workspaceCwd,
          workspaceId: input.input.workspaceId,
          workspaceRoots,
        },
        ...(input.externalAdmission ? { external: input.externalAdmission } : {}),
      },
      async (request) => {
        if (input.validateAdmissionSource) await input.validateAdmissionSource();
        if (input.stagedInput) requireLaunchAuthority();
        if (input.prepareEventThread) {
          await input.prepareEventThread();
          if (input.validateAdmissionSource) await input.validateAdmissionSource();
          requireLaunchAuthority();
        }
        input.store.getWorkspace(input.input.workspaceId);
        assertAgentWorkNotPaused(paused());
        requireAvailableThread();
        if (input.fileInputs?.length) {
          input.assertFileInputAdmission?.();
          await input.assertFileInputCapacity?.();
          input.assertFileInputAdmission?.();
        }
        return request;
      },
      input.schedulerPublicationGuard
    );
    if (result.kind !== 'queue') throw new Error('Scheduler publication returned another family.');
    input.onAdmissionCommitted?.(result.entry);
  } catch (error) {
    if (error instanceof SchedulerAdmissionTransitionError)
      throw new TurnStartValidationError('scheduler_admission_denied', error.message, 409);
    throw error;
  }
  const existing = (() => {
    if ('getTurn' in input.store && typeof input.store.getTurn === 'function') {
      try {
        return input.store.getTurn(input.input.workspaceId, input.input.threadId, turnId);
      } catch (error) {
        if (error instanceof StoreRecordNotFoundError) return undefined;
        throw error;
      }
    }
    return input.store
      .listThreadTurns(input.input.workspaceId, input.input.threadId)
      .find((turn) => turn.id === turnId);
  })();
  // The initiating command owns this cause at publication; its later expiry cannot erase it.
  // Other producers must supply their own cause rather than inherit an ordinary default.
  const triggerSource =
    input.triggerSource ??
    (input.commandReceipt?.command === 'turn.start'
      ? { kind: 'user-input' as const, summary: 'Direct Worker input.' }
      : input.commandReceipt?.command === 'task.start'
        ? { kind: 'handoff' as const, summary: 'Task Worker handoff.' }
        : undefined);
  const turn =
    existing ??
    (canonicalTriggerActor.kind === 'automation'
      ? await (async () => {
          const wsTarget = await workspaceTarget(input.coreDb!.dataRoot, input.input.workspaceId, {
            access: 'write',
          });
          try {
            const created = await createAutomationTurn(
              workspaceHistory(input.coreDb!.dataRoot, input.input.workspaceId, CORE_CALLER),
              {
                queueEntryId,
                generation: wsTarget.generation,
                turnId,
                threadId: input.input.threadId,
                triggerActor: canonicalTriggerActor,
                agentId: requestedAgentId,
                agentProfileId: input.input.profileId ?? null,
                captureCoverage: captureCoverageOf(input.snapshot, input.input.workspaceId),
                requestId: input.input.requestId,
                ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
              }
            );
            return { ...created, items: [] } as z.infer<typeof TurnSchema>;
          } catch (turnError) {
            if (
              turnError instanceof OperationError &&
              (turnError.status === 403 || turnError.status === 409)
            ) {
              await cancelOwnedQueuedAdmission(input.coreDb!, {
                queueEntryId,
                workspaceId: input.input.workspaceId,
              });
              throw new TurnStartValidationError(
                turnError.code,
                turnError.message,
                turnError.status
              );
            }
            throw turnError;
          }
        })()
      : await input.store.createTurn(
          input.input.workspaceId,
          input.input.threadId,
          input.input.input,
          canonicalTriggerActor,
          input.snapshot.version,
          {
            turnId,
            status: 'pending',
            agentId: requestedAgentId,
            executorKind: 'worker',
            ...(input.goalTaskScope ? { goalTaskScope: true } : {}),
            ...(input.commandReceipt ? { commandReceipt: input.commandReceipt } : {}),
            ...(input.commandReceiptResponse
              ? { commandReceiptResponse: input.commandReceiptResponse }
              : {}),
            ...(triggerSource !== undefined ? { triggerSource } : {}),
            ...(input.fileInputs?.length
              ? {
                  fileInputs: input.fileInputs,
                  filePayloadPaths: input.filePayloadPaths,
                  fileWriteAdmission: input.fileWriteAdmission,
                  ...(input.fileWriteReservation
                    ? { fileWriteReservation: input.fileWriteReservation }
                    : {}),
                  assertFileInputAdmission: input.assertFileInputAdmission,
                  ...(input.assertFileInputCapacity
                    ? { assertFileInputCapacity: input.assertFileInputCapacity }
                    : {}),
                }
              : {}),
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            ...(input.input.skillSelections !== undefined
              ? { skillSelections: input.input.skillSelections }
              : {}),
          }
        ));
  // This listener observes the existing product owner; it grants neither execution nor recovery.
  // Durable admission/checkpoint classification remains usable without this HTTP invocation.
  let unsubscribe: () => void = () => {};
  // The admitted Workspace and Thread name this Turn; sibling Workspaces are never read.
  const workspaceId = workspaceIdForOwner(turn.owner);
  const completion = new Promise<import('./orchestrator.js').TurnHandle>((resolve, reject) => {
    const observe = () => {
      const current = input.store.getTurn(workspaceId, turn.threadId, turnId);
      if (!['completed', 'failed', 'interrupted', 'cancelled'].includes(current.status)) return;
      const invocation = getSchedulerPreparationClaims(input.coreDb!).get(queueEntryId);
      if (invocation) {
        unsubscribe();
        void invocation.then((result) => {
          const started = result.startedTurns.find(
            (start) => start.dispatch.entry.turnId === turnId
          );
          if (started) resolve(started.handle);
          else reject(new Error('The original worker invocation has no completed Turn handle.'));
        }, reject);
        return;
      }
      // A restarted or cancelled invocation has no live owner to join. Its canonical
      // terminal event and closed attempt must already establish the lifecycle result.
      const attempts = listSchedulerExecutionAttemptsForTurn(input.coreDb!, {
        workspaceId,
        threadId: turn.threadId,
        turnId,
      });
      if (
        attempts.some((attempt) => attempt.phase !== 'closed') ||
        !input.store.getTurnEvents(turnId).some((event) => event.event === 'turn.completed')
      )
        return;
      unsubscribe();
      resolve({
        turn: current,
        modelId: setup.setup!.logicalModels.preferredLogicalModelId ?? null,
        readiness,
        agent: selectedAgent,
        agentSetup: setup.setup,
        agentSetupRecordId: null,
        agentSetupDiagnostics: setup.diagnostics,
      });
    };
    unsubscribe = input.store.addWorkspaceTurnListener(workspaceId, turn.threadId, turnId, observe);
    observe();
  });
  // Observe rejection even if admission publication is still awaiting its caller; the original completion promise still rejects for its lifecycle owner.
  void completion.catch(() => undefined);
  // Let the existing observation owner install its closeout before signalling durable acceptance.
  await Promise.resolve();
  await input.onTurnCreated?.(turn, null);
  // The command owner completes its receipt before dispatch. Dispatch also checks it
  // durably, so a crash or partial cross-store publication cannot authorize preparation effects.
  await new Promise<void>((resolve) => setImmediate(resolve));
  void runSchedulerDispatchLoop({
    agentWorkPaused: paused,
    agentManifests: input.snapshot.agentManifests,
    coreDb: input.coreDb,
    callerQueueEntryId: queueEntryId,
    dependencies: { providerCredentialResolver: input.providerCredentialResolver },
    executionBackend: backend,
    maxDispatches: 1,
    providerRegistry: input.snapshot.providerRegistry,
    providerCredentialConfigured: input.providerCredentialConfigured,
    subscriptionAccounts: input.subscriptionAccounts,
    gatewayConfig: input.snapshot.gatewayConfig,
    workspaceConfigs: input.snapshot.workspaceConfigs,
    userConfigs: input.snapshot.userConfigs,
    store: input.store,
    turnExecutor: input.turnExecutor,
    configVersion: input.snapshot.version,
    workspaceDataSourceCatalogs: input.snapshot.workspaceDataSourceCatalogs,
    workspaceMcpServerCatalogs: input.snapshot.workspaceMcpServerCatalogs,
  }).catch((error: unknown) =>
    console.error(
      'scheduler_dispatch_failed_after_admission',
      error instanceof Error ? error.message : 'unknown'
    )
  );
  return completion;
}

/**
 * Cancels one exact synchronous caller admission only while it remains queued or denied.
 *
 * Dispatch may fail after external work has already been admitted. Re-reading the durable entry before cancellation prevents this cleanup from cancelling dispatched or active work. Cleanup races preserve the original dispatch failure instead of replacing it with a cancellation error.
 *
 * @param coreDb Open Core database handle.
 * @param input Exact admission owner.
 */
export async function cancelOwnedQueuedAdmission(
  coreDb: CoreDb,
  input: { readonly queueEntryId: string; readonly workspaceId: string }
): Promise<void> {
  try {
    const entry = requireSchedulerAdmissionEntry(coreDb, input.queueEntryId, {
      workspaceId: input.workspaceId,
    });
    if (entry.status !== 'queued' && entry.status !== 'denied') {
      return;
    }
    await admitCoreScheduler(coreDb, { mode: 'cancel', ...input });
  } catch {
    // The dispatch failure remains authoritative when concurrent admission progress blocks cleanup.
  }
}

/**
 * Observes one worker execution without making response delivery own its closeout.
 *
 * Callers validate their durable family-specific tuple before signalling admission. Execution and closeout keep their original promise owners. Each SQL stage owns and releases its current reader; settlement releases the remaining family resources.
 *
 * @param input Existing execution, closeout, and resource owners.
 * @returns Admission, full execution, and observed closeout promises.
 */
export function observeTurnAdmission<T>(input: {
  readonly execute: (admit: (turn: z.infer<typeof TurnSchema>) => void) => Promise<T>;
  readonly closeout?: (result: T) => Promise<void> | void;
  readonly settled: () => void;
  readonly failed: () => void;
}) {
  let resolveAdmission!: (turn: z.infer<typeof TurnSchema>) => void;
  const admission = new Promise<z.infer<typeof TurnSchema>>((resolve) => {
    resolveAdmission = resolve;
  });
  let admitted = false;
  const execution = input.execute((turn) => {
    admitted = true;
    resolveAdmission(turn);
  });
  const closeout = execution.then(input.closeout).finally(input.settled);
  // Observe every rejection, including pre-admission failures that escape through accepted.
  void closeout.catch(() => {
    if (admitted) input.failed();
  });
  const accepted = Promise.race([
    admission,
    execution.then(() => {
      if (!admitted)
        throw new TurnStartValidationError(
          'recovery_required',
          'Worker execution has no durable Turn admission signal.',
          409
        );
      return admission;
    }),
  ]);
  return { accepted, execution, closeout };
}

/**
 * Validates the common live Turn, scheduler, and optional initiating Item owners.
 *
 * Core command fields and direct Task checkpoint context are checked with the same accepted lineage.
 *
 * @param input Exact human command and admitted Turn lineage.
 * @returns The validated Turn, attempt, and scheduler admission.
 * @throws TurnStartValidationError when live ownership is missing or contradictory.
 */
export function verifyAcceptedTurnLineage(input: {
  readonly coreDb: CoreDb | undefined;
  readonly store: FsStore;
  readonly actorId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly requestId: string;
  readonly turnId: string;
  readonly commandInput?: z.infer<typeof SubmitTurnInputRequestSchema>;
  readonly task?: {
    readonly workspaceDb: WorkspaceDb;
    readonly requestInputHash: string;
    readonly contextDigest?: string;
  };
}) {
  const { coreDb } = input;
  if (!coreDb)
    throw new TurnStartValidationError(
      'recovery_required',
      'Turn admission has no scheduler storage.',
      409
    );
  const checkpoint = input.task
    ? getWorkerCheckpoint(input.task.workspaceDb, input.workspaceId, input.threadId, input.turnId)
    : null;
  let turn: z.infer<typeof TurnSchema>;
  let attempt: ReturnType<typeof listSchedulerExecutionAttemptsForTurn>[number] | null;
  let admission: CoreSchedulerQueueEntry;
  let originalInput: string;
  try {
    turn = input.store.getTurn(input.workspaceId, input.threadId, input.turnId);
    // The native writer commits attempt acquisition and admission status together.
    const { attempts, entry } = coreDb.sqlite
      .transaction(() => {
        const attempts = listSchedulerExecutionAttemptsForTurn(coreDb, input);
        const row = coreDb.sqlite
          .prepare(
            'SELECT queue_entry_id AS queueEntryId FROM scheduler_admission_entries WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?'
          )
          .get(input.workspaceId, input.threadId, input.turnId) as
          | { queueEntryId: string }
          | undefined;
        if (!row) throw new Error('Live Turn has no exact scheduler admission.');
        return { attempts, entry: requireSchedulerAdmissionEntry(coreDb, row.queueEntryId, input) };
      })
      .deferred();
    const held = attempts.filter((candidate) => candidate.phase !== 'closed');
    attempt = held[0] ?? null;
    admission = entry;
    const original = readWorkspaceQueueInput(coreDb.dataRoot, input, admission.inputRef);
    if (!original || original.originalInvocationId !== input.requestId)
      throw new Error('The original worker input is unavailable.');
    originalInput = original.text;
    if (
      !['pending', 'running'].includes(turn.status) ||
      !['user', 'integration'].includes(turn.triggerActor.kind) ||
      turn.triggerActor.id !== input.actorId ||
      held.length > 1 ||
      (attempt &&
        (attempt.queueEntryId !== admission.queueEntryId ||
          attempt.backendId !== admission.backendId ||
          (turn.status === 'running' &&
            (input.store.getTurnLineage(turn)?.launchId ?? null) !== attempt.launchId))) ||
      admission.workspaceId !== input.workspaceId ||
      admission.threadId !== input.threadId ||
      admission.turnId !== input.turnId ||
      admission.requestId !== input.requestId ||
      !['queued', 'admitted'].includes(admission.status) ||
      !['user', 'integration'].includes(admission.triggerActor.kind) ||
      !isDeepStrictEqual(admission.triggerActor, turn.triggerActor) ||
      admission.triggerActor.id !== input.actorId ||
      admission.requestedAgentId !== turn.agentId ||
      (!attempt && admission.status !== 'queued')
    )
      throw new Error('Live Turn admission contradicts its exact request or attempt.');
    const initiatingItem = turn.items.find(
      (item) => item.id === deriveEntityId('it', ['task-user', turn.id])
    );
    if (
      initiatingItem &&
      (initiatingItem.type !== 'user-message' ||
        initiatingItem.status !== 'completed' ||
        workspaceIdForOwner(initiatingItem.owner) !== input.workspaceId ||
        initiatingItem.threadId !== input.threadId ||
        initiatingItem.turnId !== input.turnId ||
        initiatingItem.text !== originalInput)
    )
      throw new Error('Live Turn input Item contradicts scheduler admission.');
  } catch (cause) {
    throw new TurnStartValidationError(
      'recovery_required',
      'The live Turn admission owner tuple requires recovery.',
      409,
      { cause }
    );
  }
  if (input.commandInput) {
    const command = input.commandInput;
    if (
      originalInput !== command.input ||
      admission.modelId !== (command.modelId ?? null) ||
      admission.profileRef !== (command.profileId ?? null) ||
      (command.agentId !== undefined && admission.requestedAgentId !== command.agentId) ||
      admission.reasoningEffort !== command.reasoningEffort ||
      !isDeepStrictEqual(turn.skillSelections, command.skillSelections)
    )
      throw new TurnStartValidationError(
        'recovery_required',
        'Turn scheduler admission contradicts command input.',
        409
      );
  }
  if (input.task) {
    if (
      !checkpoint ||
      checkpoint.requestId !== input.requestId ||
      checkpoint.requestInputHash !== input.task.requestInputHash ||
      checkpoint.goalId !== null ||
      checkpoint.taskId !== null ||
      checkpoint.iteration !== 0 ||
      !['preparing', 'running_worker'].includes(checkpoint.stage) ||
      checkpoint.stopReason !== null ||
      !checkpoint.contextDigest ||
      (input.task.contextDigest !== undefined &&
        checkpoint.contextDigest !== input.task.contextDigest) ||
      parseWorkerCheckpointContextAssembly(checkpoint.diagnosticsSummary)?.contextDigest !==
        checkpoint.contextDigest ||
      (checkpoint.workerSessionId !== null && checkpoint.workerSessionId !== attempt?.launchId)
    )
      throw new TurnStartValidationError(
        'recovery_required',
        'The Task live admission owner tuple requires recovery.',
        409
      );
    const workerRequest = StructuredWorkerDelegationRequestSchema.parse(JSON.parse(originalInput));
    if (commandInputHash(workerRequest) !== checkpoint.contextDigest)
      throw new TurnStartValidationError(
        'recovery_required',
        'The Task scheduler input contradicts its checkpoint.',
        409
      );
  }
  return { turn, attempt, admission };
}
