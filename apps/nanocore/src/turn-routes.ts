import {
  type ActorRef,
  deriveEntityId,
  isSealedTurnTerminal,
  type SubmitTurnInputRequestSchema,
  TurnReadProjectionSchema,
  TurnSchema,
} from '@openkit/protocol';
import type { z } from 'zod';
import type { AgentSetupResolverDependencies } from './agents/setup-resolver.js';
import { prepareAuditEvent } from './audit-events.js';
import type { Actor } from './auth/identity.js';
import type { RuntimeConfigSnapshot } from './config/runtime-config.js';
import { readStrictWorkerContextPackageDigest } from './context/worker-context-projection.js';
import type { FsStore } from './lib/store.js';
import type { ProviderCredentialResolver } from './providers/registry.js';
import { QUICK_CHAT_AGENT_ID } from './quick-chat-agent.js';
import { conversationTaskTurnId } from './runtime/conversation-identity.js';
import {
  conversationWorkerTurnPresentation,
  reconcileInterruptedConversationWorkerClaim,
} from './runtime/conversation-worker-claim.js';
import {
  closeUnsubmittedStopAttempt,
  listSchedulerExecutionAttemptsForTurn,
  markSchedulerAttemptForTerminalTurn,
} from './runtime/execution-attempts.js';
import {
  commandInputHash,
  type InflightIdempotentCommand,
  runIdempotentCommand,
} from './runtime/idempotent-command.js';
import { TurnStartValidationError } from './runtime/orchestrator.js';
import {
  observeTurnAdmission,
  startProductTurn,
  verifyAcceptedTurnLineage,
} from './runtime/product-turn-start.js';
import type { TurnCommandRuntimeContext, TurnExecutor } from './runtime/types.js';
import { terminalizeGovernedWorkerTurn } from './runtime/worker-turn-failure.js';
import {
  listSchedulerAdmissionEntriesForWorkspace,
  SchedulerAdmissionTransitionError,
} from './scheduler-records.js';
import { admitCoreScheduler } from './storage/control-store-admission.js';
import type { CoreDb, WorkspaceDb } from './storage/db.js';
import { projectProductTurn } from './turn-error-presentation.js';

/** Parsed turn read model shape used by route-level guards. */
type TurnReadModel = z.infer<typeof TurnSchema>;

// Core database identity scopes process-local execution ownership to this App.
const activeTurnCloseouts = new WeakMap<CoreDb, Map<string, Promise<void>>>();

/** Reads scheduler admission and attempt facts once for Stop/Cancel routing. */
export function readInterruptSchedulerState(
  coreDb: CoreDb,
  workspaceId: string,
  threadId: string,
  turnId: string
) {
  return coreDb.sqlite
    .transaction(() => {
      const entries = listSchedulerAdmissionEntriesForWorkspace(coreDb, {
        workspaceId,
        statuses: ['queued', 'denied', 'admitted'],
      }).filter((entry) => entry.turnId === turnId && entry.threadId === threadId);
      const allAdmissions = listSchedulerAdmissionEntriesForWorkspace(coreDb, {
        workspaceId,
        statuses: ['queued', 'denied', 'admitted', 'cancelled', 'expired'],
      }).filter((entry) => entry.turnId === turnId && entry.threadId === threadId);
      const attempts = listSchedulerExecutionAttemptsForTurn(coreDb, {
        workspaceId,
        threadId,
        turnId,
      });
      const attempt = attempts.find((candidate) => candidate.phase !== 'closed');
      const admission = entries.length === 1 ? entries[0]! : undefined;
      return {
        entries,
        allAdmissions,
        attempt,
        attemptCount: attempts.length,
        admission,
      };
    })
    .deferred();
}

/** Bounds a Stop whose conditional close or cancel keeps losing to a fresh snapshot. */
const INTERRUPT_STOP_PASSES = 8;

type InterruptCommand = NonNullable<Parameters<typeof terminalizeGovernedWorkerTurn>[0]['command']>;

