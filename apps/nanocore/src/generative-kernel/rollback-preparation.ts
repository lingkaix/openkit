import { lstat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { copyVerifiedFile, syncCanonicalDirectoryAsync } from '@openkit/storage';
import type Database from 'better-sqlite3';
import { assertAppDefinitionMatches, openAppDbReadOnly } from '../storage/app-db.js';
import { readMetadata } from './app-model.js';
import { KernelCommandError } from './errors.js';
import type { PreparedRollbackCandidate } from './native-command-codecs.js';
import {
  clearRollbackCandidateSidecarsAsync,
  discardOwnedRollbackCandidateAsync,
  isPathAbsentAsync,
  proveAbsentUnderSyncedParentAsync,
  ROLLBACK_CLEANUP_INCOMPLETE_MESSAGE,
} from './rollback-preparation-cleanup.js';
import { assertSnapshotRelations } from './snapshots.js';

/** Input required by the native App worker to prepare a rollback candidate off Main. */
export interface RollbackPreparationInput {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly appId: string;
  readonly root: string;
  readonly snapshotId: string;
  readonly candidatePath: string;
  readonly expectedBytes: number;
  readonly expectedSha256: string;
  readonly expectedDefinitionVersion: string;
}

/**
 * Prepares and validates one immutable Light App rollback candidate inside the existing App worker.
 * Never discards a path on failed exclusive create; throws ROLLBACK_CLEANUP_INCOMPLETE_MESSAGE when
 * absence of a created candidate cannot be proved so the caller retains its capacity charge.
 */
export async function prepareRollbackCandidate(
  request: RollbackPreparationInput
): Promise<PreparedRollbackCandidate> {
  if (
    dirname(request.candidatePath) !== request.root ||
    !/^restore-[a-f0-9-]{36}\.sqlite$/.test(basename(request.candidatePath))
  ) {
    throw new KernelCommandError('unavailable', 'App rollback candidate path is invalid.');
  }

  const parentStat = await lstat(request.root, { bigint: true }).catch((cause: unknown) => {
    throw new KernelCommandError('unavailable', 'App directory is unavailable.', undefined, {
      cause,
    });
  });
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    throw new KernelCommandError('unavailable', 'App directory is unavailable.');
  }
  const parentIdentity = `${parentStat.dev}:${parentStat.ino}`;
  const sourcePath = join(request.root, 'snapshots', `${request.snapshotId}.sqlite`);

  let copied: { bytes: number; sha256: string; mode: number };
  try {
    copied = await copyVerifiedFile({
      sourcePath,
      destinationPath: request.candidatePath,
      expectedBytes: request.expectedBytes,
      maxBytes: request.expectedBytes,
      expectedSha256: request.expectedSha256,
      mode: 0o400,
    });
  } catch (error) {
    const errnoCode =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code)
        : undefined;
    if (errnoCode === 'EEXIST') {
      // Failed exclusive create owns nothing: never discard that name.
      throw error;
    }
    // Never run path-based discard here; prove absence under the synced bound parent before allowing release.
    if (
      await proveAbsentUnderSyncedParentAsync(request.root, parentIdentity, [request.candidatePath])
    ) {
      if (error instanceof KernelCommandError) throw error;
      throw new KernelCommandError(
        'unavailable',
        'App rollback candidate preparation failed.',
        undefined,
        { cause: error }
      );
    }
    throw new KernelCommandError('unavailable', ROLLBACK_CLEANUP_INCOMPLETE_MESSAGE, undefined, {
      cause: error,
    });
  }

  let createdIdentity: string;
  try {
    const createdStat = await lstat(request.candidatePath, { bigint: true });
    if (!createdStat.isFile() || createdStat.isSymbolicLink() || createdStat.nlink !== 1n) {
      throw new KernelCommandError('unavailable', 'App rollback candidate identity changed.');
    }
    createdIdentity = `${createdStat.dev}:${createdStat.ino}`;
  } catch (cause) {
    throw new KernelCommandError('unavailable', ROLLBACK_CLEANUP_INCOMPLETE_MESSAGE, undefined, {
      cause,
    });
  }

  let ownsSidecars = false;
  try {
    for (const suffix of ['-wal', '-shm']) {
      if (!(await isPathAbsentAsync(`${request.candidatePath}${suffix}`))) {
        throw new KernelCommandError(
          'unavailable',
          'App rollback candidate sidecar already exists.'
        );
      }
    }
    ownsSidecars = true;
    let sqlite: Database.Database | undefined;
    try {
      sqlite = openAppDbReadOnly(request.candidatePath);
      assertSnapshotRelations(sqlite);
      const candidate = {
        scope: 'app' as const,
        sqlite,
        dataRoot: request.dataRoot,
        workspaceId: request.workspaceId,
        appId: request.appId,
      };
      assertAppDefinitionMatches(candidate);
      const metadata = readMetadata(candidate);
      if (
        metadata.appId !== request.appId ||
        metadata.workspaceId !== request.workspaceId ||
        metadata.schemaDigest !== request.expectedDefinitionVersion
      ) {
        throw new KernelCommandError('unavailable', 'App snapshot identity does not match.');
      }
    } finally {
      sqlite?.close();
      await clearRollbackCandidateSidecarsAsync(request.candidatePath);
    }
    await syncCanonicalDirectoryAsync(request.root);
    const finalBig = await lstat(request.candidatePath, { bigint: true });
    const finalStat = await lstat(request.candidatePath);
    if (
      !finalBig.isFile() ||
      finalBig.isSymbolicLink() ||
      finalBig.nlink !== 1n ||
      `${finalBig.dev}:${finalBig.ino}` !== createdIdentity ||
      (finalStat.mode & 0o222) !== 0
    ) {
      throw new KernelCommandError('unavailable', 'App rollback candidate identity changed.');
    }
    return {
      kind: 'prepared-rollback',
      bytesWritten: copied.bytes,
      parentIdentity,
      candidate: {
        path: request.candidatePath,
        dev: String(finalStat.dev),
        ino: String(finalStat.ino),
        size: finalStat.size,
        mtimeMs: finalStat.mtimeMs,
        ctimeMs: finalStat.ctimeMs,
      },
    };
  } catch (error) {
    const discarded = await discardOwnedRollbackCandidateAsync({
      root: request.root,
      parentIdentity,
      candidatePath: request.candidatePath,
      candidateIdentity: createdIdentity,
      ownsSidecars,
    });
    if (!discarded) {
      throw new KernelCommandError('unavailable', ROLLBACK_CLEANUP_INCOMPLETE_MESSAGE, undefined, {
        cause: error,
      });
    }
    if (error instanceof KernelCommandError) throw error;
    throw new KernelCommandError(
      'unavailable',
      'App rollback candidate validation failed.',
      undefined,
      { cause: error }
    );
  }
}
