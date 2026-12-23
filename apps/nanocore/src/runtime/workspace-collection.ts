import { basename, dirname } from 'node:path';
import {
  readOperatorCauseField,
  registerOperatorCauseProjector,
} from '@openkit/protocol/operator-cause-log';
import { removePrivateTree } from '@openkit/storage';
import type { HostTransferObjectSpec } from '@openkit/worker-protocol';
import type { z } from 'zod';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  type CaptureRequest,
  type CollectedWorker,
  executionCaptureKey,
  readSandboxCaptureStateOffMain,
  recordSandboxReleaseHandoffOffMain,
  recordUnavailableFilesOffMain,
  type SandboxCaptureStateResult,
  type SandboxReleaseHandoffRecord,
} from '../storage/execution-turn-storage-ops.js';
import { fileWorkerReadVerifiedBytes } from '../storage/file-worker-client.js';
import type { StoredNanoHostDesiredObject } from '../storage/nanohost-desired-objects-codecs.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';
import {
  type NanoHostObjectExchange,
  projectTransferSucceededResult,
} from './nanohost-object-exchange.js';
import { executeTurnTransferObject } from './nanohost-transfer-objects.js';
import type { WorkerCheckValues } from './worker-check-values.js';
import { WorkspaceCollectionRecoveryCauseSchema } from './workspace-collect-wire.js';
import { WorkspaceCaptureObservationSchema } from './workspace-snapshot-chain.js';

/*
 * How the files of one Worker get into its Workspace. There is one collection for each occupation of a
 * Sandbox, and its key follows from that occupation. Core asks the Host only while the Worker is proved
 * to be done and the files are still mounted. What the Host sent stays with its transfer until Files
 * published it, so a failed write or a restart continues from there and needs no Host.
 *
 * Before the Host sends a file, it looks for every credential that the Worker got. Files with one of them
 * are not taken, and neither are files that Core cannot check. The Sandbox stays held then, because its
 * files are the only copy of the changes that Core knows of.
 */

const CANDIDATE_MAX_BYTES = 256 * 1024 * 1024;

type HostResult = Readonly<Record<string, unknown>>;

/** How Core asks the Host for files. */
interface AskHost {
  readonly exchange: NanoHostObjectExchange;
  readonly deadlineUnixMs: number;
  /** The credentials that this Worker got, or null when they are gone for good. */
  readonly checkValues: () => Promise<WorkerCheckValues | null>;
}

const HELD = 'Core did not take the changes, and the Sandbox of the Worker stays held.';
const NOT_TAKEN = {
  credential_in_files: `The files of the Worker contain one of its credentials. ${HELD}`,
  check_values_gone: `Core no longer has a credential that the Worker had, for example because its secret was revoked or its grant ended, so it cannot look for it in the files of the Worker. ${HELD}`,
  host_sent_nothing: 'The Host did not send the files of the Worker. Core asks it again.',
  host_refused: `The Host cannot read the files of the Worker. ${HELD}`,
} as const;

type HostReason = z.output<typeof WorkspaceCollectionRecoveryCauseSchema>;
const notTaken = (reason: keyof typeof NOT_TAKEN, hostReason?: HostReason) =>
  hostReason
    ? `The Host cannot read the files of the Worker. Its reason is ${hostReason}. ${HELD}`
    : NOT_TAKEN[reason];