/** Cancels a queued admission that landed while interruptTurn ran. The cancel's status check is the predicate. */
async function cancelAdmissionRequeuedDuringInterrupt(input: {
  readonly command: InterruptCommand;
  readonly coreDb: CoreDb;
  readonly store: FsStore;
  readonly threadId: string;
  readonly turnId: string;
  readonly workspaceId: string;
}): Promise<boolean> {
  const { command, coreDb, store, threadId, turnId, workspaceId } = input;
  const snapshot = readInterruptSchedulerState(coreDb, workspaceId, threadId, turnId);
  const admission = snapshot.admission;
  if (
    snapshot.attempt ||
    !admission ||
    (admission.status !== 'queued' && admission.status !== 'denied')
  )
    return false;
  try {
    await admitCoreScheduler(coreDb, {
      mode: 'cancel',
      queueEntryId: admission.queueEntryId,
      workspaceId,
    });
  } catch (error) {
    if (error instanceof SchedulerAdmissionTransitionError) return false;
    throw error;
  }
  if (!isSealedTurnTerminal(store.getTurn(workspaceId, threadId, turnId).status)) {
    await terminalizeGovernedWorkerTurn({
      store,
      turnId,
      agentSessionId: null,
      requestId: admission.requestId,
      completedAt: new Date().toISOString(),
      outcome: 'cancelled',
      command,
      errorCode: 'turn_cancelled',
      message: 'Queued Turn was cancelled before preparation.',
    });
  }
  return true;
}

/**
 * Projects one durable Turn onto the ordinary product-safe response shape.
 *
 * @param turn Durable or protocol Turn that may carry AgentSession identity.
 * @returns Ordinary Turn projection without `agentSessionId`.
 */
function projectOrdinaryTurn(turn: TurnReadModel) {
  return projectProductTurn(turn);
}

/** Existing worker admission dependencies; invocation adds no Turn lifecycle. */
export interface TurnStartDependencies
  extends Pick<
    AgentSetupResolverDependencies,
    'providerCredentialConfigured' | 'subscriptionAccounts'
  > {
  readonly coreDb: CoreDb | undefined;
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  readonly providerCredentialResolver: ProviderCredentialResolver;
  readonly runtimeConfig: () => RuntimeConfigSnapshot;
  readonly turnExecutor: TurnExecutor;
  readonly workerPlacement: 'local' | 'remote';
}

