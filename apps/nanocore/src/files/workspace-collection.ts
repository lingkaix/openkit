import { basename, dirname } from 'node:path';
import {
  logRedactedErrorCause,
  readOperatorCauseField,
  registerOperatorCauseProjector,
} from '@openkit/protocol/operator-cause-log';
import { removePrivateTree } from '@openkit/storage';
import type { HostTransferObjectSpec } from '@openkit/worker-protocol';
import type { z } from 'zod';
import type { StoredNanoHostDesiredObject } from '../hosts/nanohost-desired-objects-codecs.js';
import {
  type NanoHostObjectExchange,
  projectTransferSucceededResult,
} from '../hosts/nanohost-object-exchange.js';
import { executeTurnTransferObject } from '../hosts/nanohost-transfer-objects.js';
import { OperationError } from '../operation-error.js';
import {
  type CaptureRequest,
  type CollectedWorker,
  executionCaptureKey,
  readSandboxCaptureStateOffMain,
  recordSandboxReleaseHandoffOffMain,
  recordUnavailableFilesOffMain,
  type SandboxCaptureStateResult,
  type SandboxEnd,
} from '../runtime/execution-turn-storage-ops.js';
import type { WorkerCheckValues } from '../runtime/worker-check-values.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  type AbsoluteMonotonicDeadline,
  deadlineFromTimeoutMs,
  remainingTimeMs,
} from '../storage/core-write-time.js';
import { fileWorkerReadVerifiedBytes } from '../storage/file-worker-client.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';
import {
  credentialHitFile,
  WORKER_FILES_CONTAIN_SECRET,
  WorkspaceCollectionRecoveryCauseSchema,
  type WorkspaceSnapshotPair,
  WorkspaceSnapshotPairSchema,
} from './workspace-collect-wire.js';
import {
  type UnavailableFilesCause,
  type UncollectedWorker,
  WorkspaceCaptureObservationSchema,
} from './workspace-snapshot-chain.js';

/*
 * How the files of one Worker get into its Workspace. There is one collection for each occupation of a
 * Sandbox, and its key follows from that occupation. Core asks the Host only while the Worker is proved
 * to be done and the files are still mounted. What the Host sent stays with its transfer until Files
 * published it, so a failed write or a restart continues from there and needs no Host.
 *
 * Before the Host sends a file, it looks for every credential that the Worker got. Files with one of them
 * are not taken, and neither are files that Core cannot check.
 *
 * Each Worker ends with one record of its files: collected, or not collected with a cause. A refusal for
 * good gets the second record at once. Anything else is repeated inside one bound, and gets it then. The
 * bound also ends when another Turn waits for the capacity that the Sandbox holds, because the Host reads
 * the files only while that Sandbox is there. The files themselves stay in the directory of the Thread, where the next
 * Worker continues and the next collection compares with the last files that the Workspace accepted. A
 * request that has no answer holds the Sandbox and the directory, until the answer comes or the end of the
 * Sandbox is proved.
 */

const CANDIDATE_MAX_BYTES = 256 * 1024 * 1024;

type HostResult = Readonly<Record<string, unknown>>;

/** How Core asks the Host for files, while the Worker is proved to be done and its files are mounted. */
export interface AskHost {
  /** The connection to the Host, or null while it is away. */
  readonly exchange: NanoHostObjectExchange | null;
  /**
   * The credentials of this Worker and the secrets of the earlier ones whose files are still in the
   * directory, or null when one of them is gone for good.
   */
  readonly checkValues: (
    earlier: readonly UncollectedWorker[]
  ) => Promise<WorkerCheckValues | null>;
}

const NOT_TAKEN = 'Core did not take the changes. They stay in the directory of the Thread.';
/** Collection stops immediately while a Workspace is Archiving; files stay on the Host for the next Task. */
const ARCHIVING_FILES_NOT_TAKEN = {
  code: 'workspace_collection_failed',
  message: `The Workspace is archiving, so Core did not store the files of the Worker. ${NOT_TAKEN} The next Task of the Thread brings them, if its Host is still there.`,
} as const;
const isArchivingState = (lifecycleState: string | null | undefined): boolean =>
  lifecycleState === 'archiving' || lifecycleState === 'archived';
