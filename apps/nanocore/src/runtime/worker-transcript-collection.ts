import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { dirname } from 'node:path';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { removePrivateTree } from '@openkit/storage';
import { OperationError } from '../operation-error.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { createSecretCheck } from './worker-file-secrets.js';
import {
  type TranscriptFile,
  type WorkerTranscriptCheck,
  workerTranscriptOperations,
} from './worker-transcript-evidence.js';

/** One transcript file after its transfer, before Core decided what it says. */
export interface CollectedTranscript {
  readonly name: TranscriptFile['name'];
  readonly file: TranscriptFile;
  /** The private copy, when the file arrived. */
  readonly stagingPath: string | null;
  /** The content without credentials, or null when there is none or it is not text. */
  readonly text: string | null;
}

const CREDENTIAL = 'contains_credential';

/** Transfers one transcript file. A failed transfer and a file that does not exist stay different. */
export async function collectTranscript(
  name: TranscriptFile['name'],
  secrets: readonly string[],
  transfer: () => Promise<Readonly<Record<string, unknown>>>
): Promise<CollectedTranscript> {
  const missing = (state: 'absent' | 'failed', reason: string | null): CollectedTranscript => ({
    name,
    file: { name, state, reason, contentDigest: null, byteLength: null },
    stagingPath: null,
    text: null,
  });
  let stagingPath: string | null = null;
  try {
    const result = await transfer();
    if (result.state === 'absent') return missing('absent', null);
    if (typeof result.stagingPath !== 'string') throw new Error('The transfer delivered no copy.');
    ({ stagingPath } = result as { stagingPath: string });
    const checkSecrets = createSecretCheck(secrets);
    const hash = createHash('sha256');
    const chunks: Buffer[] = [];
    let reason: string | null = null;
    for await (const chunk of createReadStream(stagingPath) as AsyncIterable<Buffer>) {
      hash.update(chunk);
      chunks.push(chunk);
      try {
        if (!reason) checkSecrets(chunk);
      } catch {
        reason = CREDENTIAL;
      }
    }
    const bytes = Buffer.concat(chunks);
    return {
      name,
      file: {
        name,
        state: reason ? 'withheld' : 'delivered',
        reason,
        contentDigest: `sha256:${hash.digest('hex')}`,
        byteLength: bytes.byteLength,
      },
      stagingPath,
      text: textOf(bytes, reason ? secrets : []),
    };
  } catch (error) {
    if (stagingPath) await removePrivateTree(dirname(stagingPath)).catch(() => {});
    logRedactedErrorCause('worker_transcript_transfer_failed', error, { name });
    return missing('failed', error instanceof OperationError ? error.code : 'transfer_failed');
  }
}

/** Decodes a transcript. Bytes that are no text are never replaced by others. */
function textOf(bytes: Buffer, secrets: readonly string[]): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return secrets.reduce((clean, secret) => clean.replaceAll(secret, '[credential]'), text);
  } catch {
    return null;
  }
}

/** Tells why a transcript cannot be complete, whatever its content says. */
export function transcriptGap(
  files: readonly CollectedTranscript[]
): NonNullable<WorkerTranscriptCheck['problem']> | null {
  const failed = files.find(({ file }) => file.state === 'failed');
  if (failed)
    return {
      code: 'worker_transcript_transfer_failed',
      message: `The Worker transcript ${failed.name} could not be collected (${failed.file.reason}).`,
    };
  const unreadable = files.find(({ stagingPath, text }) => stagingPath !== null && text === null);
  return unreadable
    ? {
        code: 'worker_transcript_invalid',
        message: `The Worker transcript ${unreadable.name} is not UTF-8 text.`,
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
  collected: readonly CollectedTranscript[],
  signal: AbortSignal
): Promise<WorkerTranscriptCheck> {
  const { workspaceId } = scope;
  const { launchId, packageSnapshotId, problem } = check;
  const kept = collected.flatMap(({ name, stagingPath, file }) =>
    file.state === 'delivered' && stagingPath && file.contentDigest && file.byteLength !== null
      ? [{ name, stagingPath, contentDigest: file.contentDigest, byteLength: file.byteLength }]
      : []
  );
  let failure: string | null = null;
  try {
    if (kept.length > 0)
      await getCoreStorageClient(dataRoot).write(
        // A Workspace that is archiving still lets its running Turns end, and the storage worker decides that.
        await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal }),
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
        { signal }
      );
  } catch (error) {
    if (signal.aborted) throw error;
    logRedactedErrorCause('worker_transcript_not_kept', error, scope);
    failure = error instanceof OperationError ? error.code : 'storage_failed';
  } finally {
    await Promise.all(
      collected.map(({ stagingPath }) =>
        stagingPath ? removePrivateTree(dirname(stagingPath)).catch(() => {}) : undefined
      )
    );
  }
  const files = collected.map(({ file }) =>
    file.state === 'delivered' ? { ...file, reason: failure } : file
  );
  return { ...check, files };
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
