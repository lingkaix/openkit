import type { HarnessResume } from '@openkit/worker-protocol';
import { z } from 'zod';
import type { WorkspaceSnapshotCursor } from '../files/workspace-snapshot-chain.js';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import {
  authorizeServerCaller,
  CORE_CALLER,
  parseStorageCaller,
} from '../storage/storage-caller.js';
import type { ApprovedStorageRefusalCode } from '../storage/storage-refusals.js';
import { nanohostTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  type AttachedWorkerGitSourceState,
  readSandboxCaptureStateOffMain,
} from './execution-turn-storage-ops.js';
import type { SchedulerWorkerStorageChoice } from './scheduler-records.js';
import {
  resolveWorkerStorageWorkSlotRef,
  type WorkerStorageBinding,
  workerStorageDefaultWorkSlotRef,
} from './worker-storage-binding-records.js';
import { readWorkerStorageBindingsByRefsOffMain } from './worker-storage-binding-storage-ops.js';

/*
 * Where the next Worker of a Thread works, and which conversation it opens again.
 *
 * A Thread keeps its conversation with one Agent in the storage where that conversation was written. A
 * later Task opens exactly that conversation, in the same storage and directory, or it does not start.
 * It never begins a new one in its place. Another Agent, and a Thread without a conversation, begin anew
 * in new storage, unless a person chooses other storage.
 */

function refuse(code: ApprovedStorageRefusalCode, check: string, stage: string): never {
  throw new StorageOperationRefusalError(code, { owner: 'Execution', check, stage });
}

function parse<T extends z.ZodType>(schema: T, payload: unknown, check: string): z.output<T> {
  const parsed = schema.safeParse(payload);
  return parsed.success ? parsed.data : refuse('invalid_request', check, 'validate');
}

const id = z.string().min(1);
const storageCaller = z.unknown().transform(parseStorageCaller);

const EarlierPlaceInputSchema = z.object({ workspaceId: id, threadId: id, caller: storageCaller });
const ConversationInputSchema = z.object({
  harnessHandleId: id,
  launchId: id,
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  caller: storageCaller,
});

/** The Agent software that wrote a conversation. Only the same one can open it again. */
export interface WorkerSoftware {
  readonly agentId: string;
  readonly adapterId: string;
  readonly runtimeFamily: string;
}

interface EarlierPlace extends WorkerSoftware {
  readonly launchId: string;
  readonly storageRef: string;
  readonly workSlotRef: string;
  /** Proves the conversation that this Worker left behind. */
  readonly digest: string;
}

const EARLIER_PLACE = `SELECT p.agent_id AS agentId, i.adapter_id AS adapterId,
    i.runtime_family AS runtimeFamily, h.launch_id AS launchId, p.storage_ref AS storageRef,
    p.work_slot_ref AS workSlotRef, h.native_handle_digest AS digest
  FROM sandbox_participants p
  JOIN harness_handles h ON h.harness_handle_id = p.harness_handle_id
  JOIN harness_instance_records i ON i.harness_instance_id = h.harness_instance_id
  WHERE p.workspace_id = ? AND p.db_generation = ? AND p.thread_id = ? AND p.storage_ref IS NOT NULL
    AND p.work_slot_ref IS NOT NULL
    AND h.native_handle_state = 'ready' AND h.native_handle_digest IS NOT NULL
  ORDER BY h.created_at DESC, h.rowid DESC LIMIT 1`;

/** A Workspace that was restored has a new generation; the storage of the old one is not its own. */
function workspaceGeneration(ctx: StorageReadContext, workspaceId: string): number {
  const row = ctx.coreTx?.get<{ readonly generation: number }>(
    'SELECT active_db_generation AS generation FROM workspace_registry WHERE workspace_id = ?',
    workspaceId
  );
  return row ? row.generation : refuse('recovery_required', 'worker-place.generation', 'load');
}

interface RestoredEarlierPlace {
  readonly storageRef: string;
  readonly workSlotRef: string;
}

/**
 * Whether an already-joined SandboxParticipant attempt may have worked in the directory.
 * Mirrors `mayHaveWorked` in execution-turn-storage-ops: `not_accepted` means the Worker never
 * received its Turn, so a failed start neither counts as earlier work nor consumes an offer.
 */
function participantMayHaveWorked(coreTx: StorageReadTx, attemptId: string): boolean {
  const attempt = coreTx.get<{ readonly disposition: string }>(
    'SELECT disposition FROM scheduler_execution_attempts WHERE attempt_id = ?',
    attemptId
  );
  return attempt ? attempt.disposition !== 'not_accepted' : true;
}

