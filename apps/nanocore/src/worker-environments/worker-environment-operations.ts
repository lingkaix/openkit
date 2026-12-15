import { createHash } from 'node:crypto';

import {
  type GetWorkerEnvironmentStatusResponse,
  GetWorkerEnvironmentStatusResponseSchema,
  type IdleStopWorkerEnvironmentRequest,
  type IdleStopWorkerEnvironmentResponse,
  IdleStopWorkerEnvironmentResponseSchema,
  type ListWorkerEnvironmentsQuery,
  type ListWorkerEnvironmentsResponse,
  ListWorkerEnvironmentsResponseSchema,
  type PurgeWorkerEnvironmentRequest,
  type PurgeWorkerEnvironmentResponse,
  PurgeWorkerEnvironmentResponseSchema,
  type SelectWorkerEnvironmentRequest,
  type SelectWorkerEnvironmentResponse,
  SelectWorkerEnvironmentResponseSchema,
  type WorkerEnvironmentSummary,
  WorkerEnvironmentSummarySchema,
} from '@openkit/app-api-schemas';

import { isSealedTurnTerminal } from '@openkit/protocol';
import { ZodError } from 'zod';
import type { Actor } from '../auth/identity.js';
import {
  isWorkspaceOperationAuthorized,
  requireCurrentDeploymentAdmin,
} from '../auth/operation-authorizer.js';
import { isThreadIdVisible } from '../auth/thread-visibility.js';
import type { FsStore } from '../lib/store.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  IdempotencyKeyConflictError,
  type InflightIdempotentCommand,
  runIdempotentCommand,
} from '../runtime/idempotent-command.js';
import type { NanoHostEnvironmentRead } from '../runtime/native-environment.js';
import type { WorkerEnvironmentRuntimeEffects } from '../runtime/worker-environment-runtime-effects.js';
import {
  getWorkerStorageBinding,
  markWorkerStoragePurgePending,
  settleWorkerStoragePurge,
  type WorkerStorageBinding,
  WorkerStorageBindingError,
  type WorkerStorageContributor,
  type WriteNanoHostStoragePurge,
  type WriteNanoHostStorageTransition,
} from '../runtime/worker-storage-bindings.js';
import { listSchedulerAdmissionEntriesForWorkspace } from '../scheduler-records.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import type { CoreDb } from '../storage/db.js';
import {
  requireNanoHostObservation,
  requireNanoHostSnapshot,
} from '../storage/nanohost-observation.js';

/** Current user and target Workspace supplied to one in-process environment operation. */
export interface WorkerEnvironmentOperationContext {
  /** Authenticated user whose current administration and audience authority is rechecked. */
  readonly actor: Actor;
  /** Exact target Workspace. */
  readonly workspaceId: string;
}

/** Stable product-safe failure from the Worker environment operation owner. */
export class WorkerEnvironmentOperationError extends Error {
  public constructor(
    public readonly code:
      | 'invalid_request'
      | 'not_found'
      | 'unavailable'
      | 'recovery_required'
      | 'thread_busy'
      | 'revision_conflict'
      | 'candidate_conflict'
      | 'effect_failed'
      | 'workspace_access_denied',
    message: string
  ) {
    super(message);
    this.name = 'WorkerEnvironmentOperationError';
  }
}

/** Returns a product refusal only after the admitted Native read finishes successfully. */
export function observeWorkerEnvironment<Value>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  query: (sqlite: CoreDb['sqlite']) => Value,
  read?: Parameters<typeof requireNanoHostObservation>[2]
): Value {
  const result = requireNanoHostObservation(
    coreDb,
    (sqlite) => {
      try {
        return { kind: 'value', value: query(sqlite) } as const;
      } catch (error) {
        if (!(error instanceof WorkerEnvironmentOperationError)) throw error;
        return { kind: 'refusal', error } as const;
      }
    },
    read
  );
  if (result.kind === 'refusal') throw result.error;
  return result.value;
}