/** Each reason with the cause that the record of the files gets, and whether another try can help. */
const REASONS = {
  credential_in_files: {
    cause: 'credential_in_files',
    isFinal: true,
    text: `The files of the Worker contain one of its credentials. ${NOT_TAKEN} Have the credential removed from the files, and the next Task of the Thread brings them, if its Host is still there.`,
  },
  check_values_gone: {
    cause: 'check_values_unavailable',
    isFinal: true,
    text: `Core no longer has a credential that a Worker in this directory had, for example because its secret was revoked or its grant ended, so it cannot look for it in the files. ${NOT_TAKEN}`,
  },
  check_values_closed: {
    cause: 'check_values_unavailable',
    isFinal: false,
    text: 'Core cannot read the credentials of the Worker yet, so it cannot look for them in its files.',
  },
  host_refused: {
    cause: 'host_could_not_read',
    isFinal: true,
    text: `The Host cannot read the files of the Worker. ${NOT_TAKEN}`,
  },
  host_sent_nothing: {
    cause: 'host_could_not_read',
    isFinal: false,
    text: 'The Host did not send the files of the Worker.',
  },
} as const satisfies Record<
  string,
  { readonly cause: UnavailableFilesCause; readonly isFinal: boolean; readonly text: string }
>;
type Reason = keyof typeof REASONS;

const codeOf = (reason: Reason) =>
  reason === 'credential_in_files' ? WORKER_FILES_CONTAIN_SECRET : 'workspace_collection_failed';

type HostReason = z.output<typeof WorkspaceCollectionRecoveryCauseSchema>;
const notTaken = (reason: Reason, hostReason?: HostReason, file?: string | null) => {
  if (hostReason === 'candidate_too_large')
    return `The directory of the Worker is too large: its files, or its changes, are more than 256 MiB. ${NOT_TAKEN} Remove large files or make them smaller. A new large file can also go into .gitignore; files that the Workspace already has count in any case.`;
  if (hostReason)
    return `The Host cannot read the files of the Worker. Its reason is ${hostReason}. ${NOT_TAKEN}`;
  return `${REASONS[reason].text}${file ? ` The Host found it in ${JSON.stringify(file)}.` : ''}`;
};

/**
 * Why Core did not take the files of a Worker. The operator reads the same reason in the log, without the
 * name of a file, because the work in the Thread can be private.
 */
class FilesNotTakenError extends OperationError {
  /**
   * @param hostReason What the Host gave as its reason, from its closed list.
   * @param file The file that the reason is about, when the Host named one.
   */
  constructor(
    readonly reason: Reason,
    {
      hostReason,
      file,
      cause,
    }: {
      readonly hostReason?: HostReason;
      readonly file?: string | null;
      readonly cause?: unknown;
    } = {}
  ) {
    super(codeOf(reason), notTaken(reason, hostReason, file), 409, { cause });
    this.hostReason = hostReason;
  }
  readonly hostReason: HostReason | undefined;
}
registerOperatorCauseProjector(FilesNotTakenError, (error) => {
  const reason = readOperatorCauseField(error, 'reason') as Reason;
  const hostReason = readOperatorCauseField(error, 'hostReason') as HostReason | undefined;
  return { class: 'FilesNotTakenError', code: reason, message: notTaken(reason, hostReason) };
});

function settledResult(transfer: StoredNanoHostDesiredObject | null): HostResult | null {
  const status = transfer?.lastStatus;
  return transfer && status?.phase === 'succeeded'
    ? projectTransferSucceededResult(
        transfer,
        transfer.spec as HostTransferObjectSpec,
        status.result
      )
    : null;
}

