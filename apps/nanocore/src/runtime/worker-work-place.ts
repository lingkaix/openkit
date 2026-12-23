import type { HarnessResume } from '@openkit/worker-protocol';
import { z } from 'zod';
import { OperationError } from '../operation-error.js';
import type { SchedulerWorkerStorageChoice } from '../scheduler-records.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
} from '../storage/core-write-operation-table.js';
import { readSandboxCaptureStateOffMain } from '../storage/execution-turn-storage-ops.js';
import {
  authorizeServerCaller,
  CORE_CALLER,
  parseStorageCaller,
} from '../storage/storage-caller.js';
import type { ApprovedStorageRefusalCode } from '../storage/storage-refusals.js';
import { readWorkerStorageBindingsByRefsOffMain } from '../storage/worker-storage-binding-storage-ops.js';
import { nanohostTarget } from '../storage/workspace-target.js';
import {
  resolveWorkerStorageWorkSlotRef,
  type WorkerStorageBinding,
  workerStorageDefaultWorkSlotRef,
} from './worker-storage-binding-records.js';
import type { WorkspaceSnapshotCursor } from './workspace-snapshot-chain.js';

/*
 * Where the next Worker of a Thread works, and which conversation it opens again.
 *
 * A Thread keeps its conversation with one Agent in the storage where that conversation was written. A
 * later Task opens exactly that conversation, in the same storage and directory, or it does not start.
 * It never begins a new one in its place. Another Agent, and a Thread without a conversation, begin anew.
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

const EarlierPlacesInputSchema = z.object({ workspaceId: id, threadId: id, caller: storageCaller });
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
  /** Proves the conversation that this Worker left behind, or null when none is known. */
  readonly digest: string | null;
}

interface EarlierPlaces {
  /** Where the last Worker of the Thread worked. */
  readonly last: EarlierPlace | null;
  /** The last one that left a conversation. A later Worker that failed before that changes nothing. */
  readonly conversation: EarlierPlace | null;
}

const EARLIER_PLACE = `SELECT p.agent_id AS agentId, i.adapter_id AS adapterId,
    i.runtime_family AS runtimeFamily, h.launch_id AS launchId, p.storage_ref AS storageRef,
    p.work_slot_ref AS workSlotRef, h.native_handle_digest AS digest
  FROM sandbox_participants p
  JOIN harness_handles h ON h.harness_handle_id = p.harness_handle_id
  JOIN harness_instance_records i ON i.harness_instance_id = h.harness_instance_id
  WHERE p.workspace_id = ? AND p.db_generation = ? AND p.thread_id = ? AND p.storage_ref IS NOT NULL
    AND p.work_slot_ref IS NOT NULL`;
const NEWEST_FIRST = 'ORDER BY h.created_at DESC, h.rowid DESC LIMIT 1';

/** A Workspace that was restored has a new generation; the storage of the old one is not its own. */
function workspaceGeneration(ctx: StorageReadContext, workspaceId: string): number {
  const row = ctx.coreTx?.get<{ readonly generation: number }>(
    'SELECT active_db_generation AS generation FROM workspace_registry WHERE workspace_id = ?',
    workspaceId
  );
  return row ? row.generation : refuse('recovery_required', 'worker-place.generation', 'load');
}