/** In-process Worker environment operations shared by public routes and private administration. */
export interface WorkerEnvironmentOperations {
  /** Lists a bounded page after rechecking all source audiences. */
  list(
    context: WorkerEnvironmentOperationContext,
    input: ListWorkerEnvironmentsQuery
  ): Promise<ListWorkerEnvironmentsResponse>;
  /** Rechecks one explicit environment selection without reserving or attaching it. */
  select(
    context: WorkerEnvironmentOperationContext,
    input: SelectWorkerEnvironmentRequest
  ): Promise<SelectWorkerEnvironmentResponse>;
  /** Returns current Core and host facts for one exact authorized environment. */
  status(
    context: WorkerEnvironmentOperationContext,
    input: { readonly storageRef: string }
  ): Promise<GetWorkerEnvironmentStatusResponse>;
  /** Purges an idle association or inspects an exact pending purge after confirmation. */
  purge(
    context: WorkerEnvironmentOperationContext,
    input: PurgeWorkerEnvironmentRequest
  ): Promise<PurgeWorkerEnvironmentResponse>;
}

/** Dependencies for the shared Worker environment operation owner. */
export interface CreateWorkerEnvironmentOperationsInput {
  /** Core storage and membership authority. */
  readonly coreDb: CoreDb;
  readonly readNanoHost?: NanoHostEnvironmentRead;
  readonly purgeDecisions?: {
    readonly markPending: (
      input: Parameters<typeof markWorkerStoragePurgePending>[1]
    ) => Promise<WorkerStorageBinding>;
    readonly settle: (
      input: Parameters<typeof settleWorkerStoragePurge>[1]
    ) => Promise<WorkerStorageBinding>;
  };
  /** Existing host effect adapter. */
  readonly runtimeEffects: WorkerEnvironmentRuntimeEffects;
  /** Existing Thread owner used for current source-audience proof. */
  readonly store: FsStore;
  /** Process-local duplicate-collapse owner shared by public commands. */
  readonly inflightCommands?: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
}

/** Original-key, source-admitted preview. This is not durable retirement or absence proof. */
export interface WorkerEnvironmentIdleStopPreview {
  /** Exact original request, including on replay; a reused key cannot change its target. */
  readonly request: IdleStopWorkerEnvironmentRequest;
  /** Original association and writer generation, never a successor selected by storageRef. */
  readonly binding: WorkerStorageBinding;
  /** Safely admitted identities for the complete affected resident group. */
  readonly affectedThreadIds: readonly string[];
  /** Original retained result, if known; null requires the retirement owner to decide. */
  readonly result: IdleStopWorkerEnvironmentResponse | null;
  /** Rechecks current protected-source and affected-work authority, including replay disclosure. */
  authorizeAffectedWork(): boolean;
  /** Rechecks the complete original resident/Epoch/writer binding before a new effect. */
  isCurrent(): boolean;
}

/** Existing retirement owner seam; B2/B3 must supply native drain and original-key settlement. */
export interface WorkerEnvironmentIdleStopOwner {
  /** Reads an original result or previews the exact current target without any mutation. */
  inspect(
    context: WorkerEnvironmentOperationContext,
    request: IdleStopWorkerEnvironmentRequest
  ): Promise<WorkerEnvironmentIdleStopPreview>;
  /** Atomically drains only idle work and retires the original target at most once per original key. */
  retire(input: {
    readonly context: WorkerEnvironmentOperationContext;
    readonly request: IdleStopWorkerEnvironmentRequest;
    readonly preview: WorkerEnvironmentIdleStopPreview;
    /** Must run at the effect boundary; preview alone grants no authority. */
    readonly authorize: () => boolean;
  }): Promise<IdleStopWorkerEnvironmentResponse>;
}

/** Standalone App command, separate from purge and configuration activation. */
export type WorkerEnvironmentIdleStopOperation = (
  context: WorkerEnvironmentOperationContext,
  request: IdleStopWorkerEnvironmentRequest
) => Promise<IdleStopWorkerEnvironmentResponse>;