/** Starts or replays the existing worker Turn after Workspace and Thread admission. */
export async function startTurn(
  input: z.infer<typeof SubmitTurnInputRequestSchema>,
  store: FsStore,
  actor: Actor,
  dependencies: TurnStartDependencies
) {
  const {
    coreDb,
    inflightCommands,
    providerCredentialResolver,
    providerCredentialConfigured,
    subscriptionAccounts,
    runtimeConfig,
    turnExecutor,
    workerPlacement,
  } = dependencies;
  store.getThread(input.workspaceId, input.threadId);
  const turn = await runIdempotentCommand({
    store,
    inflightCommands,
    command: 'turn.start',
    requestId: input.requestId,
    scope: { workspaceId: input.workspaceId, threadId: input.threadId },
    input,
    responseKind: 'turn',
    execute: async (commandReceipt) => {
      const threadBusy = store
        .listThreadTurns(input.workspaceId, input.threadId)
        .some((turn) => !isSealedTurnTerminal(turn.status));
      if (threadBusy) {
        throw new TurnStartValidationError(
          'thread_busy',
          'Thread already has an active worker turn.',
          409
        );
      }

      const closeouts = coreDb
        ? (activeTurnCloseouts.get(coreDb) ?? new Map<string, Promise<void>>())
        : new Map<string, Promise<void>>();
      if (coreDb) activeTurnCloseouts.set(coreDb, closeouts);
      let admittedTurnId: string | undefined;
      const observed = observeTurnAdmission({
        execute: (admit) =>
          startProductTurn({
            commandReceipt,
            providerCredentialConfigured,
            subscriptionAccounts,
            input,
            requestActor: actor,
            providerCredentialResolver,
            snapshot: runtimeConfig(),
            agentWorkPaused: () => runtimeConfig().openKitConfig.security?.pauseAgentWork === true,
            store,
            triggerActor: { kind: 'user', id: actor.userId },
            triggerSource: { kind: 'user-input', summary: 'Direct Worker input.' },
            turnExecutor,
            workerPlacement,
            ...(coreDb ? { coreDb } : {}),
            onTurnCreated: (created) => {
              verifyAcceptedTurnLineage({
                coreDb,
                store,
                actorId: actor.userId,
                workspaceId: input.workspaceId,
                threadId: input.threadId,
                requestId: input.requestId,
                turnId: created.id,
                commandInput: input,
              });
              admittedTurnId = created.id;
              closeouts.set(created.id, observed.closeout);
              admit(created);
            },
          }),
        closeout: async (handle) => await markSchedulerAttemptForTerminalTurn(coreDb, handle.turn),
        settled: () => {
          if (admittedTurnId) closeouts.delete(admittedTurnId);
        },
        failed: () => console.error('turn_worker_closeout_failed_after_admission'),
      });
      const admitted = await observed.accepted;
      // Terminal publication can precede cleanup; only replay joins that closeout.
      return TurnSchema.parse(store.getTurn(input.workspaceId, input.threadId, admitted.id));
    },
    replay: async (record) => {
      try {
        // The receipt kind and exact owner must agree before either replay branch is selected.
        if (record.response.kind !== 'turn') throw new Error('Turn receipt kind contradiction.');
        const current = TurnSchema.parse(
          store.getTurn(input.workspaceId, input.threadId, record.response.id)
        );
        if (current.status === 'pending' || current.status === 'running') {
          verifyAcceptedTurnLineage({
            coreDb,
            store,
            actorId: current.triggerActor.id,
            workspaceId: input.workspaceId,
            threadId: input.threadId,
            requestId: input.requestId,
            turnId: current.id,
            commandInput: input,
          });
        } else {
          if (
            coreDb &&
            listSchedulerExecutionAttemptsForTurn(coreDb, {
              workspaceId: input.workspaceId,
              threadId: input.threadId,
              turnId: current.id,
            }).some((attempt) => attempt.phase !== 'closed')
          )
            throw new TurnStartValidationError(
              'recovery_required',
              'The terminal Turn attempt requires recovery.',
              409
            );
          const closeout = coreDb ? activeTurnCloseouts.get(coreDb)?.get(current.id) : undefined;
          if (closeout) {
            try {
              await closeout;
            } catch {
              // A durable failed Turn remains readable; a successful Turn cannot hide failed closeout.
              if (current.status !== 'failed')
                throw new TurnStartValidationError(
                  'recovery_required',
                  'The original Turn worker closeout failed.',
                  409
                );
            }
          }
        }
        return TurnSchema.parse(store.getTurn(input.workspaceId, input.threadId, current.id));
      } catch (error) {
        if (error instanceof TurnStartValidationError) throw error;
        throw new TurnStartValidationError(
          'recovery_required',
          'The original Turn receipt owner is missing or contradictory.',
          409
        );
      }
    },
    responseId: (result) => result.id,
  });

  return projectOrdinaryTurn(turn);
}

