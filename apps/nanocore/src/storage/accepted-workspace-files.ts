import { compareCodeUnits, readRetainedV1 } from '@openkit/protocol';
import { type WorkspaceChangedPath, WorkspaceChangedPathSchema } from '@openkit/protocol/retained';
import {
  EMPTY_DIRECTORY,
  sameWorkspaceSnapshot,
  type WorkspaceSnapshotPair,
  WorkspaceSnapshotPairSchema,
} from '../runtime/workspace-collect-wire.js';
import type { WorkspaceCollectionIdentity } from '../runtime/workspace-snapshot-chain.js';
import type { StorageReadTx } from './core-write-operation-table.js';
import {
  type CandidatePathFingerprint,
  type ParsedCandidateDiff,
  parseWorkspaceCandidateDiff,
  patchPayloadOf,
  selectPatch,
} from './workspace-candidate-parser.js';

/** One directory of Workers. A new directory of the same Thread is another place. */
export type WorkerDirectory = Pick<
  WorkspaceCollectionIdentity,
  'workspaceId' | 'storageRef' | 'workSlot'
>;

interface AcceptedFile {
  readonly blobId: string | null;
  readonly permissions: string | undefined;
  readonly binary: boolean;
}

/** The accepted state of a directory: its files, and the permissions of the directories in it. */
export interface AcceptedFiles {
  readonly files: Map<string, AcceptedFile>;
  readonly directories: Map<string, string>;
}

/** What Core can reconstruct from accepted reviews before one collection in a directory. */
export type AcceptedFilesState =
  | { readonly kind: 'none' }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'known'; readonly accepted: AcceptedFiles };

interface AcceptedReview {
  readonly rowid: number;
  readonly acceptedBase: WorkspaceSnapshotPair;
  readonly head: WorkspaceSnapshotPair;
}

/** What a collection brings, compared with the files that a person accepted in this directory. */
export interface CollectedFiles
  extends Pick<
    ParsedCandidateDiff,
    'changedPaths' | 'pathFingerprints' | 'additions' | 'deletions' | 'patchPayload'
  > {
  /**
   * What the Host compared the files with. It compares with an empty directory when it no longer has
   * the accepted files. Core then compares them itself, or says that it cannot.
   */
  readonly comparedBy: 'host' | 'core' | 'nobody';
  /** The accepted files that Core found again without a change. They are not in the list. */
  readonly sameCount: number;
}

/** The accepted reviews of a directory before one collection, the latest first. */
function readAcceptedReviews(
  tx: StorageReadTx,
  place: WorkerDirectory,
  beforeRowid: number
): AcceptedReview[] {
  return tx
    .all<{ readonly schemaVersion: unknown; readonly rowid: number; readonly result: string }>(
      `SELECT c.schema_version AS schemaVersion, c.rowid AS rowid, c.result_json AS result
       FROM workspace_snapshot_collections c
       JOIN staged_workspace_reviews r
         ON r.workspace_id = c.workspace_id AND r.change_set_id = c.change_set_id
       WHERE c.workspace_id = ? AND c.storage_ref = ? AND c.work_slot = ?
         AND c.rowid < ? AND r.status = 'accepted'
       ORDER BY c.rowid DESC`,
      place.workspaceId,
      place.storageRef,
      place.workSlot,
      beforeRowid
    )
    .map((row) =>
      readRetainedV1(row, () => {
        const { acceptedBase, head } = JSON.parse(row.result);
        return {
          rowid: row.rowid,
          acceptedBase: WorkspaceSnapshotPairSchema.parse(acceptedBase),
          head: WorkspaceSnapshotPairSchema.parse(head),
        };
      })
    );
}

/**
 * The reviews that lead from the empty directory to the files that were accepted last, the first one
 * first, or null when one of them is missing. Each accepted review is a full difference from its base,
 * so only this chain gives the accepted files. The sum of all accepted reviews would bring back a file
 * whose removal was accepted in a review against the empty directory.
 */
function chainOf(accepted: readonly AcceptedReview[]): AcceptedReview[] | null {
  const chain: AcceptedReview[] = [];
  let link: AcceptedReview | undefined = accepted[0];
  while (link) {
    chain.unshift(link);
    const { acceptedBase, rowid } = link;
    if (sameWorkspaceSnapshot(acceptedBase, EMPTY_DIRECTORY)) return chain;
    link = accepted.find(
      (earlier) => earlier.rowid < rowid && sameWorkspaceSnapshot(earlier.head, acceptedBase)
    );
  }
  return null;
}