/** Stages Stop admission under the persistent-volume owner without installing a production effect path. */
export function createWorkerEnvironmentIdleStopOperation(dependencies: {
  readonly coreDb: CoreDb;
  readonly retirementOwner: WorkerEnvironmentIdleStopOwner;
}): WorkerEnvironmentIdleStopOperation {
  return async (context, request) => {
    const requireScope = () => {
      if (
        !isWorkspaceOperationAuthorized(dependencies.coreDb, context.actor, context.workspaceId, {
          mutating: true,
          policyOperation: 'workspace.write',
        })
      ) {
        throw new WorkerEnvironmentOperationError(
          WORKSPACE_ACCESS_DENIED.code,
          WORKSPACE_ACCESS_DENIED.message
        );
      }
    };
    requireScope();
    const preview = await dependencies.retirementOwner.inspect(context, request);
    const requireAudience = () => {
      requireScope();
      if (preview.binding.workspaceId !== context.workspaceId || !preview.authorizeAffectedWork()) {
        throw new WorkerEnvironmentOperationError('not_found', 'Worker environment was not found.');
      }
    };
    requireAudience();
    // The complete group must fit the public result before any retirement, never by truncation.
    const affected = IdleStopWorkerEnvironmentResponseSchema.shape.affectedThreadIds.safeParse(
      preview.affectedThreadIds
    );
    if (!affected.success) {
      throw new WorkerEnvironmentOperationError(
        'unavailable',
        'The complete affected Worker group cannot be represented safely.'
      );
    }
    if (
      preview.request.requestId !== request.requestId ||
      preview.request.storageRef !== request.storageRef ||
      preview.request.expectedRevision !== request.expectedRevision
    ) {
      throw new IdempotencyKeyConflictError();
    }
    if (
      preview.binding.storageRef !== request.storageRef ||
      preview.binding.revision !== request.expectedRevision
    ) {
      throw new WorkerEnvironmentOperationError(
        'revision_conflict',
        'Worker environment revision changed.'
      );
    }
    const requireCurrent = () => {
      requireAudience();
      if (!preview.isCurrent()) {
        throw new WorkerEnvironmentOperationError(
          'revision_conflict',
          'Worker environment attachment changed.'
        );
      }
    };
    // Original-key replay never resolves storageRef to its current resident or repeats retirement.
    let result = preview.result;
    if (result === null) {
      requireCurrent();
      result = await dependencies.retirementOwner.retire({
        context,
        request,
        preview,
        authorize: () => {
          try {
            requireCurrent();
            return true;
          } catch {
            return false;
          }
        },
      });
    }
    requireAudience();
    const response = IdleStopWorkerEnvironmentResponseSchema.parse(result);
    // Membership is authority-bearing; a fresh preview's ordering is not the original receipt order.
    const affectedThreads = new Set(affected.data);
    if (
      response.requestId !== request.requestId ||
      response.storageRef !== request.storageRef ||
      response.expectedRevision !== request.expectedRevision ||
      new Set(response.affectedThreadIds).size !== affectedThreads.size ||
      response.affectedThreadIds.some((id) => !affectedThreads.has(id))
    ) {
      throw new WorkerEnvironmentOperationError(
        'unavailable',
        'Idle-stop result does not match its original request.'
      );
    }
    return response;
  };
}

/** Joins purge to the admitted owner: the reservation rechecks Core in its commit, then the outcome settles. */
export function admittedWorkerStoragePurgeDecisions(
  coreDb: CoreDb,
  owner: {
    readonly reserveStoragePurge: WriteNanoHostStoragePurge;
    readonly workerStorageBinding: WriteNanoHostStorageTransition;
  }
): NonNullable<CreateWorkerEnvironmentOperationsInput['purgeDecisions']> {
  return {
    markPending: (input) => markWorkerStoragePurgePending(coreDb, input, owner.reserveStoragePurge),
    settle: (input) => settleWorkerStoragePurge(coreDb, input, owner.workerStorageBinding),
  };
}