async function readStagedCandidate(result: HostResult, signal: AbortSignal): Promise<Uint8Array> {
  const { stagingPath, byteLength, sha256 } = result;
  if (
    typeof stagingPath !== 'string' ||
    stagingPath.length === 0 ||
    typeof byteLength !== 'number' ||
    !Number.isInteger(byteLength) ||
    byteLength <= 0 ||
    byteLength > CANDIDATE_MAX_BYTES ||
    typeof sha256 !== 'string' ||
    !/^sha256:[0-9a-f]{64}$/.test(sha256)
  )
    throw new Error('Workspace candidate archive metadata is incomplete or invalid.');
  return fileWorkerReadVerifiedBytes(
    {
      root: dirname(stagingPath),
      relativePath: basename(stagingPath),
      expectedByteLength: byteLength,
      expectedDigest: sha256,
      maxBytes: CANDIDATE_MAX_BYTES,
    },
    signal
  );
}

/**
 * Moves the directory's snapshot cursor in one compare-and-set transaction after the Host proved
 * that a named snapshot is gone. Returns true only when the cursor actually moved.
 */
async function recoverCursor(
  dataRoot: string,
  worker: CollectedWorker,
  collectionId: string,
  input: {
    readonly expectedAcceptedBase: WorkspaceSnapshotPair;
    readonly expectedHead: WorkspaceSnapshotPair;
    readonly cause: 'snapshot_unavailable' | 'accepted_base_unknown';
  },
  signal: AbortSignal
): Promise<boolean> {
  const { workspaceId, storageRef, scopeDigest, workSlot, attachmentGeneration } = worker;
  const { launchId, threadId, turnId, packageSnapshotId, sandboxRuntimeId: sandboxId } = worker;
  const response = await getCoreStorageClient(dataRoot).write(
    await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal }),
    filesSyncStorageOperations.ops.baselinePublish,
    {
      workspaceId,
      caller: CORE_CALLER,
      baseline: {
        action: 'recover',
        identity: {
          ...{ workspaceId, storageRef, scopeDigest, workSlot, attachmentGeneration, sandboxId },
          ...{ collectionId, launchId, threadId, turnId, packageSnapshotId },
        },
        expectedAcceptedBase: input.expectedAcceptedBase,
        expectedHead: input.expectedHead,
        cause: input.cause,
      },
    },
    { signal }
  );
  return response.value.moved === true;
}

/** Commits in one Workspace transaction what the Host found, under the original key. */
async function publish(
  dataRoot: string,
  worker: CollectedWorker,
  collectionId: string,
  result: HostResult,
  signal: AbortSignal
): Promise<void> {
  const { stagingPath: _staged, ...durable } = result;
  if (!['candidate', 'empty', 'no_new_head'].includes(String(result.outcome)))
    throw new FilesNotTakenError('host_sent_nothing');
  const observation = WorkspaceCaptureObservationSchema.safeParse(durable);
  // The same answer would come again.
  if (!observation.success) throw new FilesNotTakenError('host_refused');
  const candidateBytes =
    observation.data.outcome === 'candidate' ? await readStagedCandidate(result, signal) : null;
  const { workspaceId, storageRef, scopeDigest, workSlot, attachmentGeneration } = worker;
  const { launchId, threadId, turnId, packageSnapshotId, sandboxRuntimeId: sandboxId } = worker;
  await getCoreStorageClient(dataRoot).write(
    await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal }),
    filesSyncStorageOperations.ops.capturePublish,
    {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: {
          ...{ workspaceId, storageRef, scopeDigest, workSlot, attachmentGeneration, sandboxId },
          ...{ collectionId, launchId, threadId, turnId, packageSnapshotId },
        },
        source: null,
        result: observation.data,
        idleAnchor: null,
      },
      candidateBytes,
    },
    { signal }
  );
}

/** What became of the files of one Worker in one pass. */
export interface FilesSettlement {
  /** Why Core did not take the files in this pass. */
  readonly problem: { readonly code: string; readonly message: string } | null;
  /** Whether a later pass can still collect them. Otherwise the record waits for the end of the Sandbox. */
  readonly canCollectLater: boolean;
}

