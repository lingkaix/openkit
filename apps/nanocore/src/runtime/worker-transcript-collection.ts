import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import type { Item } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { removePrivateTree } from '@openkit/storage';
import { createNanoHostEffectRequest } from '../hosts/nanohost-effect-identity.js';
import type { NanoHostObjectExchange } from '../hosts/nanohost-object-exchange.js';
import { executeTurnTransferObject } from '../hosts/nanohost-transfer-objects.js';
import { OperationError } from '../operation-error.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { deadlineFromTimeoutMs } from '../storage/core-write-time.js';
import { fileWorkerReadWorkerTranscript } from '../storage/file-worker-client.js';
import { refusalOf, untilStored } from '../storage/until-stored.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  type KeptTranscriptFile,
  type TranscriptFile,
  transcriptDirectory,
  type WorkerTranscriptCheck,
  workerTranscriptOperations,
} from './worker-transcript-evidence.js';
import type {
  ReadTranscriptResult,
  TranscriptCredentials,
  TranscriptFileFacts,
  TranscriptSubject,
} from './worker-transcript-reading.js';

/** How long the end of a Turn waits for a storage that cannot take its transcript now. */
const KEEP_MS = 60_000;

/** How often Core looks at files that it kept when a look fails, and how long it waits between two looks. */
const KEPT_LOOKS = 5;
const LOOK_AGAIN_MS = 1_000;

const EXPORT_MAX_BYTES = 256 * 1024 * 1024;

/** One request to the Host for a file in which a Worker wrote about its Turn. */
export interface TranscriptExport {
  readonly runtimeTargetId: string;
  readonly turnId: string;
  readonly attemptId: string;
  readonly launchId: string;
  readonly packageSnapshotId: string;
  readonly sandboxRuntimeId: string;
  readonly relativePath: string;
  readonly presence: 'required' | 'optional';
  /** The request that this one takes the place of, because that one gives nothing any more. */
  readonly after?: string | null | undefined;
  readonly deliveryDeadlineUnixMs?: number | undefined;
  readonly signal: AbortSignal;
}

const exportIdentity = ({ sandboxRuntimeId, packageSnapshotId }: TranscriptExport) => ({
  backendSessionId: sandboxRuntimeId,
  packageSnapshotId,
});

/** The name of a request. The same request has the same name in every process of Core. */
export const transcriptExportId = (request: TranscriptExport): string =>
  createNanoHostEffectRequest(exportIdentity(request), request.attemptId, 'file.export', {
    slot: 'session',
    relativePath: request.relativePath,
    ...(request.after ? { after: request.after } : {}),
  }).requestId;

export function exportTranscriptFile(
  exchange: NanoHostObjectExchange,
  request: TranscriptExport
): Promise<Readonly<Record<string, unknown>>> {
  const { attemptId, sandboxRuntimeId, relativePath, presence, turnId, launchId } = request;
  const { packageSnapshotId, deliveryDeadlineUnixMs, signal } = request;
  return executeTurnTransferObject(exchange, 'file.export', {
    identity: exportIdentity(request),
    attemptId,
    targetId: request.runtimeTargetId,
    requestId: transcriptExportId(request),
    carriage: {
      sandboxId: sandboxRuntimeId,
      slot: 'session',
      relativePath,
      presence,
      purpose: 'terminal',
      maxByteLength: EXPORT_MAX_BYTES,
      terminalBarrierProved: true,
      finalStatusAccepted: true,
      turnId,
      launchId,
      packageSnapshotId,
      leaseId: attemptId,
      backendSessionId: sandboxRuntimeId,
    },
    ...(deliveryDeadlineUnixMs !== undefined ? { deliveryDeadlineUnixMs } : {}),
    signal,
  });
}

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

type Transcript = {
  readonly files: readonly CollectedTranscript[];
  readonly messages: readonly Item[];
  readonly problem: WorkerTranscriptCheck['problem'];
};

/** Transfers what a Worker wrote about its Turn, and looks at it. */
export async function collectTranscript(
  transfer: (
    name: TranscriptFile['name'],
    presence: 'required' | 'optional'
  ) => Promise<Readonly<Record<string, unknown>>>,
  credentials: TranscriptCredentials,
  subject: TranscriptSubject
): Promise<Transcript> {
  const collect = (name: TranscriptFile['name'], presence: 'required' | 'optional') =>
    transferTranscript(name, () => transfer(name, presence));
  const events = await collect('events.jsonl', 'required');
  const items = await collect('items.jsonl', 'optional');
  return readTransferredTranscript({ events, items }, credentials, subject);
}