/** Creates the shared bounded Worker environment operation owner. */
export function createWorkerEnvironmentOperations(
  dependencies: CreateWorkerEnvironmentOperationsInput
): WorkerEnvironmentOperations {
  const inflightCommands =
    dependencies.inflightCommands ?? new WeakMap<FsStore, Map<string, InflightIdempotentCommand>>();
  const activePurges = new Set<string>();
  const observe = <Value>(query: (sqlite: CoreDb['sqlite']) => Value) =>
    observeWorkerEnvironment(dependencies.coreDb, query, dependencies.readNanoHost);
  const readBinding = (
    workspaceId: string,
    storageRef: string,
    authorizeContributor: (contributor: WorkerStorageContributor) => boolean
  ) =>
    observe((sqlite) =>
      requireAuthorizedBinding({ sqlite }, workspaceId, storageRef, authorizeContributor)
    );
  return {
    async list(context, input) {
      requireOperationAuthority(dependencies.coreDb, context, false);
      const candidates = await requireNanoHostSnapshot(
        dependencies.coreDb,
        'nanohost.environment-list',
        [context.workspaceId, context.actor.userId],
        dependencies.readNanoHost
      );
      requireOperationAuthority(dependencies.coreDb, context, false);
      const authorizeContributor = contributorAuthorizer(dependencies.store, context);
      const items = candidates.filter((binding) =>
        binding.contributors.every(authorizeContributor)
      );
      const start = input.after
        ? items.findIndex((binding) => binding.storageRef === input.after) + 1
        : 0;
      if (input.after && start === 0) {
        throw new WorkerEnvironmentOperationError('invalid_request', 'List cursor is invalid.');
      }
      const page = items.slice(start, start + input.limit);
      const hasMore = start + page.length < items.length;
      return ListWorkerEnvironmentsResponseSchema.parse({
        items: page.map(projectBinding),
        nextCursor: hasMore ? (page.at(-1)?.storageRef ?? null) : null,
      });
    },

    async select(context, input) {
      requireOperationAuthority(dependencies.coreDb, context, false);
      requireThread(dependencies.store, context.workspaceId, input.threadId, context.actor.userId);
      const selected = await requireNanoHostSnapshot(
        dependencies.coreDb,
        'nanohost.environment-selection',
        [
          {
            adjudicatedThreadIds: input.adjudicatedThreadIds,
            expectedRevision: input.expectedRevision,
            goalId: input.goalId,
            purpose: input.purpose,
            responsibleUserId: context.actor.userId,
            storageRef: input.storageRef,
            taskId: input.taskId,
            threadId: input.threadId,
            workspaceId: context.workspaceId,
          },
        ],
        dependencies.readNanoHost
      );
      requireOperationAuthority(dependencies.coreDb, context, false);
      requireThread(dependencies.store, context.workspaceId, input.threadId, context.actor.userId);
      if (
        !selected ||
        !selected.binding.contributors.every(contributorAuthorizer(dependencies.store, context))
      )
        throw new WorkerEnvironmentOperationError('not_found', 'Worker environment was not found.');
      if (selected.binding.layoutDigest !== input.layoutDigest)
        throw new WorkerEnvironmentOperationError(
          'invalid_request',
          'Worker environment layout does not match the requested layout.'
        );
      if (selected.refusal)
        throw new WorkerStorageBindingError(selected.refusal.code, selected.refusal.message);
      return SelectWorkerEnvironmentResponseSchema.parse({
        selected: projectBinding(selected.binding),
      });
    },

    async status(context, input) {
      const storageRef = input.storageRef;
      // The Host observation yields; current authority and the complete source audience must still hold.
      const readCurrentBinding = () => {
        requireOperationAuthority(dependencies.coreDb, context, false);
        return readBinding(
          context.workspaceId,
          storageRef,
          contributorAuthorizer(dependencies.store, context)
        );
      };
      const binding = readCurrentBinding();
      const storage = await dependencies.runtimeEffects.inspectStorage({
        authorize: () => {
          try {
            const current = readCurrentBinding();
            return (
              current.storageRef === binding.storageRef &&
              current.attachmentGeneration === binding.attachmentGeneration &&
              current.scopeDigest === binding.scopeDigest &&
              current.layoutDigest === binding.layoutDigest
            );
          } catch {
            return false;
          }
        },
        binding,
        commandRequestId: readRequestId('status', context, binding),
      });
      readCurrentBinding();
      return GetWorkerEnvironmentStatusResponseSchema.parse({
        environment: projectBinding(binding),
        storage: {
          attachment: storage.attachment ? { generation: storage.attachment.generation } : null,
          capacity: {
            availableBytes: storage.capacity.availableBytes,
            totalBytes: storage.capacity.totalBytes,
          },
          layoutDigest: storage.layoutDigest,
          scopeDigest: storage.scopeDigest,
          state: storage.state,
          storageRef: storage.storageRef,
          targets: storage.targets.map((target) => ({
            initialized: target.initialized,
            target: target.target,
            volumeRef: target.volumeRef,
          })),
        },
      });
    },

    async purge(context, input) {
      requireOperationAuthority(dependencies.coreDb, context, true);
      const response = await runIdempotentCommand({
        command: 'worker_environment.purge',
        execute: async (receipt) => {
          const { storageRef } = input;
          if (activePurges.has(storageRef))
            throw new WorkerEnvironmentOperationError(
              'candidate_conflict',
              'Another purge decision is active for this Worker environment.'
            );
          activePurges.add(storageRef);
          try {
            const readCurrent = (sqlite?: CoreDb['sqlite']) => {
              requireOperationAuthority(dependencies.coreDb, context, true);
              const authorizeContributor = contributorAuthorizer(dependencies.store, context);
              try {
                return sqlite
                  ? requireAuthorizedBinding(
                      { sqlite },
                      context.workspaceId,
                      storageRef,
                      authorizeContributor
                    )
                  : readBinding(context.workspaceId, storageRef, authorizeContributor);
              } catch (error) {
                throw purgeDecisionError(error);
              }
            };
            const binding = readCurrent();
            if (binding.revision !== input.expectedRevision) throw purgeRevisionConflict();
            // A retained or unknown outcome must be representable before any purge I/O.
            try {
              projectBinding(binding);
            } catch (error) {
              if (!(error instanceof ZodError)) throw error;
              throw new WorkerEnvironmentOperationError(
                'unavailable',
                'The complete Worker environment summary cannot be represented safely.'
              );
            }
            if (!dependencies.purgeDecisions) throw purgeDecisionError();
            const { markPending, settle } = dependencies.purgeDecisions;
            const inspectOnly = binding.state === 'purge-pending';
            let refusal: WorkerEnvironmentOperationError | WorkerStorageBindingError | undefined;
            const pending = inspectOnly
              ? binding
              : await markPending({
                  authorizePurge: () => {
                    if (refusal) return false;
                    try {
                      readCurrent();
                      return true;
                    } catch (error) {
                      if (
                        !(error instanceof WorkerEnvironmentOperationError) ||
                        error.code !== 'workspace_access_denied'
                      )
                        refusal = purgeDecisionError(error);
                      return false;
                    }
                  },
                  purgeAuthority: {
                    actor: context.actor,
                    workspaceId: context.workspaceId,
                  },
                  deleteRequestId: input.requestId,
                  expectedRevision: binding.revision,
                  hasSurvivingReferences: () => hasSurvivingWork(dependencies, binding),
                  storageRef,
                }).catch((error: unknown) => {
                  throw refusal ?? purgeWriteError(error);
                });
            const authorize = (sqlite?: CoreDb['sqlite']): boolean => {
              // A refusal at delivery stays decisive even if authority returns before the reply.
              if (refusal) return false;
              try {
                const current = readCurrent(sqlite);
                if (
                  current.state !== 'purge-pending' ||
                  current.revision !== pending.revision ||
                  current.attachmentGeneration !== pending.attachmentGeneration ||
                  current.runtimeTargetId !== pending.runtimeTargetId ||
                  current.deploymentId !== pending.deploymentId ||
                  current.scopeDigest !== pending.scopeDigest ||
                  current.layoutDigest !== pending.layoutDigest
                )
                  throw purgeRevisionConflict();
                if (
                  current.currentSandboxBindingRef !== null ||
                  current.reservationLaunchId !== null ||
                  current.currentThreadId !== null ||
                  current.currentWorkSlotRef !== null ||
                  hasSurvivingWork(dependencies, current)
                )
                  throw new WorkerStorageBindingError(
                    'purge_blocked',
                    'Worker storage still has an attachment or surviving reference.'
                  );
                return true;
              } catch (error) {
                refusal = purgeDecisionError(error);
                return false;
              }
            };
            if (!authorize()) throw refusal;
            let outcome: 'purged' | 'retained' | 'unknown';
            try {
              const effect = {
                authorize: () => authorize(),
                binding: pending,
                commandRequestId: input.requestId,
              };
              if (inspectOnly) {
                const inspection = await dependencies.runtimeEffects.inspectStorage(effect);
                outcome = classifyPendingPurgeInspection(pending, inspection);
              } else {
                const result = await dependencies.runtimeEffects.purgeStorage(effect);
                outcome =
                  result.storageRef !== storageRef
                    ? 'unknown'
                    : result.state === 'purged'
                      ? 'purged'
                      : result.state === 'retained'
                        ? 'retained'
                        : 'unknown';
              }
            } catch {
              outcome = 'unknown';
            }
            if (!authorize()) throw refusal;
            const deleteDeadlineMs = pending.deleteDeadlineAt
              ? Date.parse(pending.deleteDeadlineAt)
              : Number.NaN;
            const v8DeadlineExpired =
              Number.isFinite(deleteDeadlineMs) && deleteDeadlineMs <= Date.now();
            let settled: WorkerStorageBinding;
            let responseOutcome: 'purged' | 'retained' | 'unknown';
            if (outcome === 'purged' || v8DeadlineExpired) {
              responseOutcome = outcome === 'purged' ? 'purged' : 'unknown';
              settled = await settle({
                expectedRevision: pending.revision,
                outcome: responseOutcome,
                storageRef,
                purgeAuthority: {
                  actor: context.actor,
                  workspaceId: context.workspaceId,
                  expectedBinding: {
                    revision: pending.revision,
                    attachmentGeneration: pending.attachmentGeneration,
                    runtimeTargetId: pending.runtimeTargetId,
                    deploymentId: pending.deploymentId,
                    scopeDigest: pending.scopeDigest,
                    layoutDigest: pending.layoutDigest,
                  },
                },
              }).catch((error: unknown) => {
                throw refusal ?? purgeWriteError(error);
              });
            } else {
              // V7/V8: without erasure proof or a V8 trigger, Deleting stays unchanged (no write).
              settled = pending;
              responseOutcome = outcome;
            }
            const response = purgeResponse(input.requestId, settled, responseOutcome);
            if (dependencies.store.getDataRoot() !== null) {
              const { responseKind, ...originalReceipt } = receipt;
              const recordedState =
                settled.state === 'purged' || settled.state === 'unknown'
                  ? settled.state
                  : 'purge-pending';
              await dependencies.store.publishCommandReceipt({
                ...originalReceipt,
                command: 'worker_environment.purge',
                scope: {
                  actorId: context.actor.userId,
                  storageRef,
                  workspaceId: context.workspaceId,
                },
                response: {
                  kind: 'worker_environment',
                  id: response.storageRef,
                  purgeResult: {
                    outcome: responseOutcome,
                    state: recordedState,
                    revision: settled.revision,
                    updatedAt: settled.updatedAt,
                  },
                },
              });
            }
            return response;
          } finally {
            activePurges.delete(storageRef);
          }
        },
        inflightCommands,
        input,
        replay: (record) => {
          if (record.response.kind !== 'worker_environment') {
            throw new WorkerEnvironmentOperationError(
              'unavailable',
              'Worker environment purge receipt is inconsistent.'
            );
          }
          const storageRef = record.response.id;
          const binding = observe((sqlite) => getWorkerStorageBinding({ sqlite }, { storageRef }));
          if (!binding || binding.workspaceId !== context.workspaceId) {
            throw new WorkerEnvironmentOperationError(
              'unavailable',
              'Worker environment purge receipt is incomplete.'
            );
          }
          const recorded = record.response.purgeResult;
          const effectiveState = recorded ? recorded.state : binding.state;
          if (
            effectiveState !== 'purged' &&
            !binding.contributors.every(contributorAuthorizer(dependencies.store, context))
          ) {
            throw new WorkerEnvironmentOperationError(
              'not_found',
              'Worker environment was not found.'
            );
          }
          if (recorded) {
            return purgeResponse(
              input.requestId,
              {
                ...binding,
                state: recorded.state,
                revision: recorded.revision,
                updatedAt: recorded.updatedAt,
              },
              recorded.outcome
            );
          }
          const outcome =
            binding.state === 'purged'
              ? 'purged'
              : binding.state === 'unknown'
                ? 'unknown'
                : 'retained';
          return purgeResponse(input.requestId, binding, outcome);
        },
        requestId: input.requestId,
        responseId: (result) => result.storageRef,
        responseKind: 'worker_environment',
        scope: {
          actorId: context.actor.userId,
          storageRef: input.storageRef,
          workspaceId: context.workspaceId,
        },
        store: dependencies.store,
      });
      requireOperationAuthority(dependencies.coreDb, context, true);
      if (response.environment !== null) {
        const current = observe((sqlite) =>
          getWorkerStorageBinding({ sqlite }, { storageRef: response.storageRef })
        );
        if (
          !current ||
          current.workspaceId !== context.workspaceId ||
          !current.contributors.every(contributorAuthorizer(dependencies.store, context))
        ) {
          throw new WorkerEnvironmentOperationError(
            'not_found',
            'Worker environment was not found.'
          );
        }
      }
      return response;
    },
  };
}