/** The settlement of the files that Workers leave behind, with the bound of each one. */
export interface WorkerFiles {
  settle(
    worker: CollectedWorker,
    options: {
      /** Null when the files are not mounted any more, or when nobody proved that the Worker is done. */
      readonly askHost: AskHost | null;
      /** Since when it is proved that the Worker is done. Without it the bound counts from now. */
      readonly workerDoneAt?: string | null | undefined;
      /**
       * Whether the Sandbox has to end without another attempt: another Turn waits for the capacity that
       * it holds, or a credential of its Worker was withdrawn.
       */
      readonly mustEndNow: () => boolean;
      readonly expectedDbGeneration?: number | undefined;
      readonly signal: AbortSignal;
    }
  ): Promise<FilesSettlement>;
  /** Makes sure that the files have their record, once it is proved that the Sandbox ended. */
  recordAtEnd(
    worker: CollectedWorker,
    options: {
      readonly sandboxEnd: SandboxEnd | null;
      readonly expectedDbGeneration?: number | undefined;
      readonly signal: AbortSignal;
    }
  ): Promise<void>;
}

/** The end of the files that only the Host could give, when they are not mounted any more. */
export const FILES_GONE = {
  code: 'workspace_collection_failed',
  message: `The Sandbox of the Worker ended before Core had its changes. ${NOT_TAKEN} The next Task of the Thread brings them, if its Host is still there.`,
} as const;

/** The end of the files that Core did not have when an administrator fenced their Host. */
export const FILES_LOST = {
  code: 'workspace_collection_failed',
  message:
    'An administrator declared that the Host of the Worker never comes back. Core did not have the changes of the Worker, and they are lost with the Host.',
} as const;

/** How long Core may ask the Host for what a Worker left, and how often. */
export function collectionBound(
  collectMs: number,
  workerDoneAt: string | null | undefined
): { bound: AbsoluteMonotonicDeadline; requestsLeft: number } {
  const elapsedMs = workerDoneAt ? Math.max(0, Date.now() - Date.parse(workerDoneAt)) : 0;
  const leftMs = collectMs - elapsedMs;
  const lastTryMs = collectMs / 10;
  return leftMs > lastTryMs
    ? { bound: deadlineFromTimeoutMs(leftMs), requestsLeft: Number.POSITIVE_INFINITY }
    : { bound: deadlineFromTimeoutMs(lastTryMs), requestsLeft: 1 };
}

/**
 * @param collectMs How long Core tries to collect the files of one Worker after the Worker was done. A Core
 * that starts later than that, or almost that late, still asks the Host one last time. That request gets a
 * tenth of this time.
 */
