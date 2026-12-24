import { dirname } from 'node:path';
import type { Item } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { removePrivateTree } from '@openkit/storage';
import { OperationError } from '../operation-error.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { deadlineFromTimeoutMs } from '../storage/core-write-time.js';
import { fileWorkerReadWorkerTranscript } from '../storage/file-worker-client.js';
import { refusalOf, untilStored } from '../storage/until-stored.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  type TranscriptFile,
  type WorkerTranscriptCheck,
  workerTranscriptOperations,
} from './worker-transcript-evidence.js';
import type {
  ReadTranscriptResult,
  TranscriptFileFacts,
  TranscriptSubject,
} from './worker-transcript-reading.js';

/** How long the end of a Turn waits for a storage that cannot take its transcript now. */
const KEEP_MS = 60_000;

/** One transcript file after its transfer. */
export interface TransferredTranscript {
  readonly name: TranscriptFile['name'];
  /** The private copy, when the file arrived. */
  readonly stagingPath: string | null;
  /** Why there is none: the file does not exist, or this failed. */
  readonly failure: string | null;
}

/** One transcript file after Core looked at its content. */
export interface CollectedTranscript {
  readonly file: TranscriptFile;
  readonly stagingPath: string | null;
}

/** Transfers one transcript file. A failed transfer and a file that does not exist stay different. */
export async function transferTranscript(
  name: TranscriptFile['name'],
  transfer: () => Promise<Readonly<Record<string, unknown>>>
): Promise<TransferredTranscript> {
  try {
    const { state, stagingPath } = await transfer();
    if (state === 'absent') return { name, stagingPath: null, failure: null };
    if (typeof stagingPath !== 'string') throw new Error('The transfer delivered no copy.');
    return { name, stagingPath, failure: null };
  } catch (error) {
    logRedactedErrorCause('worker_transcript_transfer_failed', error, { name });
    const failure = error instanceof OperationError ? error.code : 'transfer_failed';
    return { name, stagingPath: null, failure };
  }
}

/** Looks at the files that arrived, without the main thread, and tells what is wrong with them. */
export async function readTransferredTranscript(
  { events, items }: Readonly<Record<'events' | 'items', TransferredTranscript>>,
  secrets: readonly string[],
  subject: TranscriptSubject
): Promise<{
  readonly files: readonly CollectedTranscript[];
  readonly messages: readonly Item[];
  readonly problem: WorkerTranscriptCheck['problem'];
}> {
  let read: ReadTranscriptResult;
  try {
    read = await fileWorkerReadWorkerTranscript({
      eventsPath: events.stagingPath,
      itemsPath: items.stagingPath,
      secrets,
      subject,
    });
  } catch (error) {
    logRedactedErrorCause('worker_transcript_not_read', error, { turnId: subject.turn.id });
    const paths = [events.stagingPath, items.stagingPath];
    await Promise.all(paths.map((path) => path && removeCopy(path)));
    const unread = [events, items].map((from) =>
      collected(from.stagingPath ? { ...from, stagingPath: null, failure: 'not_read' } : from, null)
    );
    return { files: unread, messages: [], problem: transcriptGap(unread) ?? NOT_READ };
  }
  const files = await Promise.all([
    withoutUnread(events, read.events),
    withoutUnread(items, read.items),
  ]);
  return { files, messages: read.messages, problem: transcriptGap(files) ?? read.problem };
}

const NOT_READ = {
  code: 'worker_transcript_missing',
  message: 'Required Worker events transcript did not arrive.',
};

/** A file that could not be read failed like its transfer, and its copy goes. */
async function withoutUnread(
  from: TransferredTranscript,
  read: ReadTranscriptResult['events']
): Promise<CollectedTranscript> {
  if (!read || !('readFailure' in read)) return collected(from, read);
  logRedactedErrorCause('worker_transcript_not_read', new Error(read.readFailure), {
    name: from.name,
  });
  if (from.stagingPath) await removeCopy(from.stagingPath);
  return collected({ ...from, stagingPath: null, failure: 'not_read' }, null);
}