/** Preserves deciding-owner refusals and bounds unreadable decision storage. */
function purgeDecisionError(
  error?: unknown
): WorkerEnvironmentOperationError | WorkerStorageBindingError {
  if (
    error instanceof WorkerEnvironmentOperationError ||
    error instanceof WorkerStorageBindingError
  )
    return error;
  return new WorkerEnvironmentOperationError(
    'unavailable',
    'Worker environment purge deciding storage is unavailable.'
  );
}

/** Keeps an uncertain writer acknowledgement distinct from a refused storage admission. */
function purgeWriteError(error: unknown): unknown {
  if (
    error instanceof ControlStoreWorkerError &&
    (error.commit === 'unknown' ||
      !['busy', 'owner-recovery-required', 'unavailable'].includes(error.code))
  )
    return error;
  return purgeDecisionError(error);
}

/** Reports when a purge can no longer use its exact observed association revision. */
function purgeRevisionConflict(): WorkerEnvironmentOperationError {
  return new WorkerEnvironmentOperationError(
    'revision_conflict',
    'Worker environment revision changed.'
  );
}

/** Rechecks durable future-work references for the exact purge decision. */
function hasSurvivingWork(
  dependencies: CreateWorkerEnvironmentOperationsInput,
  binding: WorkerStorageBinding
): boolean {
  try {
    const entries = listSchedulerAdmissionEntriesForWorkspace(dependencies.coreDb, {
      statuses: ['queued', 'denied', 'admitted'],
      workspaceId: binding.workspaceId,
    });
    return entries.some(
      (entry) =>
        entry.workerStorageChoice?.kind === 'selected' &&
        entry.workerStorageChoice.storageRef === binding.storageRef &&
        (entry.status !== 'admitted' ||
          !isSealedTurnTerminal(dependencies.store.getTurnById(entry.turnId).status))
    );
  } catch (error) {
    throw purgeDecisionError(error);
  }
}

