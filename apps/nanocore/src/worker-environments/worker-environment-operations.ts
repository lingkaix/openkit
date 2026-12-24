import { createHash } from 'node:crypto';
import {
  type GetWorkerEnvironmentStatusResponse,
  GetWorkerEnvironmentStatusResponseSchema,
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
import { ZodError } from 'zod';
import type { Actor } from '../auth/identity.js';
import {
  isWorkspaceOperationAuthorized,
  requireCurrentDeploymentAdmin,
} from '../auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { type OperationAdmissionOwner, workspaceAuthority } from '../operation-admission.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { readNanoHostRuntimeTargetOffMain } from '../runtime/nanohost-runtime-target-records.js';
import type {
  VolumeErasureProof,
  WorkerEnvironmentRuntimeEffects,
} from '../runtime/worker-environment-runtime-effects.js';
import {
  type WorkerStorageBinding,
  WorkerStorageBindingError,
  type WorkerStorageContributor,
} from '../runtime/worker-storage-bindings.js';
import { attachmentsOnHost } from '../runtime/worker-storage-reuse.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  type AbsoluteMonotonicDeadline,
  deadlineFromTimeoutMs,
  hasRemainingTime,
} from '../storage/core-write-time.js';
import { listWorkspaceSchedulerAdmissionsOffMain } from '../storage/scheduler-storage-ops.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import {
  findWorkerStoragePurgeCommitOffMain,
  listWorkerStorageBindingsOffMain,
  mutateWorkerStorageBindingOffMain,
  readWorkerStorageBindingOffMain,
  selectWorkerStorageBindingOffMain,
} from '../storage/worker-storage-binding-storage-ops.js';
import {
  checkWorkerEnvironmentPurgeReceiptOffMain,
  type PurgeResult,
  PurgeResultSchema,
  readWorkerEnvironmentAudienceAndWorkOffMain,
  recordWorkerEnvironmentPurgeReceiptOffMain,
} from './worker-environment-storage-ops.js';

/** Current user and target Workspace supplied to one in-process environment operation. */
export interface WorkerEnvironmentOperationContext {
  /** Authenticated user whose current administration and audience authority is rechecked. */
  readonly actor: Actor;
  /** Admitted storage caller passed into off-Main Workspace operations. */
  readonly caller: StorageCaller;
  /** Exact target Workspace. */
  readonly workspaceId: string;
  /** Optional request cancellation signal. */
  readonly signal?: AbortSignal | undefined;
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
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'WorkerEnvironmentOperationError';
  }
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

/** Dependencies for the off-Main Worker environment operation owner. */
export interface CreateWorkerEnvironmentOperationsInput {
  /** Data root owning Core, NanoHost, and Workspace databases. */
  readonly dataRoot: string;
  /** Core admission owner used for off-Main authority rechecks. */
  readonly admission: OperationAdmissionOwner;
  /** Existing host effect adapter. */
  readonly runtimeEffects: WorkerEnvironmentRuntimeEffects;
  /** Optional hook to arm monotonic V8 expiry settlement right when V5 commits. */
  readonly onPurgePending?: (input: {
    readonly storageRef: string;
    readonly deleteDeadlineAt: string;
  }) => void;
}