const removeCopy = (path: string) => removePrivateTree(dirname(path)).catch(() => {});

function collected(
  { name, stagingPath, failure }: TransferredTranscript,
  facts: TranscriptFileFacts | null
): CollectedTranscript {
  if (!facts || !stagingPath)
    return {
      file: {
        ...{ name, state: failure ? 'failed' : 'absent', reason: failure },
        ...{ contentDigest: null, byteLength: null },
      },
      stagingPath: null,
    };
  const { contentDigest, byteLength, hasCredential } = facts;
  return {
    file: {
      ...{ name, state: hasCredential ? 'withheld' : 'delivered' },
      ...{ reason: hasCredential ? 'contains_credential' : null, contentDigest, byteLength },
    },
    stagingPath,
  };
}

/** Tells why a transcript cannot be complete because a file did not arrive. */
function transcriptGap(files: readonly CollectedTranscript[]): WorkerTranscriptCheck['problem'] {
  const failed = files.find(({ file }) => file.state === 'failed')?.file;
  return failed
    ? {
        code: 'worker_transcript_transfer_failed',
        message: `The Worker transcript ${failed.name} could not be collected (${failed.reason}).`,
      }
    : null;
}

/**
 * Keeps the files that arrived as restricted evidence and removes their private copies.
 *
 * A file that cannot be kept does not stop the end of its Turn. The write that ends the Turn looks at
 * what is stored, because a write whose answer was lost may have kept the files.
 */
export async function keepTranscript(
  dataRoot: string,
  scope: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string },
  check: Omit<WorkerTranscriptCheck, 'files'>,
  files: readonly CollectedTranscript[],
  signal: AbortSignal
): Promise<WorkerTranscriptCheck> {
  const { workspaceId } = scope;
  const { launchId, packageSnapshotId, problem } = check;
  const kept = files.flatMap(({ stagingPath, file }) =>
    file.state === 'delivered' && stagingPath && file.contentDigest && file.byteLength !== null
      ? [
          {
            name: file.name,
            stagingPath,
            contentDigest: file.contentDigest,
            byteLength: file.byteLength,
          },
        ]
      : []
  );
  let failure: string | null = null;
  try {
    // The copies that arrived are the only ones once the Sandbox ends.
    if (kept.length > 0)
      await untilStored(
        async (timeLeft) =>
          getCoreStorageClient(dataRoot).write(
            // A Workspace that is archiving still lets its running Turns end, and the storage worker decides that.
            await workspaceTarget(dataRoot, workspaceId, {
              ...{ access: 'read', signal, timeoutMs: timeLeft() },
            }),
            workerTranscriptOperations.ops.keep,
            {
              caller: { kind: 'core' },
              ...scope,
              launchId,
              packageSnapshotId,
              contentRoot: contentMount(dataRoot, { kind: 'workspace', workspaceId }).root,
              verified: problem === null,
              files: kept,
            },
            { signal, timeoutMs: timeLeft() }
          ),
        (error) => refusalOf(error) === 'passing',
        { signal, deadline: deadlineFromTimeoutMs(KEEP_MS) }
      );
  } catch (error) {
    if (signal.aborted) throw error;
    logRedactedErrorCause('worker_transcript_not_kept', error, scope);
    failure = error instanceof OperationError ? error.code : 'storage_failed';
  } finally {
    await Promise.all(files.map(({ stagingPath }) => stagingPath && removeCopy(stagingPath)));
  }
  return {
    ...check,
    files: files.map(({ file }) =>
      file.state === 'delivered' ? { ...file, reason: failure } : file
    ),
  };
}

/** What is known about the files of a Worker that no running Core collected to the end. */
export const uncollectedTranscript = (
  state: 'failed' | 'unknown',
  reason: string
): WorkerTranscriptCheck['files'] =>
  (['events.jsonl', 'items.jsonl'] as const).map((name) => ({
    name,
    state,
    reason,
    contentDigest: null,
    byteLength: null,
  }));