/** Classifies a pending-purge Host inspection into erasure proof (V7), exact retention, or unknown. */
function classifyPendingPurgeInspection(
  pending: WorkerStorageBinding,
  inspection: Awaited<ReturnType<WorkerEnvironmentRuntimeEffects['inspectStorage']>>
): 'purged' | 'retained' | 'unknown' {
  if (inspection.storageRef !== pending.storageRef) return 'unknown';
  if (
    inspection.state === 'missing' &&
    inspection.attachment === null &&
    (inspection.scopeDigest === null || inspection.scopeDigest === pending.scopeDigest) &&
    (inspection.layoutDigest === null || inspection.layoutDigest === pending.layoutDigest)
  ) {
    return 'purged';
  }
  if (
    inspection.state !== 'available' ||
    inspection.attachment !== null ||
    inspection.scopeDigest !== pending.scopeDigest ||
    inspection.layoutDigest !== pending.layoutDigest
  ) {
    return 'unknown';
  }
  if (inspection.targets.length !== pending.targets.length) return 'unknown';
  const expectedTargets = new Map(
    pending.targets.map((target) => [target.target, target] as const)
  );
  const seenTargets = new Set<string>();
  const seenVolumes = new Set<string>();
  for (const actual of inspection.targets) {
    if (seenTargets.has(actual.target) || seenVolumes.has(actual.volumeRef)) return 'unknown';
    const expected = expectedTargets.get(actual.target);
    if (
      !expected ||
      expected.volumeRef !== actual.volumeRef ||
      expected.initialized !== actual.initialized
    ) {
      return 'unknown';
    }
    seenTargets.add(actual.target);
    seenVolumes.add(actual.volumeRef);
  }
  return seenTargets.size === expectedTargets.size ? 'retained' : 'unknown';
}