export function createWorkerFiles(dataRoot: string, collectMs: number): WorkerFiles {
  /** The files without a record, by attempt. */
  const open = new Map<
    string,
    {
      /** Null while the Host was away since Core started, because nobody can use its capacity then. */
      bound: AbsoluteMonotonicDeadline | null;
      /** How many requests this process may still send to the Host inside the bound. */
      requestsLeft: number;
      /** Why the files are not collected, once that is decided. */
      cause: UnavailableFilesCause;
      loggedProblem: string | null;
    }
  >();
  const openFiles = (attemptId: string) => {
    const known = open.get(attemptId) ?? {
      bound: null,
      requestsLeft: Number.POSITIVE_INFINITY,
      cause: 'sandbox_ended_before_collection',
      loggedProblem: null,
    };
    open.set(attemptId, known);
    return known;
  };
  const confirm = async (
    worker: CollectedWorker,
    options: { readonly expectedDbGeneration?: number | undefined; readonly signal: AbortSignal }
  ) => {
    await confirmFilesRecord(dataRoot, worker, options);
    open.delete(worker.attemptId);
  };

  return {
    async settle(worker, { askHost, workerDoneAt, mustEndNow, ...options }) {
      const { signal } = options;
      const files = openFiles(worker.attemptId);
      if (!files.bound && (!askHost || askHost.exchange))
        Object.assign(files, collectionBound(collectMs, workerDoneAt));
      const { workspaceId, storageRef, workSlot } = worker;
      const place = { workspaceId, storageRef, workSlot, worker };
      const state = await readSandboxCaptureStateOffMain(dataRoot, place, signal);
      if (!state.capture) throw new Error('Core gave no state of the collection.');
      if (state.capture.isCommitted) {
        await confirm(worker, options);
        return { problem: null, canCollectLater: false };
      }
      const finishUnavailable = async (
        latestState: SandboxCaptureStateResult,
        cause: UnavailableFilesCause,
        problem: NonNullable<FilesSettlement['problem']>
      ): Promise<FilesSettlement> => {
        if (latestState.capture?.isCommitted) {
          await confirm(worker, options);
          return { problem: null, canCollectLater: false };
        }
        files.cause = cause;
        const settled = latestState.capture?.request.transfer
          ? settledResult(latestState.capture.request.transfer)
          : null;
        const isRead = Boolean(latestState.capture?.request.transfer && !settled);
        // The Host may still read the directory, so nobody else writes there before the Sandbox ended.
        if (isRead) return { problem, canCollectLater: false };
        await recordUnavailableFilesOffMain(dataRoot, { worker, cause, sandboxEnd: null }, signal);
        await confirm(worker, options);
        if (typeof settled?.stagingPath === 'string')
          await removePrivateTree(dirname(settled.stagingPath)).catch(() => {});
        return { problem, canCollectLater: false };
      };
      if (isArchivingState(state.workspaceLifecycleState)) {
        return finishUnavailable(state, 'files_not_stored', ARCHIVING_FILES_NOT_TAKEN);
      }
      let cause: UnavailableFilesCause;
      let isFinal = false;
      let problem: FilesSettlement['problem'];
      try {
        const result = await collect(dataRoot, worker, state, {
          ...{ askHost, bound: files.bound, mustEndNow, signal },
          canRequestMore: () =>
            files.bound !== null &&
            files.requestsLeft > 0 &&
            remainingTimeMs(files.bound) > 0 &&
            !mustEndNow(),
          onRequest: () => {
            files.requestsLeft -= 1;
          },
        });
        if (result) {
          await confirm(worker, options);
          if (typeof result.stagingPath === 'string')
            await removePrivateTree(dirname(result.stagingPath)).catch(() => {});
          return { problem: null, canCollectLater: false };
        }
        return { problem: FILES_GONE, canCollectLater: false };
      } catch (error) {
        if (signal.aborted) throw error;
        const reason = error instanceof FilesNotTakenError ? REASONS[error.reason] : null;
        if (!reason?.isFinal) {
          const latest = await readSandboxCaptureStateOffMain(dataRoot, place, signal).catch(() => {
            signal.throwIfAborted();
            return null;
          });
          if (latest && isArchivingState(latest.workspaceLifecycleState)) {
            return finishUnavailable(latest, 'files_not_stored', ARCHIVING_FILES_NOT_TAKEN);
          }
        }
        cause = reason?.cause ?? 'files_not_stored';
        isFinal = reason?.isFinal ?? false;
        problem = {
          code:
            error instanceof FilesNotTakenError
              ? codeOf(error.reason)
              : 'workspace_publication_failed',
          message:
            error instanceof OperationError
              ? error.message
              : 'Core could not store the files of the Worker.',
        };
        // The passes are many, so the log names each reason once.
        if (files.loggedProblem !== problem.message)
          logRedactedErrorCause('worker_files_not_taken', error, {
            ...{ workspaceId, turnId: worker.turnId, attemptId: worker.attemptId },
          });
        files.loggedProblem = problem.message;
      }
      const isBoundOver =
        files.bound !== null &&
        (remainingTimeMs(files.bound) <= 0 || files.requestsLeft <= 0 || mustEndNow());
      if (!isFinal && !isBoundOver) {
        const message = `${problem.message} The changes are not in the Workspace yet. Core tries it again, and otherwise the next Task of the Thread brings them, if its Host is still there.`;
        return { problem: { ...problem, message }, canCollectLater: true };
      }
      if (!isFinal)
        problem = {
          ...problem,
          message: `${problem.message} ${NOT_TAKEN} The next Task of the Thread brings them, if its Host is still there.`,
        };
      const latest = await readSandboxCaptureStateOffMain(dataRoot, place, signal);
      return finishUnavailable(latest, cause, problem);
    },

    async recordAtEnd(worker, { sandboxEnd, ...options }) {
      const { signal } = options;
      const { workspaceId, storageRef, workSlot } = worker;
      const { capture } = await readSandboxCaptureStateOffMain(
        dataRoot,
        { workspaceId, storageRef, workSlot, worker },
        signal
      );
      if (!capture?.isCommitted) {
        const { cause } = openFiles(worker.attemptId);
        await recordUnavailableFilesOffMain(dataRoot, { worker, cause, sandboxEnd }, signal);
      }
      await confirm(worker, options);
    },
  };
}