/**
 * Where the last conversation of a Thread is, and its proof. A later Worker that failed before it had
 * one changes nothing.
 */
export const workerPlaceStorageOperations = defineOwnerStorageOperations('Execution', {
  readEarlierPlace: {
    kind: 'read',
    op: 'execution.worker-place.read-earlier',
    families: ['nanohost'],
    readsCore: true,
    validateInput: (payload: unknown) =>
      parse(EarlierPlaceInputSchema, payload, 'worker-place.read-earlier'),
    bindSubject: () => 'nanohost',
    authorize: (_ctx, { caller }: z.output<typeof EarlierPlaceInputSchema>) =>
      authorizeServerCaller(caller),
    validateOutput: (value: unknown) => value as EarlierPlace | null,
    handler: (ctx, input: z.output<typeof EarlierPlaceInputSchema>): EarlierPlace | null => {
      const { workspaceId, threadId } = input;
      const generation = workspaceGeneration(ctx, workspaceId);
      return ctx.tx.get<EarlierPlace>(EARLIER_PLACE, workspaceId, generation, threadId) ?? null;
    },
  },
  readRestoredEarlierPlace: {
    kind: 'read',
    op: 'execution.worker-place.read-restored-earlier',
    families: ['workspace'],
    readsCore: true,
    readsNanoHost: 'optional',
    validateInput: (payload: unknown) =>
      parse(EarlierPlaceInputSchema, payload, 'worker-place.read-restored-earlier'),
    bindSubject: ({ workspaceId }: z.output<typeof EarlierPlaceInputSchema>) =>
      `workspace:${workspaceId}`,
    authorize: (_ctx, { caller }: z.output<typeof EarlierPlaceInputSchema>) =>
      authorizeServerCaller(caller),
    validateOutput: (value: unknown) => value as RestoredEarlierPlace | null,
    handler: (
      ctx,
      input: z.output<typeof EarlierPlaceInputSchema>
    ): RestoredEarlierPlace | null => {
      if (ctx.nanohostUnavailable || !ctx.nanohostTx || !ctx.coreTx) return null;
      const { workspaceId, threadId } = input;
      const registry = ctx.coreTx.get<{ readonly generation: number | null }>(
        'SELECT active_db_generation AS generation FROM workspace_registry WHERE workspace_id = ?',
        workspaceId
      );
      const generation = registry?.generation ?? null;
      if (generation === null || generation <= 1) return null;
      const currentGenParticipants = ctx.nanohostTx.all<{ readonly attemptId: string }>(
        `SELECT attempt_id AS attemptId
         FROM sandbox_participants
         WHERE workspace_id = ? AND db_generation = ? AND thread_id = ?`,
        workspaceId,
        generation,
        threadId
      );
      if (
        currentGenParticipants.some(({ attemptId }) =>
          participantMayHaveWorked(ctx.coreTx!, attemptId)
        )
      )
        return null;
      const priorParticipants = ctx.nanohostTx.all<{
        readonly storageRef: string;
        readonly workSlotRef: string;
        readonly attemptId: string;
      }>(
        `SELECT storage_ref AS storageRef, work_slot_ref AS workSlotRef, attempt_id AS attemptId
         FROM sandbox_participants
         WHERE workspace_id = ?
           AND db_generation < ?
           AND thread_id = ?
           AND storage_ref IS NOT NULL
           AND work_slot_ref IS NOT NULL
         ORDER BY db_generation DESC, rowid DESC`,
        workspaceId,
        generation,
        threadId
      );
      let candidate: RestoredEarlierPlace | null = null;
      for (const participant of priorParticipants) {
        if (participantMayHaveWorked(ctx.coreTx, participant.attemptId)) {
          candidate = { storageRef: participant.storageRef, workSlotRef: participant.workSlotRef };
          break;
        }
      }
      if (!candidate) return null;
      // Only search lifecycle_original_commits when this Thread actually has a prior-generation directory to offer.
      const restored = ctx.coreTx.get(
        `SELECT 1 FROM lifecycle_original_commits
         WHERE owner_module = 'Workspace'
           AND object_name = 'Workspace'
           AND edge_id = 'W1'
           AND committed_state = 'Active'
           AND json_extract(intent_json, '$.subjectId') = ?
           AND json_extract(intent_json, '$.command') = 'workspace.backup-restore'
           AND json_extract(intent_json, '$.toGeneration') = ?
         LIMIT 1`,
        workspaceId,
        generation
      );
      return restored ? candidate : null;
    },
  },
  recordConversation: {
    kind: 'write',
    op: 'execution.worker-place.record-conversation',
    families: ['nanohost'],
    validateInput: (payload: unknown) =>
      parse(ConversationInputSchema, payload, 'worker-place.record-conversation'),
    bindSubject: () => 'nanohost',
    authorize: (_ctx, { caller }: z.output<typeof ConversationInputSchema>) =>
      authorizeServerCaller(caller),
    validateOutput: (value: unknown) => value as { readonly ok: true },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx, input: z.output<typeof ConversationInputSchema>) => {
      const { harnessHandleId, launchId, digest } = input;
      const known = ctx.readTx.get<{ readonly state: string; readonly digest: string | null }>(
        `SELECT native_handle_state AS state, native_handle_digest AS digest FROM harness_handles
         WHERE harness_handle_id = ? AND launch_id = ?`,
        harnessHandleId,
        launchId
      );
      if (!known) refuse('not_found', 'worker-place.handle', 'load');
      if (known.state === 'ready' && known.digest !== digest)
        refuse('recovery_required', 'worker-place.other-conversation', 'execute');
      if (known.state !== 'ready')
        ctx.tx.run(
          `UPDATE harness_handles
           SET native_handle_state = 'ready', native_handle_digest = ?,
               native_environment_applied = 1, updated_at = ?
           WHERE harness_handle_id = ?`,
          digest,
          ctx.now,
          harnessHandleId
        );
      return { ok: true as const };
    },
  },
});

