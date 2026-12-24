import { existsSync, readdirSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import type { Turn, TurnFileInput } from '@openkit/protocol';
import {
  ensureCanonicalDirectory,
  removePrivateTreeSync,
  syncCanonicalDirectory,
} from '@openkit/storage';
import { OperationError } from '../operation-error.js';
import { openVerifiedPayload } from '../storage/artifacts/file-payload.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import { fileWorkerMeasureFiles } from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import type { WorkspaceHistoryScope } from './work-history.js';

/*
 * The files that a person sends with a message. The Turn that gets the message names them in its
 * `fileInputs`, and their bytes lie beside it in the files of the Workspace, each at its place in that
 * list. A file name is only what people call it, and never a path. A Turn to which a message was passed
 * on names the same files, and its record says which Turn keeps the one copy of their bytes.
 */

const directoryOf = (threadId: string, turnId: string) =>
  `threads/${threadId}/turns/${turnId}/inputs`;

/** Where one file lies in the files of its Workspace, from the Turn that keeps it. */
export const turnFilePath = (keeper: Pick<Turn, 'id' | 'threadId'>, ordinal: number): string =>
  `${directoryOf(keeper.threadId, keeper.id)}/${ordinal}/payload`;

/**
 * Gives an upload to the Turn that a write creates. Call it last in that write.
 *
 * The files are durable already, so this moves one directory. When the write does not commit, the
 * files stay without a Turn. The same request replaces them, and `removeFilesWithoutTurn` removes them.
 */
export function publishTurnFiles(
  {
    workspaceRoot,
    filesPath,
  }: { readonly workspaceRoot: string; readonly filesPath?: string | undefined },
  { threadId, turnId }: { readonly threadId: string; readonly turnId: string }
): void {
  const destination = join(workspaceRoot, directoryOf(threadId, turnId));
  removePrivateTreeSync(destination);
  if (!filesPath) return;
  const staging = join(dirname(workspaceRoot), '.staging');
  if (dirname(filesPath) !== staging) throw new Error('A message needs its uploaded files.');
  ensureCanonicalDirectory(dirname(destination));
  renameSync(filesPath, destination);
  syncCanonicalDirectory(dirname(destination));
  syncCanonicalDirectory(staging);
}

/**
 * Removes the files of messages that Core did not accept: nothing in the history knows their Turn.
 * Nobody writes to the Workspace meanwhile.
 *
 * When the history knows the Turn, everything stays. A write moves all files of a Turn at once, so a
 * file that such a Turn does not name shows a damaged record, and it can be an original.
 */
export function removeFilesWithoutTurn(tx: StorageReadTx, workspaceRoot: string): void {
  // It follows no link.
  const directoriesIn = (path: string) =>
    existsSync(path)
      ? readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
          entry.isDirectory() ? [entry.name] : []
        )
      : [];
  for (const threadId of directoriesIn(join(workspaceRoot, 'threads')))
    for (const turnId of directoriesIn(join(workspaceRoot, 'threads', threadId, 'turns'))) {
      const directory = join(workspaceRoot, directoryOf(threadId, turnId));
      if (!directoriesIn(dirname(directory)).includes(basename(directory))) continue;
      const known = tx.get(
        `SELECT 1 FROM control_turns WHERE id = ?
         UNION ALL SELECT 1 FROM control_product_entries WHERE turn_id = ? LIMIT 1`,
        turnId,
        turnId
      );
      if (!known) removePrivateTreeSync(directory);
    }
}

type FilesOfTurn = Pick<Turn, 'id' | 'threadId' | 'fileInputs'>;

const placeOf = (
  { dataRoot, owner }: WorkspaceHistoryScope,
  turn: FilesOfTurn,
  ordinal: number
): string =>
  resolveDataRootPath(
    dataRoot,
    'workspaces',
    owner.workspaceId,
    ...turnFilePath(turn, ordinal).split('/')
  );

/** Refuses a Turn whose message lost a file, or holds other bytes than the person sent. */
export async function requireTurnFiles(
  scope: WorkspaceHistoryScope,
  turn: FilesOfTurn,
  sent: readonly TurnFileInput[] = []
): Promise<void> {
  const { fileInputs: files = [] } = turn;
  const refuse = (cause?: unknown): never => {
    scope.signal?.throwIfAborted();
    throw new OperationError(
      'recovery_required',
      'Core accepted this message, but its files are not complete any more.',
      503,
      { cause }
    );
  };
  if (!isDeepStrictEqual(files, sent)) refuse();
  if (files.length === 0) return;
  const paths = files.map((_, ordinal) => placeOf(scope, turn, ordinal));
  const stored = await fileWorkerMeasureFiles(paths, scope.signal).catch(refuse);
  for (const [ordinal, { sizeBytes, contentDigest }] of files.entries())
    if (!isDeepStrictEqual(stored[ordinal], { byteLength: sizeBytes, contentDigest })) refuse();
}

/** Opens one file of a Turn for whoever works on this Turn. The caller proves that right. */
export function openTurnFile(
  scope: WorkspaceHistoryScope,
  turn: FilesOfTurn,
  ordinal: number,
  { sizeBytes: byteLength, contentDigest }: TurnFileInput,
  signal?: AbortSignal
): Promise<Readable> {
  return openVerifiedPayload(placeOf(scope, turn, ordinal), { byteLength, contentDigest }, signal);
}