/** Interrupts one exact Turn through its existing command receipt and execution attempt owner. */
export async function interruptProductTurn(input: {
  readonly store: FsStore;
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  readonly interruptInternalChatTurn?: (
    store: FsStore,
    turnId: string,
    context: TurnCommandRuntimeContext
  ) => Promise<boolean>;
  /** Records fresh command acceptance without claiming terminal cleanup; replay omits it. */
  readonly onInterruptAccepted?: () => void;
  /** Authenticated command actor; direct runtime callers retain their admitted Turn actor. */
  readonly actor?: ActorRef;
  readonly coreDb: CoreDb | undefined;
  readonly turnExecutor: TurnExecutor;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly requestId: string;
}): Promise<z.infer<typeof TurnSchema>> {
  const {
    store,
    inflightCommands,
    interruptInternalChatTurn,
    coreDb,
    turnExecutor,
    workspaceId,
    threadId,
    turnId,
    requestId,
  } = input;
  const turn = await runIdempotentCommand({
    store,
    inflightCommands,
    command: 'turn.interrupt',
    requestId: requestId,
    scope: {
      workspaceId,
      threadId,
      turnId,
    },
    input: {
      requestId,
      workspaceId,
      threadId,
      turnId,
    },
    responseKind: 'turn',
    execute: async (commandReceipt) => {
      const { responseKind, ...receipt } = commandReceipt;
      const command = {
        receipt: {
          ...receipt,
          command: 'turn.interrupt' as const,
          response: { kind: responseKind, id: turnId },
        },
        audit: {
          ...prepareAuditEvent({
            workspaceId,
            threadId,
            turnId,
            requestId,
            actor: input.actor ?? store.getTurn(workspaceId, threadId, turnId).triggerActor,
            category: 'command',
            action: 'turn.interrupt',
            resource: `turn:${turnId}`,
            outcome: 'succeeded',
            summary: 'Stop request accepted.',
            now: new Date(receipt.createdAt),
          }),
          createdAt: receipt.createdAt,
          occurredAt: receipt.createdAt,
        },
      };
      /** Accepts only after the execution owner has acknowledged its original command tuple. */
      const acceptedTurn = () => {
        const result = TurnSchema.parse(store.getTurn(workspaceId, threadId, turnId));
        input.onInterruptAccepted?.();
        return result;
      };
      const currentTurn = store.getTurn(workspaceId, threadId, turnId);

      if (isSealedTurnTerminal(currentTurn.status)) {
        throw new TurnStartValidationError(
          'turn_not_interruptible',
          `Turn is already terminal: ${turnId}.`,
          409
        );
      }

      if (interruptInternalChatTurn) {
        try {
          if (await interruptInternalChatTurn(store, turnId, { requestId, command })) {
            // A terminal race must not accept a Stop that missed the native publication.
            if (
              store.getDataRoot() &&
              !store.getCommandRequest('turn.interrupt', requestId, receipt.scope)
            )
              throw new Error('The internal terminal publication did not retain this Stop.');
            return acceptedTurn();
          }
        } catch {
          throw new TurnStartValidationError(
            'recovery_required',
            'The internal interruption requires inspection of its retained outcome.',
            409
          );
        }
        if (isSealedTurnTerminal(store.getTurn(workspaceId, threadId, turnId).status))
          throw new TurnStartValidationError(
            'turn_not_interruptible',
            `Turn is already terminal: ${turnId}.`,
            409
          );
      }

      if (coreDb) {
        const initial = readInterruptSchedulerState(coreDb, workspaceId, threadId, turnId);
        const entries = initial.entries;
        if (
          entries.length === 0 &&
          currentTurn.status === 'pending' &&
          !currentTurn.agentSessionId &&
          currentTurn.agentId &&
          currentTurn.triggerSource?.kind === 'handoff'
        ) {
          const claimRequestId = store.readConversationWorkerClaimRequest(currentTurn);
          const allAdmissions = initial.allAdmissions;
          if (
            claimRequestId &&
            allAdmissions.length === 0 &&
            conversationTaskTurnId(
              currentTurn.triggerActor,
              workspaceId,
              threadId,
              threadId,
              claimRequestId
            ) === turnId &&
            initial.attemptCount === 0
          ) {
            try {
              const completedAt = new Date().toISOString();
              const itemId = deriveEntityId('it', ['worker-result', turnId]);
              const previous = currentTurn.items.find((item) => item.id === itemId);
              if (previous && previous.type !== 'status')
                throw new Error('Claim result lineage conflicts.');
              const presentation = conversationWorkerTurnPresentation(
                { status: 'interrupted' },
                currentTurn.agentId
              );
              await store.completeTurn(
                turnId,
                {
                  status: 'interrupted',
                  completedAt,
                  error: {
                    code: 'turn_cancelled',
                    message: 'Worker claim was interrupted before execution. Submit a new request.',
                  },
                },
                {
                  requireUnboundPending: true,
                  requestId,
                  command,
                  items: [
                    {
                      ...previous,
                      id: itemId,
                      owner: currentTurn.owner,
                      threadId,
                      turnId,
                      type: 'status',
                      status: 'completed',
                      level: presentation.level,
                      title: presentation.title,
                      summary: presentation.summary,
                      createdAt: previous?.createdAt ?? completedAt,
                      completedAt,
                    },
                  ],
                }
              );
              await reconcileInterruptedConversationWorkerClaim(
                coreDb,
                store,
                turnId,
                claimRequestId
              );
              return acceptedTurn();
            } catch {
              throw new TurnStartValidationError(
                'recovery_required',
                'Worker admission raced interruption. Retry this interruption request to reconcile its current owner.',
                409
              );
            }
          }
        }
        let handToExecutor = false;
        for (let pass = 0; pass < INTERRUPT_STOP_PASSES; pass += 1) {
          const snapshot =
            pass === 0
              ? initial
              : readInterruptSchedulerState(coreDb, workspaceId, threadId, turnId);
          if (snapshot.entries.length !== 1)
            throw new TurnStartValidationError(
              'recovery_required',
              'Turn cancellation has no exact admission owner.',
              409
            );
          const admission = snapshot.entries[0]!;
          const attempt = snapshot.attempt;
          if (!attempt && (admission.status === 'queued' || admission.status === 'denied')) {
            try {
              await admitCoreScheduler(coreDb, {
                mode: 'cancel',
                queueEntryId: admission.queueEntryId,
                workspaceId,
              });
            } catch (error) {
              if (error instanceof SchedulerAdmissionTransitionError) continue;
              throw error;
            }
            await terminalizeGovernedWorkerTurn({
              store,
              turnId,
              agentSessionId: null,
              requestId: admission.requestId,
              completedAt: new Date().toISOString(),
              outcome: 'cancelled',
              command,
              errorCode: 'turn_cancelled',
              message: 'Queued Turn was cancelled before preparation.',
            });
            return acceptedTurn();
          }
          if (attempt?.phase === 'open' && attempt.operationId === null) {
            const closed = closeUnsubmittedStopAttempt(coreDb, {
              attemptId: attempt.attemptId,
              noOutstandingEffects: true,
              cause: 'turn-cancelled',
              matchOpenUnsubmitted: { agentSessionId: attempt.agentSessionId },
            });
            if (
              closed.phase === 'closed' &&
              closed.operationId === null &&
              closed.terminalCause === 'turn-cancelled' &&
              closed.agentSessionId === attempt.agentSessionId
            ) {
              await terminalizeGovernedWorkerTurn({
                store,
                turnId,
                agentSessionId: closed.agentSessionId,
                requestId: admission.requestId,
                completedAt: new Date().toISOString(),
                outcome: 'cancelled',
                command,
                errorCode: 'turn_cancelled',
                message: 'Turn was cancelled before any backend effect.',
              });
              return acceptedTurn();
            }
            if (closed.operationId !== null) {
              handToExecutor = true;
              break;
            }
            continue;
          }
          if (attempt?.phase === 'closing')
            throw new TurnStartValidationError(
              'recovery_required',
              'Original cancellation or cleanup is still unresolved.',
              409
            );
          handToExecutor = true;
          break;
        }
        if (!handToExecutor)
          throw new TurnStartValidationError(
            'recovery_required',
            'Turn cancellation observed a conflicting scheduler update. Retry this interruption request.',
            409
          );
      }

      if (!turnExecutor.capabilities.interrupts) {
        throw new TurnStartValidationError(
          'interrupts_not_supported',
          'The active agent runtime cannot interrupt turns.',
          501
        );
      }

      try {
        await turnExecutor.interruptTurn(store, turnId, {
          requestId: requestId,
          command,
        });
      } catch (error) {
        if (
          coreDb &&
          (await cancelAdmissionRequeuedDuringInterrupt({
            command,
            coreDb,
            store,
            threadId,
            turnId,
            workspaceId,
          }))
        )
          return acceptedTurn();
        throw error;
      }
      if (coreDb)
        await cancelAdmissionRequeuedDuringInterrupt({
          command,
          coreDb,
          store,
          threadId,
          turnId,
          workspaceId,
        });
      return acceptedTurn();
    },
    replay: async (record) => {
      const current = store.getTurn(workspaceId, threadId, record.response.id);
      const claimRequestId = coreDb ? store.readConversationWorkerClaimRequest(current) : null;
      if (
        coreDb &&
        claimRequestId &&
        conversationTaskTurnId(
          current.triggerActor,
          workspaceId,
          threadId,
          threadId,
          claimRequestId
        ) === current.id
      )
        await reconcileInterruptedConversationWorkerClaim(
          coreDb,
          store,
          current.id,
          claimRequestId
        );
      return TurnSchema.parse(store.getTurn(workspaceId, threadId, record.response.id));
    },
    responseId: (result) => result.id,
  }).catch((error: unknown) => {
    if (error instanceof TurnStartValidationError && error.code === 'recovery_required')
      throw error;
    const currentTurn = store.getTurn(workspaceId, threadId, turnId);
    if (
      interruptInternalChatTurn &&
      currentTurn.agentId === QUICK_CHAT_AGENT_ID &&
      !currentTurn.agentSessionId &&
      currentTurn.status === 'interrupted' &&
      currentTurn.error?.code === 'provider_call_aborted'
    ) {
      if (error instanceof TurnStartValidationError && error.code === 'turn_not_interruptible') {
        const receipts = store.listCommandRequests();
        const hasSubmitReceipt = receipts.some(
          (receipt) =>
            receipt.command === 'conversation.submit' &&
            currentTurn.triggerActor.kind === 'user' &&
            receipt.scope.actorId === currentTurn.triggerActor.id &&
            receipt.scope.workspaceId === workspaceId &&
            receipt.scope.threadId === threadId &&
            receipt.response.kind === 'turn' &&
            receipt.response.id === turnId &&
            receipt.response.conversationMetadata === undefined
        );
        const hasInterruptReceipt = receipts.some(
          (receipt) =>
            receipt.command === 'turn.interrupt' &&
            receipt.scope.workspaceId === workspaceId &&
            receipt.scope.threadId === threadId &&
            receipt.scope.turnId === turnId &&
            receipt.response.kind === 'turn' &&
            receipt.response.id === turnId &&
            receipt.inputHash ===
              commandInputHash({
                requestId: receipt.requestId,
                workspaceId,
                threadId,
                turnId,
              })
        );
        // Complete publication makes a fresh Stop an ordinary terminal conflict.
        if (hasSubmitReceipt && hasInterruptReceipt) throw error;
      }
      throw new TurnStartValidationError(
        'recovery_required',
        'The Chat interruption is missing its required durable records.',
        409
      );
    }
    throw error;
  });

  await markSchedulerAttemptForTerminalTurn(coreDb, turn);

  return turn;
}

/** Reads the owner-scoped product Turn and nullable verified Context Package evidence; unavailable evidence never repairs history. */
export function readTurn(
  store: FsStore,
  coreDb: CoreDb | undefined,
  repositoryWorkspaceDb: (workspaceId: string) => WorkspaceDb,
  input: { workspaceId: string; threadId: string; turnId: string }
) {
  const { workspaceId, threadId, turnId } = input;
  const turn = store.getTurn(workspaceId, threadId, turnId);
  let contextPackageDigest: string | null = null;

  if (coreDb) {
    let workspaceDb: WorkspaceDb | null = null;
    try {
      workspaceDb = repositoryWorkspaceDb(workspaceId);
      contextPackageDigest = readStrictWorkerContextPackageDigest({
        coreDb,
        store,
        threadId,
        turnId,
        workspaceDb,
      });
    } catch {
      contextPackageDigest = null;
    } finally {
      workspaceDb?.sqlite.close();
    }
  }

  return TurnReadProjectionSchema.parse({ ...projectOrdinaryTurn(turn), contextPackageDigest });
}