/** Reads the latest prior-generation directory of a restored Thread that has no current-generation Worker yet. */
export async function readRestoredEarlierPlaceOffMain(
  dataRoot: string,
  input: { readonly workspaceId: string; readonly threadId: string },
  signal?: AbortSignal
): Promise<RestoredEarlierPlace | null> {
  return getCoreStorageClient(dataRoot).read(
    await workspaceTarget(dataRoot, input.workspaceId, { access: 'read', signal }),
    workerPlaceStorageOperations.ops.readRestoredEarlierPlace,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
}

/** Keeps the proof of the conversation that this Worker holds. Without it no later Task may go on. */
export async function recordConversation(
  dataRoot: string,
  input: { readonly harnessHandleId: string; readonly launchId: string; readonly digest: string },
  signal?: AbortSignal
): Promise<void> {
  await getCoreStorageClient(dataRoot).write(
    nanohostTarget(dataRoot),
    workerPlaceStorageOperations.ops.recordConversation,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
}

/** What a person chose for the storage of a Task. */
export type PlaceChoice =
  | Pick<Extract<SchedulerWorkerStorageChoice, { kind: 'fresh' }>, 'kind'>
  | Omit<Extract<SchedulerWorkerStorageChoice, { kind: 'selected' }>, 'goalId' | 'taskId'>;

/** Where one Worker works. It is decided before its package is built, and reserved after that. */
export interface WorkerWorkPlace {
  /** The target of the storage revision read for this placement, or null for fresh storage. */
  readonly runtimeTargetId: string | null;
  /** Existing storage at the revision that Core read, or null for new storage. */
  readonly storage:
    | (Pick<
        Extract<PlaceChoice, { kind: 'selected' }>,
        'storageRef' | 'expectedRevision' | 'purpose' | 'adjudicatedThreadIds'
      > & { readonly reuseWorkSlotRef?: string })
    | null;
  readonly workSlotRef: string;
  /** The conversation that the Worker must open again, or null to begin one. */
  readonly resume: HarnessResume | null;
  /** The accepted files of the directory, or null when it never had any. */
  readonly cursor: WorkspaceSnapshotCursor | null;
  /** Whether an earlier Worker may have worked in this directory without a cursor. */
  readonly hadEarlierWorkers: boolean;
  /** Whether an earlier Worker in this directory used Git, had none, or could not be verified. */
  readonly earlierGitSourceState: AttachedWorkerGitSourceState;
  /** Live Sandbox binding currently holding this storage when shared reuse is permitted, else null. */
  readonly attachedSandboxBindingRef?: string | null | undefined;
}

const NEW_TASK = 'Start a new Task to work without the earlier conversation.';

function recovery(message: string): OperationError {
  return new OperationError('recovery_required', `${message} ${NEW_TASK}`, 409);
}

/** The one answer for chosen storage that is not there, is in use, or is closed to this person. */
export const chosenStorageUnavailable = () =>
  new OperationError('worker_storage_unavailable', 'Requested Worker storage is unavailable.', 409);

export const conversationStorageUnavailable = () =>
  recovery('The storage with the conversation of this Thread is not available now.');

/** The answer when an administrator fenced the Host that had the storage. Nothing brings it back. */
const conversationStorageLost = (isWorkLost: boolean) =>
  recovery(
    `The Host with the conversation of this Thread never comes back, so the conversation cannot continue.${
      isWorkLost ? ' Changes of earlier Tasks that Core did not have are lost with it.' : ''
    }`
  );

const isSame = (one: WorkerSoftware, other: WorkerSoftware) =>
  one.agentId === other.agentId &&
  one.adapterId === other.adapterId &&
  one.runtimeFamily === other.runtimeFamily;

export function summarizeEarlierWorkers(
  attached: readonly { readonly gitSourceState: AttachedWorkerGitSourceState }[]
): {
  readonly hadEarlierWorkers: boolean;
  readonly earlierGitSourceState: AttachedWorkerGitSourceState;
} {
  return {
    hadEarlierWorkers: attached.length > 0,
    earlierGitSourceState: attached.some((one) => one.gitSourceState === 'git')
      ? 'git'
      : attached.some((one) => one.gitSourceState === 'unknown')
        ? 'unknown'
        : 'none',
  };
}

/** Result of evaluating whether one caller may reuse an existing retained storage and work slot. */
export type SelectedStorageAccessResult =
  | { readonly status: 'usable'; readonly workSlotRef: string }
  | { readonly status: 'purged' }
  | { readonly status: 'other_user_work' }
  | {
      readonly status: 'storage_unavailable';
      readonly cause: 'host_fenced' | 'purge_pending' | 'busy' | 'slot_missing';
    };

/**
 * Single rule deciding whether a caller may start a Task in an explicitly selected storage.
 * Shared by Task start (`selectWorkerPlace`) and `thread.read`'s `earlierDirectory` offer.
 */
export function classifySelectedStorageAccess(
  binding: WorkerStorageBinding | null,
  input: {
    readonly threadId: string;
    readonly responsibleUserId: string;
    readonly reuseWorkSlotRef?: string | undefined;
  }
): SelectedStorageAccessResult {
  if (!binding || binding.state === 'purged') return { status: 'purged' };
  // Check contributor ownership BEFORE state so a busy state never discloses another person's activity.
  if (!binding.contributors.every((one) => one.responsibleUserId === input.responsibleUserId)) {
    return { status: 'other_user_work' };
  }
  if (binding.state !== 'idle') {
    if (binding.state === 'unknown' && binding.deleteLossReason === 'host_fenced') {
      return { status: 'storage_unavailable', cause: 'host_fenced' };
    }
    if (binding.state === 'purge-pending') {
      return { status: 'storage_unavailable', cause: 'purge_pending' };
    }
    return { status: 'storage_unavailable', cause: 'busy' };
  }
  if (
    input.reuseWorkSlotRef !== undefined &&
    !binding.contributors.some((one) => one.workSlotRef === input.reuseWorkSlotRef)
  ) {
    return { status: 'storage_unavailable', cause: 'slot_missing' };
  }
  return {
    status: 'usable',
    workSlotRef: resolveWorkerStorageWorkSlotRef(binding, input),
  };
}

/** Decides where the next Worker of a Thread works. A person may choose, but not against its conversation. */
export async function selectWorkerPlace(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly responsibleUserId: string;
    readonly software: WorkerSoftware;
    readonly choice: PlaceChoice | null;
    /** Waits for the end of the earlier Turn, and tells whether its storage may be free by then. */
    readonly mayLookAgain: () => Promise<boolean>;
    /** Returns true when this Turn may join the open Sandbox that currently holds this attached storage. */
    readonly canShareAttachedStorage?: (
      storageRef: string,
      sandboxBindingRef: string,
      runtimeTargetId: string
    ) => boolean;
  },
  signal?: AbortSignal
): Promise<WorkerWorkPlace> {
  const { workspaceId, threadId, software, choice } = input;
  const conversation = await getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    workerPlaceStorageOperations.ops.readEarlierPlace,
    { workspaceId, threadId, caller: CORE_CALLER },
    { signal }
  );
  const bindingOf = async (storageRef: string) => {
    const [found] = await readWorkerStorageBindingsByRefsOffMain(dataRoot, [storageRef], signal);
    return found?.workspaceId === workspaceId ? found : null;
  };
  const existing = async (
    binding: WorkerStorageBinding,
    workSlotRef: string,
    resume: HarnessResume | null
  ): Promise<WorkerWorkPlace> => {
    const { storageRef, revision } = binding;
    const selected = choice?.kind === 'selected' ? choice : null;
    const files = { workspaceId, storageRef, workSlot: workSlotRef };
    const hasSlot = binding.contributors.some((one) => one.workSlotRef === workSlotRef);
    const captureState = await readSandboxCaptureStateOffMain(dataRoot, files, signal);
    const { hadEarlierWorkers, earlierGitSourceState } = summarizeEarlierWorkers(
      captureState.attachedWorkers ?? []
    );
    return {
      runtimeTargetId: binding.runtimeTargetId,
      storage: {
        storageRef,
        expectedRevision: selected?.expectedRevision ?? revision,
        purpose: selected?.purpose ?? 'work',
        adjudicatedThreadIds: selected?.adjudicatedThreadIds,
        ...(hasSlot ? { reuseWorkSlotRef: workSlotRef } : {}),
      },
      workSlotRef,
      resume,
      cursor: captureState.cursor,
      hadEarlierWorkers,
      earlierGitSourceState,
    };
  };

  if (conversation && isSame(conversation, software)) {
    const { storageRef, workSlotRef, launchId, digest } = conversation;
    if (
      choice &&
      (choice.kind === 'fresh' ||
        choice.storageRef !== storageRef ||
        (choice.reuseWorkSlotRef !== undefined && choice.reuseWorkSlotRef !== workSlotRef))
    )
      throw new OperationError(
        'worker_storage_choice_conflict',
        'The conversation of this Thread is in other storage than the one that you chose. Send the Task without a choice, or start a new Task.',
        409
      );
    let binding = await bindingOf(storageRef);
    const canJoinAttached = () =>
      binding?.state === 'attached' &&
      binding.currentSandboxBindingRef !== null &&
      Boolean(
        input.canShareAttachedStorage?.(
          binding.storageRef,
          binding.currentSandboxBindingRef,
          binding.runtimeTargetId
        )
      );
    const isLost = () => binding?.state === 'unknown' && binding.deleteLossReason === 'host_fenced';
    const isInUse = () =>
      !isLost() &&
      !canJoinAttached() &&
      (binding?.state === 'attached' || binding?.state === 'unknown');
    while (isInUse() && (await input.mayLookAgain())) binding = await bindingOf(storageRef);
    if (isLost()) {
      const files = { workspaceId, storageRef, workSlot: workSlotRef };
      const { uncollected } = await readSandboxCaptureStateOffMain(dataRoot, files, signal);
      throw conversationStorageLost(uncollected.length > 0);
    }
    if (binding && canJoinAttached()) {
      return {
        ...(await existing(binding, workSlotRef, { locator: launchId, digest })),
        attachedSandboxBindingRef: binding.currentSandboxBindingRef,
      };
    }
    if (binding?.state !== 'idle') throw conversationStorageUnavailable();
    return existing(binding, workSlotRef, { locator: launchId, digest });
  }

  if (choice?.kind === 'selected') {
    const binding = await bindingOf(choice.storageRef);
    // New work in the storage of another person waits for the shared Worker environment. The answer
    // is the one for storage that is not there, so it tells nothing about the work of that person.
    const access = classifySelectedStorageAccess(binding, {
      threadId,
      responsibleUserId: input.responsibleUserId,
      reuseWorkSlotRef: choice.reuseWorkSlotRef,
    });
    if (
      access.status === 'storage_unavailable' &&
      access.cause === 'busy' &&
      binding?.state === 'attached' &&
      binding.currentSandboxBindingRef !== null &&
      (choice.expectedRevision === undefined || binding.revision === choice.expectedRevision) &&
      input.canShareAttachedStorage?.(
        binding.storageRef,
        binding.currentSandboxBindingRef,
        binding.runtimeTargetId
      ) &&
      (choice.reuseWorkSlotRef === undefined ||
        binding.contributors.some((one) => one.workSlotRef === choice.reuseWorkSlotRef))
    ) {
      return {
        ...(await existing(
          binding,
          resolveWorkerStorageWorkSlotRef(binding, { ...input, ...choice }),
          null
        )),
        attachedSandboxBindingRef: binding.currentSandboxBindingRef,
      };
    }
    if (access.status !== 'usable') throw chosenStorageUnavailable();
    return existing(binding!, access.workSlotRef, null);
  }

  // Without a conversation to go on with, only a person decides that a Worker gets earlier storage.
  const workSlotRef = workerStorageDefaultWorkSlotRef(workspaceId, threadId);
  return {
    runtimeTargetId: null,
    storage: null,
    workSlotRef,
    resume: null,
    cursor: null,
    hadEarlierWorkers: false,
    earlierGitSourceState: 'none',
  };
}