/** Projects one durable purge settlement into its bounded command response. */
function purgeResponse(
  requestId: string,
  binding: WorkerStorageBinding,
  outcome: 'purged' | 'retained' | 'unknown'
): PurgeWorkerEnvironmentResponse {
  return PurgeWorkerEnvironmentResponseSchema.parse({
    environment: binding.state === 'purged' ? null : projectBinding(binding),
    outcome,
    requestId,
    storageRef: binding.storageRef,
  });
}

/** Converts one private binding into the bounded public summary. */
function projectBinding(binding: WorkerStorageBinding): WorkerEnvironmentSummary {
  return WorkerEnvironmentSummarySchema.parse({
    attachmentGeneration: binding.attachmentGeneration,
    contributors: binding.contributors.map((contributor) => ({
      attachmentGeneration: contributor.attachmentGeneration,
      createdAt: contributor.createdAt,
      goalId: contributor.goalId,
      purpose: contributor.purpose,
      responsibleUserId: contributor.responsibleUserId,
      taskId: contributor.taskId,
      threadId: contributor.threadId,
    })),
    createdAt: binding.createdAt,
    layout: {
      ...binding.layout,
      platform: { ...binding.layout.platform },
      targets: binding.layout.targets.map((target) => ({ ...target })),
    },
    layoutDigest: binding.layoutDigest,
    revision: binding.revision,
    state: binding.state,
    storageRef: binding.storageRef,
    updatedAt: binding.updatedAt,
    workspaceId: binding.workspaceId,
  });
}