/** Adds up a chain. A change of a file that the chain does not have means that Core lost a part of it. */
function readChain(
  tx: StorageReadTx,
  workspaceId: string,
  chain: readonly AcceptedReview[]
): AcceptedFiles | null {
  const files = new Map<string, AcceptedFile>();
  const directories = new Map<string, string>();
  for (const { rowid } of chain) {
    const row = tx.get<{ readonly candidate: Buffer | null }>(
      'SELECT candidate FROM workspace_snapshot_collections WHERE workspace_id = ? AND rowid = ?',
      workspaceId,
      rowid
    );
    if (!row?.candidate) return null;
    const { pathFingerprints, newDirectories } = parseWorkspaceCandidateDiff(row.candidate);
    for (const [path, permissions] of newDirectories) directories.set(path, permissions);
    for (const [path, change] of pathFingerprints) {
      if (change.status === 'deleted') {
        files.delete(path);
        continue;
      }
      const isSameContent = change.status === 'mode_changed';
      if (isSameContent && change.newPermissions && directories.has(path) && !files.has(path)) {
        directories.set(path, change.newPermissions);
        continue;
      }
      const before = files.get(path);
      if (!before && change.status !== 'added') return null;
      files.set(path, {
        blobId: isSameContent && before ? before.blobId : change.postBlobId,
        // A difference names the permissions of a file only when they are new.
        permissions: change.newPermissions ?? before?.permissions,
        binary: isSameContent && before ? before.binary : change.binary,
      });
    }
  }
  return { files, directories };
}

function compare(
  accepted: AcceptedFiles,
  collected: Pick<ParsedCandidateDiff, 'pathFingerprints' | 'newDirectories'>
): { readonly changes: CandidatePathFingerprint[]; readonly sameCount: number } {
  const changes: CandidatePathFingerprint[] = [];
  let sameCount = 0;
  for (const [path, file] of collected.pathFingerprints) {
    const before = accepted.files.get(path);
    if (!before) {
      changes.push(file);
      continue;
    }
    const isSameContent = before.blobId === file.postBlobId;
    const isSameMode = before.permissions === file.newPermissions;
    if (isSameContent && isSameMode) {
      sameCount += 1;
      continue;
    }
    changes.push({
      path,
      status: isSameContent ? 'mode_changed' : 'modified',
      binary: file.binary,
      postBlobId: isSameContent ? null : file.postBlobId,
      ...(isSameMode
        ? {}
        : { oldPermissions: before.permissions, newPermissions: file.newPermissions }),
    });
  }
  for (const [path, newPermissions] of collected.newDirectories) {
    const oldPermissions = accepted.directories.get(path);
    if (oldPermissions && oldPermissions !== newPermissions)
      changes.push({
        path,
        status: 'mode_changed',
        binary: false,
        postBlobId: null,
        oldPermissions,
        newPermissions,
      });
  }
  for (const [path, { permissions, binary }] of accepted.files) {
    if (!collected.pathFingerprints.has(path))
      changes.push({
        path,
        status: 'deleted',
        binary,
        postBlobId: null,
        oldPermissions: permissions,
      });
  }
  changes.sort((left, right) => compareCodeUnits(left.path, right.path));
  return { changes, sameCount };
}

function toChangedPath(change: CandidatePathFingerprint): WorkspaceChangedPath {
  const { path, status, binary, oldPermissions, newPermissions } = change;
  return WorkspaceChangedPathSchema.parse({
    path,
    status,
    binary,
    ...(oldPermissions ? { oldPermissions } : {}),
    ...(newPermissions ? { newPermissions } : {}),
  });
}

/** Reconstructs the accepted files of a directory before one collection from its accepted-review chain. */
export function readAcceptedFilesState(
  tx: StorageReadTx,
  place: WorkerDirectory,
  beforeRowid: number
): AcceptedFilesState {
  const reviews = readAcceptedReviews(tx, place, beforeRowid);
  if (reviews.length === 0) return { kind: 'none' };
  const chain = chainOf(reviews);
  const accepted = chain && readChain(tx, place.workspaceId, chain);
  return accepted ? { kind: 'known', accepted } : { kind: 'unknown' };
}

/**
 * Reads what one collection changed. The Host compares the files with the accepted ones, and Core takes
 * that comparison as it is. Only when the Host had to compare with an empty directory although files
 * were accepted there, its answer lists every file as new and leaves out what is gone. Core then finds
 * the accepted files in its own reviews and compares with them.
 */
export function readCollectedFiles(
  tx: StorageReadTx,
  place: WorkerDirectory,
  collection: {
    readonly rowid: number;
    readonly acceptedBase: WorkspaceSnapshotPair | null;
    readonly candidate: Buffer;
  }
): CollectedFiles {
  const parsed = parseWorkspaceCandidateDiff(collection.candidate);
  const byHost: CollectedFiles = { ...parsed, comparedBy: 'host', sameCount: 0 };
  if (!collection.acceptedBase || !sameWorkspaceSnapshot(collection.acceptedBase, EMPTY_DIRECTORY))
    return byHost;
  const state = readAcceptedFilesState(tx, place, collection.rowid);
  if (state.kind === 'none') return byHost;
  if (state.kind === 'unknown') return { ...byHost, comparedBy: 'nobody' };

  const { changes, sameCount } = compare(state.accepted, parsed);
  const partsOf = (...statuses: CandidatePathFingerprint['status'][]) =>
    selectPatch(
      parsed.patchBytes,
      new Set(changes.filter(({ status }) => statuses.includes(status)).map(({ path }) => path))
    );
  return {
    changedPaths: changes.map(toChangedPath),
    pathFingerprints: new Map(changes.map((change) => [change.path, change])),
    // The Host sent each file in full, so only the lines of a new file are lines that changed.
    additions: parseWorkspaceCandidateDiff(partsOf('added')).additions,
    deletions: 0,
    patchPayload: patchPayloadOf(partsOf('added', 'modified')),
    comparedBy: 'core',
    sameCount,
  };
}