/**
 * Brings the files of one Worker into its Workspace. It continues from what an earlier pass left: the
 * finished transfer, then the Host. When the Host reports a missing snapshot (`snapshot_unavailable`
 * or `accepted_base_unknown`), Core moves the cursor in one compare-and-set transaction and asks again
 * while its collection bound still allows another request.
 *
 * @returns What the Host found, or null when only the Host could give the files and cannot be asked.
 */
async function collect(
  dataRoot: string,
  worker: CollectedWorker,
  initial: SandboxCaptureStateResult,
  options: {
    readonly askHost: AskHost | null;
    readonly bound: AbsoluteMonotonicDeadline | null;
    readonly mustEndNow: () => boolean;
    readonly canRequestMore: () => boolean;
    readonly onRequest: () => void;
    readonly signal: AbortSignal;
  }
): Promise<HostResult | null> {
  const { askHost, bound, mustEndNow, canRequestMore, onRequest, signal } = options;
  const place = {
    workspaceId: worker.workspaceId,
    storageRef: worker.storageRef,
    workSlot: worker.workSlot,
    worker,
  };
  let state = initial;
  for (;;) {
    const { cursor, uncollected, capture } = state;
    if (!capture) throw new Error('Core gave no state of the collection.');
    if (capture.isCommitted) return {};
    const { collectionId, request } = capture;
    let result = settledResult(request.transfer);
    let requestedPairs: {
      readonly acceptedBase: WorkspaceSnapshotPair;
      readonly lastCaptured: WorkspaceSnapshotPair;
    } | null = null;
    if (result) {
      const spec = request.transfer?.spec as
        | Partial<Extract<HostTransferObjectSpec, { readonly operation: 'collect' }>>
        | undefined;
      const accepted = WorkspaceSnapshotPairSchema.safeParse(spec?.acceptedBase);
      const previous = WorkspaceSnapshotPairSchema.safeParse(spec?.lastCaptured);
      if (accepted.success && previous.success) {
        requestedPairs = { acceptedBase: accepted.data, lastCaptured: previous.data };
      }
    } else {
      if (!askHost) return null;
      if (!askHost.exchange || !bound) throw new FilesNotTakenError('host_sent_nothing');
      const asked = await requestFiles(worker, request, {
        ...{
          collectionId,
          cursor,
          bound,
          mustEndNow,
          onRequest,
          signal,
          exchange: askHost.exchange,
        },
        checkValues: () => askHost.checkValues(uncollected),
      });
      result = asked.result;
      requestedPairs = asked.requestedPairs;
    }
    if (result.outcome === 'credential_hit')
      throw new FilesNotTakenError('credential_in_files', { file: credentialHitFile(result) });
    if (result.outcome === 'recovery_required') {
      const hostReason = WorkspaceCollectionRecoveryCauseSchema.parse(result.cause);
      if (
        (hostReason === 'snapshot_unavailable' || hostReason === 'accepted_base_unknown') &&
        requestedPairs
      ) {
        const moved = await recoverCursor(
          dataRoot,
          worker,
          collectionId,
          {
            expectedAcceptedBase: requestedPairs.acceptedBase,
            expectedHead: requestedPairs.lastCaptured,
            cause: hostReason,
          },
          signal
        );
        if (moved) {
          if (!canRequestMore()) {
            throw new FilesNotTakenError('host_sent_nothing');
          }
          state = await readSandboxCaptureStateOffMain(dataRoot, place, signal);
          continue;
        }
      }
      throw new FilesNotTakenError('host_refused', { hostReason });
    }
    await publish(dataRoot, worker, collectionId, result, signal);
    return result;
  }
}