/** Builds the fail-closed current source-audience predicate used by every binding read. */
function contributorAuthorizer(
  store: FsStore,
  context: WorkerEnvironmentOperationContext
): (contributor: WorkerStorageContributor) => boolean {
  return (contributor) =>
    contributor.workspaceId === context.workspaceId &&
    contributor.responsibleUserId === context.actor.userId &&
    isThreadIdVisible(store, context.workspaceId, contributor.threadId, context.actor.userId);
}

/** Reads one binding only after complete current audience admission. */
function requireAuthorizedBinding(
  owner: Pick<CoreDb, 'sqlite'>,
  workspaceId: string,
  storageRef: string,
  authorizeContributor: (contributor: WorkerStorageContributor) => boolean
): WorkerStorageBinding {
  const binding = getWorkerStorageBinding(owner, { storageRef });
  if (
    !binding ||
    binding.workspaceId !== workspaceId ||
    binding.state === 'purged' ||
    !binding.contributors.every(authorizeContributor)
  ) {
    throw new WorkerEnvironmentOperationError('not_found', 'Worker environment was not found.');
  }
  return binding;
}

/** Requires one currently visible target Thread without disclosing missing, foreign, or private lineage. */
function requireThread(
  store: FsStore,
  workspaceId: string,
  threadId: string,
  userId: string
): void {
  if (!isThreadIdVisible(store, workspaceId, threadId, userId)) {
    throw new WorkerEnvironmentOperationError('not_found', 'Worker environment was not found.');
  }
}

/** Rechecks deployment administration and target Workspace policy for one call. */
function requireOperationAuthority(
  coreDb: CoreDb,
  context: WorkerEnvironmentOperationContext,
  mutating: boolean
): void {
  try {
    requireCurrentDeploymentAdmin(coreDb, context.actor);
  } catch {
    throw new WorkerEnvironmentOperationError(
      'workspace_access_denied',
      'Workspace access denied.'
    );
  }
  if (
    !isWorkspaceOperationAuthorized(coreDb, context.actor, context.workspaceId, {
      authentication: 'deployment-admin',
      mutating,
      policyOperation: mutating ? 'workspace.configure' : 'workspace.read',
    })
  ) {
    throw new WorkerEnvironmentOperationError(
      'workspace_access_denied',
      'Workspace access denied.'
    );
  }
}

/** Derives one deterministic identity for a reissuable read-only host inspection. */
function readRequestId(
  operation: 'status',
  context: WorkerEnvironmentOperationContext,
  binding: WorkerStorageBinding
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'worker-environment',
        operation,
        context.actor.userId,
        context.workspaceId,
        binding.storageRef,
        binding.revision,
        binding.attachmentGeneration,
      ])
    )
    .digest('hex');
}
