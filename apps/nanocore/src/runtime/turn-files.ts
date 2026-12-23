import { renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import type { Turn, TurnFileInput } from '@openkit/protocol';
import {
  ensureCanonicalDirectory,
  removePrivateTreeSync,
  syncCanonicalDirectory,
} from '@openkit/storage';
import { openVerifiedPayload } from '../storage/artifacts/file-payload.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import type { WorkspaceHistoryScope } from './work-history.js';

/*
 * The files that a person sends with a message. The Turn that gets the message names them in its
 * `fileInputs`, and their bytes lie beside it in the files of the Workspace, each at its place in that
 * list. A file name is only what people call it, and never a path.
 */

const directoryOf = (threadId: string, turnId: string) =>
  `threads/${threadId}/turns/${turnId}/inputs`;

/** Where one file of a Turn lies in the files of its Workspace. */
export const turnFilePath = (turn: Pick<Turn, 'id' | 'threadId'>, ordinal: number): string =>
  `${directoryOf(turn.threadId, turn.id)}/${ordinal}/payload`;

/**
 * Gives an upload to the Turn that a write creates. Call it last in that write.
 *
 * The files are durable already, so this moves one directory. When Core stops before the commit, the
 * files stay without a Turn. Only the same request can have this Turn ID again, and it replaces them.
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

/** Opens one file of a Turn for whoever works on this Turn. The caller proves that right. */
export function openTurnFile(
  { dataRoot, owner }: WorkspaceHistoryScope,
  turn: Pick<Turn, 'id' | 'threadId'>,
  ordinal: number,
  { sizeBytes: byteLength, contentDigest }: TurnFileInput,
  signal?: AbortSignal
): Promise<Readable> {
  return openVerifiedPayload(
    resolveDataRootPath(
      dataRoot,
      'workspaces',
      owner.workspaceId,
      ...turnFilePath(turn, ordinal).split('/')
    ),
    { byteLength, contentDigest },
    signal
  );
}