/** Where the Workers of a Thread worked, and the proof of the conversation that each left behind. */
export const workerPlaceStorageOperations = defineOwnerStorageOperations('Execution', {
  readEarlierPlaces: {
    kind: 'read',
    op: 'execution.worker-place.read-earlier',
    families: ['nanohost'],
    readsCore: true,
    validateInput: (payload: unknown) =>
      parse(EarlierPlacesInputSchema, payload, 'worker-place.read-earlier'),
    bindSubject: () => 'nanohost',
    authorize: (_ctx, { caller }: z.output<typeof EarlierPlacesInputSchema>) =>
      authorizeServerCaller(caller),
    validateOutput: (value: unknown) => value as EarlierPlaces,
    handler: (ctx, input: z.output<typeof EarlierPlacesInputSchema>): EarlierPlaces => {
      const { workspaceId, threadId } = input;
      const key = [workspaceId, workspaceGeneration(ctx, workspaceId), threadId] as const;
      return {
        last: ctx.tx.get<EarlierPlace>(`${EARLIER_PLACE} ${NEWEST_FIRST}`, ...key) ?? null,
        conversation:
          ctx.tx.get<EarlierPlace>(
            `${EARLIER_PLACE} AND h.native_handle_state = 'ready' ${NEWEST_FIRST}`,
            ...key
          ) ?? null,
      };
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
           SET native_handle_state = 'ready', native_handle_digest = ?, updated_at = ?
           WHERE harness_handle_id = ?`,
          digest,
          ctx.now,
          harnessHandleId
        );
      return { ok: true as const };
    },
  },
});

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
}

const NEW_TASK = 'Start a new Task to work without the earlier conversation.';

function recovery(message: string): OperationError {
  return new OperationError('recovery_required', `${message} ${NEW_TASK}`, 409);
}

const isSame = (one: WorkerSoftware, other: WorkerSoftware) =>
  one.agentId === other.agentId &&
  one.adapterId === other.adapterId &&
  one.runtimeFamily === other.runtimeFamily;

/** Decides where the next Worker of a Thread works. A person may choose, but not against its conversation. */
export async function selectWorkerPlace(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly responsibleUserId: string;
    readonly software: WorkerSoftware;
    readonly choice: PlaceChoice | null;
    /** The Host and the layout of the image that this Worker gets. */
    readonly host: Pick<WorkerStorageBinding, 'runtimeTargetId' | 'layoutDigest'> & {
      readonly receiptStoreId: string;
    };
  },
  signal?: AbortSignal
): Promise<WorkerWorkPlace> {
  const { workspaceId, threadId, software, choice, host } = input;
  const earlier = await getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    workerPlaceStorageOperations.ops.readEarlierPlaces,
    { workspaceId, threadId, caller: CORE_CALLER },
    { signal }
  );
  const bindingOf = async (storageRef: string) => {
    const [found] = await readWorkerStorageBindingsByRefsOffMain(dataRoot, [storageRef]);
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
    return {
      storage: {
        storageRef,
        expectedRevision: selected?.expectedRevision ?? revision,
        purpose: selected?.purpose ?? 'work',
        adjudicatedThreadIds: selected?.adjudicatedThreadIds,
        ...(hasSlot ? { reuseWorkSlotRef: workSlotRef } : {}),
      },
      workSlotRef,
      resume,
      cursor: (await readSandboxCaptureStateOffMain(dataRoot, files, signal)).cursor,
    };
  };

  const { conversation, last } = earlier;
  if (conversation?.digest && isSame(conversation, software)) {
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
    const binding = await bindingOf(storageRef);
    if (binding?.state !== 'idle')
      throw recovery('The storage with the conversation of this Thread is not available now.');
    return existing(binding, workSlotRef, { locator: launchId, digest });
  }

  if (choice?.kind === 'selected') {
    const binding = await bindingOf(choice.storageRef);
    if (binding?.state !== 'idle')
      throw new OperationError(
        'worker_storage_unavailable',
        'Requested Worker storage is unavailable.',
        409
      );
    return existing(
      binding,
      resolveWorkerStorageWorkSlotRef(binding, { ...input, ...choice }),
      null
    );
  }

  // The files of a Worker that ended before it had a conversation are still the files of this Thread.
  if (!choice && last && isSame(last, software)) {
    const binding = await bindingOf(last.storageRef);
    if (
      binding?.state === 'idle' &&
      binding.runtimeTargetId === host.runtimeTargetId &&
      binding.layoutDigest === host.layoutDigest &&
      (!binding.hostStoreId || binding.hostStoreId === host.receiptStoreId)
    )
      return existing(binding, last.workSlotRef, null);
  }
  const workSlotRef = workerStorageDefaultWorkSlotRef(workspaceId, threadId);
  return { storage: null, workSlotRef, resume: null, cursor: null };
}