/** Asks the Host once for the files of one Worker, not before the time that the request before set. */
async function requestFiles(
  worker: CollectedWorker,
  { transferId, transfer, notBefore }: CaptureRequest,
  options: {
    readonly collectionId: string;
    readonly cursor: SandboxCaptureStateResult['cursor'];
    readonly exchange: NanoHostObjectExchange;
    readonly checkValues: () => Promise<WorkerCheckValues | null>;
    readonly bound: AbsoluteMonotonicDeadline;
    readonly mustEndNow: () => boolean;
    /** Runs right before the request goes out. A pass that has to wait first sends none. */
    readonly onRequest: () => void;
    readonly signal: AbortSignal;
  }
): Promise<{
  readonly result: HostResult;
  readonly requestedPairs: {
    readonly acceptedBase: WorkspaceSnapshotPair;
    readonly lastCaptured: WorkspaceSnapshotPair;
  } | null;
}> {
  const { collectionId, cursor, exchange, bound, mustEndNow, onRequest, signal } = options;
  const isTooEarly = notBefore !== null && Date.parse(notBefore) > Date.now();
  // The last pass still finds out whether Core can read the credentials, because that is the reason to give.
  if (isTooEarly && !mustEndNow()) throw new FilesNotTakenError('host_sent_nothing');
  const checkValues = await options.checkValues().catch((cause: unknown) => {
    signal.throwIfAborted();
    throw new FilesNotTakenError('check_values_closed', { cause });
  });
  if (!checkValues) throw new FilesNotTakenError('check_values_gone');
  if (isTooEarly) throw new FilesNotTakenError('host_sent_nothing');
  const { storageRef, scopeDigest, workSlot, attachmentGeneration } = worker;
  const { sandboxRuntimeId, packageSnapshotId, attemptId } = worker;
  // A transfer that is still open keeps the baseline with which Core asked first.
  const original = transfer?.spec as
    | Extract<HostTransferObjectSpec, { readonly operation: 'collect' }>
    | undefined;
  const acceptedBase = original?.acceptedBase ?? cursor?.acceptedBase;
  const previousHead = original?.lastCaptured ?? cursor?.head;
  const parsedAccepted = WorkspaceSnapshotPairSchema.safeParse(acceptedBase);
  const parsedPrevious = WorkspaceSnapshotPairSchema.safeParse(previousHead);
  const requestedPairs =
    parsedAccepted.success && parsedPrevious.success
      ? { acceptedBase: parsedAccepted.data, lastCaptured: parsedPrevious.data }
      : null;
  onRequest();
  try {
    const result = await executeTurnTransferObject(exchange, 'workspace.collect', {
      identity: { backendSessionId: sandboxRuntimeId, packageSnapshotId },
      attemptId,
      targetId: worker.runtimeTargetId,
      requestId: transferId,
      carriage: {
        sandboxId: sandboxRuntimeId,
        mode: 'capture',
        ...{ storageRef, scopeDigest, attachmentGeneration, workSlot, collectionId, checkValues },
        ...(acceptedBase ? { acceptedBase } : {}),
        ...(previousHead ? { previousHead } : {}),
      },
      deliveryDeadlineUnixMs: Date.now() + remainingTimeMs(bound),
      signal: AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(remainingTimeMs(bound)))]),
    });
    return { result, requestedPairs };
  } catch (error) {
    signal.throwIfAborted();
    throw new FilesNotTakenError('host_sent_nothing', { cause: error });
  }
}

/** Reads the record of one collection again and proves that the record in Core still agrees with it. */
async function confirmFilesRecord(
  dataRoot: string,
  worker: CollectedWorker,
  options: { readonly expectedDbGeneration?: number | undefined; readonly signal: AbortSignal }
): Promise<void> {
  const { expectedDbGeneration, signal } = options;
  const { runtimeTargetId: _target, ...occupation } = worker;
  const { collectionId } = executionCaptureKey(worker);
  await recordSandboxReleaseHandoffOffMain(
    dataRoot,
    { ...occupation, collectionId, ...(expectedDbGeneration ? { expectedDbGeneration } : {}) },
    signal
  );
}