/** Creates the shared bounded off-Main Worker environment operation owner. */
export function createWorkerEnvironmentOperations(
  dependencies: CreateWorkerEnvironmentOperationsInput
): WorkerEnvironmentOperations {
  const { dataRoot, admission, runtimeEffects, onPurgePending } = dependencies;
  const activePurges = new Set<string>();
  const monotonicPurgeDeadlines = new Map<string, AbsoluteMonotonicDeadline>();

  function recordMonotonicPurgeDeadline(binding: WorkerStorageBinding): void {
    if (!binding.deleteDeadlineAt) return;
    const deadlineMs = Date.parse(binding.deleteDeadlineAt);
    const updatedMs = Date.parse(binding.updatedAt);
    if (!Number.isFinite(deadlineMs)) return;
    const budgetMs = Number.isFinite(updatedMs)
      ? Math.max(0, deadlineMs - updatedMs)
      : Math.max(0, deadlineMs - Date.now());
    monotonicPurgeDeadlines.set(binding.storageRef, deadlineFromTimeoutMs(budgetMs));
    if (monotonicPurgeDeadlines.size > 256) {
      const oldest = monotonicPurgeDeadlines.keys().next().value;
      if (oldest !== undefined) monotonicPurgeDeadlines.delete(oldest);
    }
  }

  function isPurgeDeadlineExpired(binding: WorkerStorageBinding): boolean {
    const monotonic = monotonicPurgeDeadlines.get(binding.storageRef);
    if (monotonic && !hasRemainingTime(monotonic)) return true;
    const deadlineMs = binding.deleteDeadlineAt ? Date.parse(binding.deleteDeadlineAt) : Number.NaN;
    return Number.isFinite(deadlineMs) && deadlineMs <= Date.now();
  }

  async function requireOperationAuthority(
    context: WorkerEnvironmentOperationContext,
    mutating: boolean
  ): Promise<void> {
    await withWorkerWorkspaceMembership(
      admission,
      {
        ...workspaceAuthority(admission, context.actor),
        mode: 'workspace',
        workspaceId: context.workspaceId,
      },
      () => {
        try {
          requireCurrentDeploymentAdmin(admission, context.actor);
        } catch (cause) {
          throw new WorkerEnvironmentOperationError(
            WORKSPACE_ACCESS_DENIED.code,
            WORKSPACE_ACCESS_DENIED.message,
            { cause }
          );
        }
        if (
          !isWorkspaceOperationAuthorized(admission, context.actor, context.workspaceId, {
            authentication: 'deployment-admin',
            mutating,
            policyOperation: mutating ? 'workspace.configure' : 'workspace.read',
          })
        ) {
          throw new WorkerEnvironmentOperationError(
            WORKSPACE_ACCESS_DENIED.code,
            WORKSPACE_ACCESS_DENIED.message
          );
        }
      }
    );
  }

  async function visibleThreadsFor(
    context: WorkerEnvironmentOperationContext,
    threadIds: readonly string[],
    turnIds: readonly string[] = []
  ): Promise<{ readonly visible: ReadonlySet<string>; readonly hasNonterminalTurn: boolean }> {
    const result = await readWorkerEnvironmentAudienceAndWorkOffMain(dataRoot, {
      workspaceId: context.workspaceId,
      caller: context.caller,
      threadIds,
      turnIds,
      signal: context.signal,
    });
    return {
      visible: new Set(result.visibleThreadIds),
      hasNonterminalTurn: result.hasNonterminalTurn,
    };
  }

  /**
   * Whether the caller may read the work that used a storage. The storage belongs to its Workspace:
   * who worked in it is a fact about it, and gives no right to it.
   */
  function contributorIsVisible(
    context: WorkerEnvironmentOperationContext,
    visible: ReadonlySet<string>
  ): (contributor: WorkerStorageContributor) => boolean {
    return (contributor) =>
      contributor.workspaceId === context.workspaceId && visible.has(contributor.threadId);
  }

  async function readAuthorizedBinding(
    context: WorkerEnvironmentOperationContext,
    storageRef: string,
    mutating: boolean
  ): Promise<WorkerStorageBinding> {
    await requireOperationAuthority(context, mutating);
    const binding = await readWorkerStorageBindingOffMain(dataRoot, storageRef);
    await requireOperationAuthority(context, mutating);
    if (!binding || binding.workspaceId !== context.workspaceId || binding.state === 'purged') {
      throw new WorkerEnvironmentOperationError('not_found', 'Worker environment was not found.');
    }
    const { visible } = await visibleThreadsFor(
      context,
      binding.contributors.map((contributor) => contributor.threadId)
    );
    if (!binding.contributors.every(contributorIsVisible(context, visible))) {
      throw new WorkerEnvironmentOperationError('not_found', 'Worker environment was not found.');
    }
    return binding;
  }

  async function hasSurvivingWork(
    context: WorkerEnvironmentOperationContext,
    binding: WorkerStorageBinding
  ): Promise<boolean> {
    try {
      const entries = await listWorkspaceSchedulerAdmissionsOffMain(dataRoot, {
        workspaceId: binding.workspaceId,
        statuses: ['queued', 'denied', 'admitted'],
      });
      const matching = entries.filter(
        (entry) =>
          entry.workerStorageChoice?.kind === 'selected' &&
          entry.workerStorageChoice.storageRef === binding.storageRef
      );
      if (matching.length === 0) return false;
      if (matching.some((entry) => entry.status !== 'admitted')) return true;
      const { hasNonterminalTurn } = await visibleThreadsFor(
        context,
        [],
        matching.map((entry) => entry.turnId)
      );
      return hasNonterminalTurn;
    } catch (error) {
      throw purgeDecisionError(error);
    }
  }

  return {
    async list(context, input) {
      await requireOperationAuthority(context, false);
      const allBindings = await listWorkerStorageBindingsOffMain(dataRoot, context.workspaceId);
      await requireOperationAuthority(context, false);
      const threadIds = allBindings.flatMap((binding) =>
        binding.contributors.map((contributor) => contributor.threadId)
      );
      const { visible } =
        threadIds.length > 0
          ? await visibleThreadsFor(context, threadIds)
          : { visible: new Set<string>() };
      const items = allBindings.filter((binding) =>
        binding.contributors.every(contributorIsVisible(context, visible))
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
      await requireOperationAuthority(context, false);
      const initialThreads = await visibleThreadsFor(context, [input.threadId]);
      if (!initialThreads.visible.has(input.threadId)) {
        throw new WorkerEnvironmentOperationError('not_found', 'Worker environment was not found.');
      }
      const selected = await selectWorkerStorageBindingOffMain(dataRoot, {
        ...(input.adjudicatedThreadIds !== undefined
          ? { adjudicatedThreadIds: input.adjudicatedThreadIds }
          : {}),
        expectedRevision: input.expectedRevision,
        goalId: input.goalId,
        purpose: input.purpose,
        responsibleUserId: context.actor.userId,
        storageRef: input.storageRef,
        taskId: input.taskId,
        threadId: input.threadId,
        workspaceId: context.workspaceId,
      });
      await requireOperationAuthority(context, false);
      if (!selected) {
        throw new WorkerEnvironmentOperationError('not_found', 'Worker environment was not found.');
      }
      const { visible } = await visibleThreadsFor(context, [
        input.threadId,
        ...selected.binding.contributors.map((contributor) => contributor.threadId),
      ]);
      if (
        !visible.has(input.threadId) ||
        !selected.binding.contributors.every(contributorIsVisible(context, visible)) ||
        // New work in the storage of another person waits for the shared Worker environment.
        selected.binding.contributors.some(
          ({ responsibleUserId }) => responsibleUserId !== context.actor.userId
        )
      ) {
        throw new WorkerEnvironmentOperationError('not_found', 'Worker environment was not found.');
      }
      if (selected.binding.layoutDigest !== input.layoutDigest) {
        throw new WorkerEnvironmentOperationError(
          'invalid_request',
          'Worker environment layout does not match the requested layout.'
        );
      }
      if (selected.refusal) {
        throw new WorkerStorageBindingError(selected.refusal.code, selected.refusal.message);
      }
      return SelectWorkerEnvironmentResponseSchema.parse({
        selected: projectBinding(selected.binding),
      });
    },

    async status(context, input) {
      const storageRef = input.storageRef;
      const readCurrentBinding = () => readAuthorizedBinding(context, storageRef, false);
      const binding = await readCurrentBinding();
      const authorize = async () => {
        try {
          const current = await readCurrentBinding();
          return (
            current.storageRef === binding.storageRef &&
            current.revision === binding.revision &&
            current.attachmentGeneration === binding.attachmentGeneration &&
            current.scopeDigest === binding.scopeDigest &&
            current.layoutDigest === binding.layoutDigest
          );
        } catch {
          return false;
        }
      };
      const [newest, earlier] = attachmentsOnHost(binding);
      const ask = (attachment = newest) => {
        const asked = { ...binding, ...attachment };
        const commandRequestId = readRequestId('status', context, asked);
        return runtimeEffects.inspectStorage({ authorize, binding: asked, commandRequestId });
      };
      let storage = await ask();
      if (storage.state === 'conflicted' && earlier) storage = await ask(earlier);
      if ((await readCurrentBinding()).revision !== binding.revision) {
        throw new WorkerEnvironmentOperationError(
          'revision_conflict',
          'Worker environment changed during inspection.'
        );
      }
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
      await requireOperationAuthority(context, true);
      const semanticInput: Readonly<Record<string, unknown>> = { ...input };
      const replayed = await checkWorkerEnvironmentPurgeReceiptOffMain(dataRoot, {
        workspaceId: context.workspaceId,
        caller: context.caller,
        storageRef: input.storageRef,
        requestId: input.requestId,
        semanticInput,
        signal: context.signal,
      });
      if (replayed) {
        const binding = await readWorkerStorageBindingOffMain(dataRoot, replayed.storageRef);
        await requireOperationAuthority(context, true);
        if (!binding || binding.workspaceId !== context.workspaceId) {
          throw new WorkerEnvironmentOperationError(
            'unavailable',
            'Worker environment purge receipt is incomplete.'
          );
        }
        // The request keeps the answer that it got, whatever became of the environment since. Whether
        // the caller may read who used it is decided now.
        const { outcome, ...then } = replayed.purgeResult;
        if (then.state !== 'purged') {
          const { visible } = await visibleThreadsFor(
            context,
            binding.contributors.map((contributor) => contributor.threadId)
          );
          if (!binding.contributors.every(contributorIsVisible(context, visible))) {
            throw new WorkerEnvironmentOperationError(
              'not_found',
              'Worker environment was not found.'
            );
          }
        }
        return purgeResponse(input.requestId, { ...binding, ...then }, outcome);
      }

      // A-PRT-106: If this requestId already mutated Volume state (V5/V6/V7/V8) in nanohost.sqlite
      // before its Workspace receipt was recorded, fail closed with recovery_required instead of
      // inferring ordinary not_found or issuing a second Host mutation / replacement receipt.
      const priorVolumeCommit = await findWorkerStoragePurgeCommitOffMain(dataRoot, {
        storageRef: input.storageRef,
        requestId: input.requestId,
      });
      if (
        priorVolumeCommit.binding &&
        priorVolumeCommit.binding.workspaceId === context.workspaceId &&
        (priorVolumeCommit.matchedByBindingDeleteRequest ||
          priorVolumeCommit.matchedCommit !== null)
      ) {
        await requireOperationAuthority(context, true);
        if (priorVolumeCommit.binding.contributors.length > 0) {
          const { visible } = await visibleThreadsFor(
            context,
            priorVolumeCommit.binding.contributors.map((contributor) => contributor.threadId)
          );
          if (
            !priorVolumeCommit.binding.contributors.every(contributorIsVisible(context, visible))
          ) {
            throw new WorkerEnvironmentOperationError(
              'not_found',
              'Worker environment was not found.'
            );
          }
        }
        throw new WorkerEnvironmentOperationError(
          'recovery_required',
          'Worker environment purge mutated Volume state before recording its Workspace receipt.'
        );
      }

      const { storageRef } = input;
      if (activePurges.has(storageRef)) {
        throw new WorkerEnvironmentOperationError(
          'candidate_conflict',
          'Another purge decision is active for this Worker environment.'
        );
      }
      activePurges.add(storageRef);
      try {
        const readCurrent = async () => {
          try {
            return await readAuthorizedBinding(context, storageRef, true);
          } catch (error) {
            throw purgeDecisionError(error);
          }
        };
        const binding = await readCurrent();
        if (binding.revision !== input.expectedRevision) throw purgeRevisionConflict();
        try {
          projectBinding(binding);
        } catch (error) {
          if (!(error instanceof ZodError)) throw error;
          throw new WorkerEnvironmentOperationError(
            'unavailable',
            'The complete Worker environment summary cannot be represented safely.',
            { cause: error }
          );
        }

        const inspectOnly = binding.state === 'purge-pending';
        let refusal: WorkerEnvironmentOperationError | WorkerStorageBindingError | undefined;
        let pending: WorkerStorageBinding;
        if (inspectOnly) {
          pending = binding;
        } else {
          if (
            binding.state !== 'idle' ||
            binding.currentSandboxBindingRef !== null ||
            binding.reservationLaunchId !== null ||
            binding.currentThreadId !== null ||
            binding.currentWorkSlotRef !== null ||
            (await hasSurvivingWork(context, binding))
          ) {
            throw new WorkerStorageBindingError(
              'purge_blocked',
              'Worker storage still has an attachment or surviving reference.'
            );
          }
          try {
            pending = await mutateWorkerStorageBindingOffMain(dataRoot, {
              kind: 'purge-pending',
              storageRef,
              expectedRevision: binding.revision,
              deleteRequestId: input.requestId,
            });
          } catch (error) {
            if (
              error instanceof WorkerEnvironmentOperationError ||
              error instanceof WorkerStorageBindingError ||
              (error instanceof ControlStoreWorkerError &&
                (error.commit === 'unknown' ||
                  !['busy', 'owner-recovery-required', 'unavailable'].includes(error.code)))
            ) {
              throw error;
            }
            throw new WorkerEnvironmentOperationError(
              'unavailable',
              'Worker environment purge deciding storage is unavailable.',
              { cause: error }
            );
          }
        }

        // Never-materialized storage already completed V6 directly in the Volume owner.
        if (!inspectOnly && pending.state === 'purged') {
          await recordWorkerEnvironmentPurgeReceiptOffMain(dataRoot, {
            workspaceId: context.workspaceId,
            caller: context.caller,
            storageRef,
            requestId: input.requestId,
            purgeResult: purgeResultOf(pending, 'purged'),
            semanticInput,
            signal: context.signal,
          });
          await requireOperationAuthority(context, true);
          return purgeResponse(input.requestId, pending, 'purged');
        }
        if (pending.state !== 'purge-pending') {
          throw purgeRevisionConflict();
        }
        if (!inspectOnly) {
          recordMonotonicPurgeDeadline(pending);
        }
        if (pending.deleteDeadlineAt) {
          onPurgePending?.({ storageRef, deleteDeadlineAt: pending.deleteDeadlineAt });
        }

        const readPinnedHostTarget = async () => {
          const target = await readNanoHostRuntimeTargetOffMain(dataRoot, pending.runtimeTargetId, {
            signal: context.signal,
          });
          if (
            !pending.hostStoreId ||
            !target ||
            target.fenced ||
            !target.ready ||
            !target.predecessorFenced ||
            !target.physicalEpoch ||
            target.targetId !== pending.runtimeTargetId ||
            target.deploymentId !== pending.deploymentId ||
            target.receiptStoreId !== pending.hostStoreId
          ) {
            return { pinned: null, hostFenced: Boolean(target?.fenced) };
          }
          return {
            pinned: {
              physicalEpoch: target.physicalEpoch,
              receiptStoreId: pending.hostStoreId,
              volumeTarget: {
                targetId: target.targetId,
                identityId: target.identityId,
                deploymentId: target.deploymentId,
                connectionGeneration: target.connectionGeneration,
                physicalEpoch: target.physicalEpoch,
                hostStoreId: pending.hostStoreId,
              },
            },
            hostFenced: false,
          };
        };

        const authorizeCallerAndBinding = async (): Promise<boolean> => {
          if (refusal) return false;
          try {
            const current = await readCurrent();
            if (
              current.state !== 'purge-pending' ||
              current.revision !== pending.revision ||
              current.attachmentGeneration !== pending.attachmentGeneration ||
              current.runtimeTargetId !== pending.runtimeTargetId ||
              current.deploymentId !== pending.deploymentId ||
              current.hostStoreId !== pending.hostStoreId ||
              current.scopeDigest !== pending.scopeDigest ||
              current.layoutDigest !== pending.layoutDigest
            ) {
              throw purgeRevisionConflict();
            }
            if (
              current.currentSandboxBindingRef !== null ||
              current.reservationLaunchId !== null ||
              current.currentThreadId !== null ||
              current.currentWorkSlotRef !== null ||
              (await hasSurvivingWork(context, current))
            ) {
              throw new WorkerStorageBindingError(
                'purge_blocked',
                'Worker storage still has an attachment or surviving reference.'
              );
            }
            return true;
          } catch (error) {
            refusal = purgeDecisionError(error);
            return false;
          }
        };

        if (!(await authorizeCallerAndBinding())) throw refusal;
        const { pinned: pinnedTarget, hostFenced } = await readPinnedHostTarget();
        const authorizeHostEffect = async (): Promise<boolean> => {
          if (!pinnedTarget) return false;
          if (!(await authorizeCallerAndBinding())) return false;
          try {
            const currentHost = await readNanoHostRuntimeTargetOffMain(
              dataRoot,
              pending.runtimeTargetId,
              { signal: context.signal }
            );
            return Boolean(
              currentHost &&
                !currentHost.fenced &&
                currentHost.ready &&
                currentHost.predecessorFenced &&
                currentHost.targetId === pinnedTarget.volumeTarget.targetId &&
                currentHost.deploymentId === pinnedTarget.volumeTarget.deploymentId &&
                currentHost.connectionGeneration ===
                  pinnedTarget.volumeTarget.connectionGeneration &&
                currentHost.physicalEpoch === pinnedTarget.physicalEpoch &&
                currentHost.receiptStoreId === pinnedTarget.receiptStoreId
            );
          } catch {
            return false;
          }
        };

        const deleteDeadlineMs = pending.deleteDeadlineAt
          ? Date.parse(pending.deleteDeadlineAt)
          : Number.NaN;
        let outcome: 'purged' | 'retained' | 'unknown';
        let verifiedErasureProof: VolumeErasureProof | null = null;
        if (!pinnedTarget) {
          outcome = 'unknown';
        } else {
          if (!(await authorizeHostEffect())) {
            if (refusal) throw refusal;
            outcome = 'unknown';
          } else {
            try {
              const effect = {
                authorize: authorizeHostEffect,
                binding: pending,
                commandRequestId: inspectOnly
                  ? input.requestId
                  : (pending.deleteRequestId ?? input.requestId),
                volumeTarget: pinnedTarget.volumeTarget,
                ...(Number.isFinite(deleteDeadlineMs) ? { deadline: deleteDeadlineMs } : {}),
                ...(context.signal ? { signal: context.signal } : {}),
              };
              if (inspectOnly) {
                const priorPurge =
                  pending.deleteRequestId && runtimeEffects.lookupPurgeReceipt
                    ? await runtimeEffects.lookupPurgeReceipt({
                        binding: pending,
                        deleteRequestId: pending.deleteRequestId,
                        volumeTarget: pinnedTarget.volumeTarget,
                      })
                    : null;
                if (
                  priorPurge &&
                  priorPurge.state === 'purged' &&
                  priorPurge.storageRef === storageRef &&
                  matchesVolumeErasureProof(pending, pinnedTarget, priorPurge.erasureProof) &&
                  isTimelyVolumeErasureProof(pending, priorPurge.erasureProof)
                ) {
                  outcome = 'purged';
                  verifiedErasureProof = priorPurge.erasureProof;
                } else if (isPurgeDeadlineExpired(pending) || hostFenced) {
                  // Original delete deadline expired without timely pre-deadline proof: settle V8 (Lost).
                  outcome = 'unknown';
                  verifiedErasureProof = null;
                } else {
                  const inspection = await runtimeEffects.inspectStorage(effect);
                  const classified = classifyPendingPurgeInspection(
                    pending,
                    inspection,
                    pinnedTarget
                  );
                  outcome = classified.outcome;
                  verifiedErasureProof = classified.erasureProof;
                }
              } else if (isPurgeDeadlineExpired(pending) || hostFenced) {
                outcome = 'unknown';
                verifiedErasureProof = null;
              } else {
                const result = await runtimeEffects.purgeStorage(effect);
                if (result.storageRef !== storageRef) {
                  outcome = 'unknown';
                } else if (
                  result.state === 'purged' &&
                  matchesVolumeErasureProof(pending, pinnedTarget, result.erasureProof) &&
                  isTimelyVolumeErasureProof(pending, result.erasureProof)
                ) {
                  outcome = 'purged';
                  verifiedErasureProof = result.erasureProof;
                } else if (result.state === 'retained') {
                  outcome = 'retained';
                } else {
                  outcome = 'unknown';
                }
              }
            } catch {
              outcome = 'unknown';
              verifiedErasureProof = null;
            }
          }
        }
        const commitContext: WorkerEnvironmentOperationContext = context.signal?.aborted
          ? { actor: context.actor, caller: context.caller, workspaceId: context.workspaceId }
          : context;
        const settle = async (): Promise<{
          readonly settled: WorkerStorageBinding;
          readonly responseOutcome: PurgeResult['outcome'];
        }> => {
          const readCurrentForCommit = async () => {
            try {
              return await readAuthorizedBinding(commitContext, storageRef, true);
            } catch (error) {
              if (
                error instanceof WorkerEnvironmentOperationError ||
                error instanceof WorkerStorageBindingError
              ) {
                throw error;
              }
              throw new WorkerEnvironmentOperationError(
                'unavailable',
                'Worker environment purge deciding storage is unavailable.',
                { cause: error }
              );
            }
          };
          if (context.signal?.aborted) {
            const current = await readCurrentForCommit();
            if (
              current.state !== 'purge-pending' ||
              current.revision !== pending.revision ||
              current.attachmentGeneration !== pending.attachmentGeneration ||
              current.runtimeTargetId !== pending.runtimeTargetId ||
              current.deploymentId !== pending.deploymentId ||
              current.hostStoreId !== pending.hostStoreId ||
              current.scopeDigest !== pending.scopeDigest ||
              current.layoutDigest !== pending.layoutDigest
            ) {
              throw purgeRevisionConflict();
            }
          } else if (!(await authorizeCallerAndBinding())) {
            throw refusal;
          }

          const v8DeadlineExpired = isPurgeDeadlineExpired(pending);
          const hasTimelyProof =
            outcome === 'purged' &&
            verifiedErasureProof !== null &&
            pinnedTarget !== null &&
            isTimelyVolumeErasureProof(pending, verifiedErasureProof);
          if (hasTimelyProof || v8DeadlineExpired || hostFenced) {
            const responseOutcome = hasTimelyProof ? 'purged' : 'unknown';
            try {
              const settled = await mutateWorkerStorageBindingOffMain(dataRoot, {
                kind: 'purge-settle',
                storageRef,
                expectedRevision: pending.revision,
                outcome: responseOutcome,
                settlementRequestId: input.requestId,
                deleteRequestId: pending.deleteRequestId ?? input.requestId,
                ...(responseOutcome === 'purged' && verifiedErasureProof
                  ? {
                      erasureProof: verifiedErasureProof,
                      physicalEpoch: verifiedErasureProof.physicalEpoch,
                      receiptStoreId: verifiedErasureProof.receiptStoreId,
                    }
                  : {}),
              });
              return { settled, responseOutcome };
            } catch (error) {
              if (
                error instanceof WorkerEnvironmentOperationError ||
                error instanceof WorkerStorageBindingError ||
                (error instanceof ControlStoreWorkerError &&
                  (error.commit === 'unknown' ||
                    !['busy', 'owner-recovery-required', 'unavailable'].includes(error.code)))
              ) {
                throw error;
              }
              throw new WorkerEnvironmentOperationError(
                'unavailable',
                'Worker environment purge deciding storage is unavailable.',
                { cause: error }
              );
            }
          }
          return { settled: pending, responseOutcome: outcome };
        };
        // Core also records the end by itself, as soon as the proof of the Host arrives or the time is
        // up. The request then answers with that end.
        const readRecordedEnd = async () => {
          const settled = await readWorkerStorageBindingOffMain(dataRoot, storageRef);
          if (
            !settled ||
            settled.deleteRequestId !== pending.deleteRequestId ||
            (settled.state !== 'purged' && settled.state !== 'unknown')
          ) {
            return null;
          }
          await requireOperationAuthority(commitContext, true);
          return { settled, responseOutcome: settled.state };
        };
        const { settled, responseOutcome } = await settle().catch(async (error: unknown) => {
          const recorded = await readRecordedEnd();
          if (!recorded) throw error;
          return recorded;
        });
        if (settled.state !== 'purge-pending') monotonicPurgeDeadlines.delete(storageRef);

        const response = purgeResponse(input.requestId, settled, responseOutcome);
        await recordWorkerEnvironmentPurgeReceiptOffMain(dataRoot, {
          workspaceId: commitContext.workspaceId,
          caller: commitContext.caller,
          storageRef,
          requestId: input.requestId,
          purgeResult: purgeResultOf(settled, responseOutcome),
          semanticInput,
          signal: commitContext.signal,
        });
        await requireOperationAuthority(commitContext, true);
        if (response.environment !== null) {
          await readAuthorizedBinding(commitContext, response.storageRef, true);
        }
        return response;
      } finally {
        activePurges.delete(storageRef);
      }
    },
  };
}

function purgeDecisionError(
  error?: unknown
): WorkerEnvironmentOperationError | WorkerStorageBindingError {
  if (
    error instanceof WorkerEnvironmentOperationError ||
    error instanceof WorkerStorageBindingError
  ) {
    return error;
  }
  return new WorkerEnvironmentOperationError(
    'unavailable',
    'Worker environment purge deciding storage is unavailable.',
    error instanceof Error ? { cause: error } : undefined
  );
}

function purgeRevisionConflict(): WorkerEnvironmentOperationError {
  return new WorkerEnvironmentOperationError(
    'revision_conflict',
    'Worker environment revision changed.'
  );
}

function matchesVolumeErasureProof(
  pending: WorkerStorageBinding,
  pinnedTarget: { readonly physicalEpoch: string; readonly receiptStoreId: string },
  proof: VolumeErasureProof | null | undefined
): proof is VolumeErasureProof {
  return Boolean(
    proof &&
      (proof.kind === 'storage_purge_ack' || proof.kind === 'erasure_tombstone') &&
      proof.storageRef === pending.storageRef &&
      proof.attachmentGeneration === pending.attachmentGeneration &&
      pending.deleteRequestId !== null &&
      proof.deleteRequestId === pending.deleteRequestId &&
      proof.physicalEpoch === pinnedTarget.physicalEpoch &&
      pending.hostStoreId !== null &&
      proof.receiptStoreId === pending.hostStoreId &&
      proof.receiptStoreId === pinnedTarget.receiptStoreId &&
      typeof proof.observedAt === 'string' &&
      Number.isFinite(Date.parse(proof.observedAt))
  );
}

function isTimelyVolumeErasureProof(
  pending: WorkerStorageBinding,
  proof: VolumeErasureProof | null | undefined
): proof is VolumeErasureProof {
  if (!proof || !pending.deleteDeadlineAt) return false;
  const deadlineMs = Date.parse(pending.deleteDeadlineAt);
  const observedMs = Date.parse(proof.observedAt);
  return Number.isFinite(deadlineMs) && Number.isFinite(observedMs) && observedMs <= deadlineMs;
}

function classifyPendingPurgeInspection(
  pending: WorkerStorageBinding,
  inspection: Awaited<ReturnType<WorkerEnvironmentRuntimeEffects['inspectStorage']>>,
  pinnedTarget: { readonly physicalEpoch: string; readonly receiptStoreId: string }
): {
  readonly outcome: 'purged' | 'retained' | 'unknown';
  readonly erasureProof: VolumeErasureProof | null;
} {
  if (inspection.storageRef !== pending.storageRef) {
    return { outcome: 'unknown', erasureProof: null };
  }
  if (
    inspection.state === 'missing' &&
    inspection.attachment === null &&
    (inspection.scopeDigest === null || inspection.scopeDigest === pending.scopeDigest) &&
    (inspection.layoutDigest === null || inspection.layoutDigest === pending.layoutDigest)
  ) {
    // V7 requires an original authenticated erasure acknowledgement or verified tombstone matched
    // to exact Volume, generation, delete intent, Epoch, and pinned Host store before expiry.
    if (
      matchesVolumeErasureProof(pending, pinnedTarget, inspection.erasureProof) &&
      isTimelyVolumeErasureProof(pending, inspection.erasureProof)
    ) {
      return { outcome: 'purged', erasureProof: inspection.erasureProof };
    }
    return { outcome: 'unknown', erasureProof: null };
  }
  if (
    inspection.state !== 'available' ||
    inspection.attachment !== null ||
    inspection.scopeDigest !== pending.scopeDigest ||
    inspection.layoutDigest !== pending.layoutDigest
  ) {
    return { outcome: 'unknown', erasureProof: null };
  }
  if (inspection.targets.length !== pending.targets.length) {
    return { outcome: 'unknown', erasureProof: null };
  }
  const expectedTargets = new Map(
    pending.targets.map((target) => [target.target, target] as const)
  );
  const seenTargets = new Set<string>();
  const seenVolumes = new Set<string>();
  for (const actual of inspection.targets) {
    if (seenTargets.has(actual.target) || seenVolumes.has(actual.volumeRef)) {
      return { outcome: 'unknown', erasureProof: null };
    }
    const expected = expectedTargets.get(actual.target);
    if (
      !expected ||
      expected.volumeRef !== actual.volumeRef ||
      expected.initialized !== actual.initialized
    ) {
      return { outcome: 'unknown', erasureProof: null };
    }
    seenTargets.add(actual.target);
    seenVolumes.add(actual.volumeRef);
  }
  return seenTargets.size === expectedTargets.size
    ? { outcome: 'retained', erasureProof: null }
    : { outcome: 'unknown', erasureProof: null };
}

/** What a deletion request decided, with the state in which it left the environment. */
const purgeResultOf = (
  { state, revision, updatedAt }: WorkerStorageBinding,
  outcome: PurgeResult['outcome']
): PurgeResult => PurgeResultSchema.parse({ outcome, state, revision, updatedAt });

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