/** Looks again at the files that an earlier Core checked and kept. */
export async function readKeptTranscript(
  dataRoot: string,
  worker: { readonly workspaceId: string; readonly packageSnapshotId: string },
  kept: readonly KeptTranscriptFile[],
  subject: TranscriptSubject,
  signal: AbortSignal
): Promise<{
  readonly files: WorkerTranscriptCheck['files'];
  readonly messages: readonly Item[];
  readonly problem: WorkerTranscriptCheck['problem'];
}> {
  const { workspaceId, packageSnapshotId } = worker;
  const { root } = contentMount(dataRoot, { kind: 'workspace', workspaceId });
  const directory = transcriptDirectory(root, packageSnapshotId);
  const pathOf = (name: TranscriptFile['name']) =>
    kept.some((file) => file.name === name) ? join(directory, name) : null;
  const look = {
    eventsPath: pathOf('events.jsonl'),
    itemsPath: pathOf('items.jsonl'),
    credentials: { secrets: [] },
    subject,
  };
  let read: ReadTranscriptResult = {
    events: null,
    items: null,
    messages: [],
    problem: KEPT_NOT_READ,
  };
  for (let looksLeft = KEPT_LOOKS; looksLeft > 0; looksLeft -= 1) {
    try {
      read = await fileWorkerReadWorkerTranscript(look);
      const failure = keptReadFailure(read);
      if (!failure) break;
      signal.throwIfAborted();
      logRedactedErrorCause(
        'worker_transcript_not_read',
        Object.assign(new Error(failure.code), { code: failure.code }),
        { turnId: subject.turn.id, name: failure.name, code: failure.code }
      );
      if (PERMANENT_KEPT_READ_ERRORS.has(failure.code)) break;
      if (looksLeft > 1) await pause(LOOK_AGAIN_MS, undefined, { signal });
    } catch (error) {
      // The files are still there. The file worker can have ended on the work of somebody else.
      signal.throwIfAborted();
      logRedactedErrorCause('worker_transcript_not_read', error, { turnId: subject.turn.id });
      if (looksLeft > 1) await pause(LOOK_AGAIN_MS, undefined, { signal });
    }
  }
  const files = kept.map(({ name, contentDigest }) => {
    const facts = name === 'events.jsonl' ? read.events : read.items;
    const isWhole = facts && 'contentDigest' in facts && facts.contentDigest === contentDigest;
    return {
      ...{ name, contentDigest, state: 'delivered' as const, reason: null },
      byteLength: isWhole ? facts.byteLength : null,
    };
  });
  const isLost = files.some(({ byteLength }) => byteLength === null);
  return isLost ? { files, messages: [], problem: KEPT_NOT_READ } : { ...read, files };
}

/** Looks at the files that arrived, without the main thread, and tells what is wrong with them. */
export async function readTransferredTranscript(
  { events, items }: Readonly<Record<'events' | 'items', TransferredTranscript>>,
  credentials: TranscriptCredentials,
  subject: TranscriptSubject
): Promise<Transcript> {
  let read: ReadTranscriptResult;
  try {
    read = await fileWorkerReadWorkerTranscript({
      eventsPath: events.stagingPath,
      itemsPath: items.stagingPath,
      credentials,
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

const KEPT_NOT_READ = {
  code: 'worker_transcript_unreadable',
  message:
    'The kept Worker transcript could not be read. Check the server storage and start a new Task to continue.',
};

/** OS read errors that mean the kept file path itself cannot be read on a retry. */
const PERMANENT_KEPT_READ_ERRORS = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);

function keptReadFailure(
  read: ReadTranscriptResult
): { readonly name: TranscriptFile['name']; readonly code: string } | null {
  if (read.events && 'readFailure' in read.events) {
    return { name: 'events.jsonl', code: read.events.readFailure };
  }
  if (read.items && 'readFailure' in read.items) {
    return { name: 'items.jsonl', code: read.items.readFailure };
  }
  return null;
}

/** A file that could not be read failed like its transfer, and its copy goes. */
async function withoutUnread(
  from: TransferredTranscript,
  read: ReadTranscriptResult['events']
): Promise<CollectedTranscript> {
  if (!read || !('readFailure' in read)) return collected(from, read);
  logRedactedErrorCause(
    'worker_transcript_not_read',
    Object.assign(new Error(read.readFailure), { code: read.readFailure }),
    { name: from.name, code: read.readFailure }
  );
  if (from.stagingPath) await removeCopy(from.stagingPath);
  return collected({ ...from, stagingPath: null, failure: 'not_read' }, null);
}

const removeCopy = (path: string) => removePrivateTree(dirname(path)).catch(() => {});

/** Removes the private copies of files that Core gets again. */
export async function discardTranscript(files: readonly CollectedTranscript[]): Promise<void> {
  await Promise.all(files.map(({ stagingPath }) => stagingPath && removeCopy(stagingPath)));
}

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
    await discardTranscript(files);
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
