import { basename, dirname } from 'node:path';
import { removePrivateTree } from '@openkit/storage';
import type { HostTransferObjectSpec } from '@openkit/worker-protocol';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  type CollectedWorker,
  executionCaptureKey,
  readSandboxCaptureStateOffMain,
  recordSandboxReleaseHandoffOffMain,
  recordUnavailableFilesOffMain,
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
import { WorkspaceCaptureObservationSchema } from './workspace-snapshot-chain.js';

/*
 * How the files of one Worker get into its Workspace. There is one collection for each occupation of a
 * Sandbox, and its key follows from that occupation. Core asks the Host only while the Worker is proved
 * to be done and the files are still mounted. What the Host sent stays with its transfer until Files
 * published it, so a failed write or a restart continues from there and needs no Host.
 */

const CANDIDATE_MAX_BYTES = 256 * 1024 * 1024;

type HostResult = Readonly<Record<string, unknown>>;

function settledResult(transfer: StoredNanoHostDesiredObject | null): HostResult | null {
  const status = transfer?.lastStatus;
  if (!transfer || status?.phase !== 'succeeded') return null;
  return projectTransferSucceededResult(
    transfer,
    transfer.spec as HostTransferObjectSpec,
    status.result
  );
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
    throw new OperationError(
      'workspace_collection_failed',
      `The files of the Worker could not be collected from the Sandbox (outcome: ${String(result.outcome ?? 'unknown')}).`,
      409
    );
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
 * @param askHost The Host and the end of its allowance, only when the Worker is proved to be done and
 * its files are still mounted. Without it, Core uses only what it already has.
 * @returns The record of the committed collection, or null when only the Host could give the files.
 */
export async function collectWorkerFiles(
  dataRoot: string,
  worker: CollectedWorker,
  options: {
    readonly askHost: {
      readonly exchange: NanoHostObjectExchange;
      readonly deadlineUnixMs: number;
    } | null;
    readonly expectedDbGeneration?: number | undefined;
    readonly signal: AbortSignal;
  }
): Promise<SandboxReleaseHandoffRecord | null> {
  const { askHost, expectedDbGeneration, signal } = options;
  const { runtimeTargetId: _target, ...occupation } = worker;
  const { workspaceId, storageRef, scopeDigest, workSlot, attachmentGeneration } = worker;
  const { sandboxRuntimeId, packageSnapshotId, attemptId } = worker;
  const { cursor, capture } = await readSandboxCaptureStateOffMain(
    dataRoot,
    { workspaceId, storageRef, workSlot, worker },
    signal
  );
  if (!capture) throw new Error('Core gave no state of the collection.');
  const { collectionId, transferId, isCommitted, transfer } = capture;
  let result = settledResult(transfer);
  if (!isCommitted) {
    if (!result && askHost) {
      // A transfer that is still open keeps the baseline with which Core asked first.
      const original = transfer?.spec as
        | Extract<HostTransferObjectSpec, { readonly operation: 'collect' }>
        | undefined;
      const acceptedBase = original?.acceptedBase ?? cursor?.acceptedBase;
      const previousHead = original?.lastCaptured ?? cursor?.head;
      result = await executeTurnTransferObject(askHost.exchange, 'workspace.collect', {
        identity: { backendSessionId: sandboxRuntimeId, packageSnapshotId },
        attemptId,
        requestId: transferId,
        carriage: {
          sandboxId: sandboxRuntimeId,
          mode: 'capture',
          ...{ storageRef, scopeDigest, attachmentGeneration, workSlot, collectionId },
          ...(acceptedBase ? { acceptedBase } : {}),
          ...(previousHead ? { previousHead } : {}),
        },
        deliveryDeadlineUnixMs: askHost.deadlineUnixMs,
        signal,
      });
    }
    if (!result) return null;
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