/** Why Core does not have the files of a Worker yet. The operator reads the same reason in the log. */
class FilesNotTakenError extends OperationError {
  /** @param hostReason What the Host gave as its reason, from its closed list. */
  constructor(
    readonly reason: keyof typeof NOT_TAKEN,
    { hostReason, cause }: { readonly hostReason?: HostReason; readonly cause?: unknown } = {}
  ) {
    super('workspace_collection_failed', notTaken(reason, hostReason), 409, { cause });
    this.hostReason = hostReason;
  }
  readonly hostReason: HostReason | undefined;
}
registerOperatorCauseProjector(FilesNotTakenError, (error) => {
  const reason = readOperatorCauseField(error, 'reason') as keyof typeof NOT_TAKEN;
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
  if (!observation.success)
    throw new OperationError(
      'recovery_required',
      'The report of the Host about the files of the Worker is malformed.',
      409
    );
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

/**
 * Brings the files of one Worker into its Workspace and records in Core that they are there. It
 * continues from what an earlier attempt left: the receipt, then the finished transfer, then the Host.
 *
 * @param askHost How to ask the Host, only when the Worker is proved to be done and its files are still
 * mounted. Without it, Core uses only what it already has.
 * @returns The record of the committed collection, or null when only the Host could give the files.
 * @throws OperationError with `workspace_collection_failed` and the reason when the files are not taken.
 */
export async function collectWorkerFiles(
  dataRoot: string,
  worker: CollectedWorker,
  options: {
    readonly askHost: AskHost | null;
    readonly expectedDbGeneration?: number | undefined;
    readonly signal: AbortSignal;
  }
): Promise<SandboxReleaseHandoffRecord | null> {
  const { askHost, expectedDbGeneration, signal } = options;
  const { runtimeTargetId: _target, ...occupation } = worker;
  const { workspaceId, storageRef, workSlot } = worker;
  const { cursor, capture } = await readSandboxCaptureStateOffMain(
    dataRoot,
    { workspaceId, storageRef, workSlot, worker },
    signal
  );
  if (!capture) throw new Error('Core gave no state of the collection.');
  const { collectionId, isCommitted, request } = capture;
  let result = settledResult(request.transfer);
  if (!isCommitted) {
    if (!result && askHost)
      result = await requestFiles(worker, request, { collectionId, cursor, askHost, signal });
    if (!result) return null;
    if (result.outcome === 'credential_hit') throw new FilesNotTakenError('credential_in_files');
    if (result.outcome === 'recovery_required') {
      const hostReason = WorkspaceCollectionRecoveryCauseSchema.parse(result.cause);
      throw new FilesNotTakenError('host_refused', { hostReason });
    }
    await publish(dataRoot, worker, collectionId, result, signal);
  }
  const handoff = await recordSandboxReleaseHandoffOffMain(
    dataRoot,
    { ...occupation, collectionId, ...(expectedDbGeneration ? { expectedDbGeneration } : {}) },
    signal
  );
  if (typeof result?.stagingPath === 'string')
    await removePrivateTree(dirname(result.stagingPath)).catch(() => {});
  return handoff;
}

/** Asks the Host once for the files of one Worker, not before the time that the request before set. */
async function requestFiles(
  worker: CollectedWorker,
  { transferId, transfer, notBefore }: CaptureRequest,
  options: {
    readonly collectionId: string;
    readonly cursor: SandboxCaptureStateResult['cursor'];
    readonly askHost: AskHost;
    readonly signal: AbortSignal;
  }
): Promise<HostResult> {
  const { collectionId, cursor, askHost, signal } = options;
  if (notBefore && Date.parse(notBefore) > Date.now())
    throw new FilesNotTakenError('host_sent_nothing');
  const checkValues = await askHost.checkValues();
  if (!checkValues) throw new FilesNotTakenError('check_values_gone');
  const { storageRef, scopeDigest, workSlot, attachmentGeneration } = worker;
  const { sandboxRuntimeId, packageSnapshotId, attemptId } = worker;
  // A transfer that is still open keeps the baseline with which Core asked first.
  const original = transfer?.spec as
    | Extract<HostTransferObjectSpec, { readonly operation: 'collect' }>
    | undefined;
  const acceptedBase = original?.acceptedBase ?? cursor?.acceptedBase;
  const previousHead = original?.lastCaptured ?? cursor?.head;
  try {
    return await executeTurnTransferObject(askHost.exchange, 'workspace.collect', {
      identity: { backendSessionId: sandboxRuntimeId, packageSnapshotId },
      attemptId,
      requestId: transferId,
      carriage: {
        sandboxId: sandboxRuntimeId,
        mode: 'capture',
        ...{ storageRef, scopeDigest, attachmentGeneration, workSlot, collectionId, checkValues },
        ...(acceptedBase ? { acceptedBase } : {}),
        ...(previousHead ? { previousHead } : {}),
      },
      deliveryDeadlineUnixMs: askHost.deadlineUnixMs,
      signal,
    });
  } catch (error) {
    signal.throwIfAborted();
    throw new FilesNotTakenError('host_sent_nothing', { cause: error });
  }
}

/**
 * Records that nobody can collect the files of one Worker: its Turn was interrupted, Core never began
 * to collect, and the Host proved that the Sandbox ended. The storage owner checks all of that. The
 * directory itself stays in the storage of the Thread, where the next Worker finds it.
 */
export async function recordFilesUnavailable(
  dataRoot: string,
  worker: CollectedWorker,
  options: {
    readonly physicalEpoch: string;
    readonly expectedDbGeneration: number;
    readonly signal: AbortSignal;
  }
): Promise<SandboxReleaseHandoffRecord> {
  const { physicalEpoch, ...rest } = options;
  await recordUnavailableFilesOffMain(dataRoot, { worker, physicalEpoch }, options.signal);
  return confirmCollectedFiles(dataRoot, worker, rest);
}

/** Reads the record of one collection again and proves that the record in Core still agrees with it. */
export async function confirmCollectedFiles(
  dataRoot: string,
  worker: CollectedWorker,
  options: { readonly expectedDbGeneration: number; readonly signal: AbortSignal }
): Promise<SandboxReleaseHandoffRecord> {
  const { runtimeTargetId: _target, ...occupation } = worker;
  const { collectionId } = executionCaptureKey(worker);
  return recordSandboxReleaseHandoffOffMain(
    dataRoot,
    { ...occupation, collectionId, expectedDbGeneration: options.expectedDbGeneration },
    options.signal
  );
}
