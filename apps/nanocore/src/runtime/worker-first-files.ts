import {
  type FilesBaselinePublishInput,
  filesSyncStorageOperations,
} from '../files/files-storage-operations.js';
import {
  credentialHitFile,
  EMPTY_DIRECTORY,
  WORKER_FILES_CONTAIN_SECRET,
  WorkspaceCollectionRecoveryCauseSchema,
  type WorkspaceSnapshotPair,
  WorkspaceSnapshotPairSchema,
} from '../files/workspace-collect-wire.js';
import type { WorkspaceCollectionIdentity } from '../files/workspace-snapshot-chain.js';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import type { workspaceTarget } from '../storage/workspace-target.js';
import type { AttachedWorkerGitSourceState } from './execution-turn-storage-ops.js';

function unknownStart(reason: string): OperationError {
  return new OperationError(
    'recovery_required',
    `${reason} Core did not start the Worker, because it could not tell its changes later. Start a new Task.`,
    409
  );
}

/**
 * Accepts the files with which a new directory begins. Every later change is compared with them.
 *
 * The session of the Worker made the directory: with the checkout of one commit, or empty. Core takes
 * nothing else as a beginning, so that no file that somebody else left there looks like accepted work.
 */
export async function acceptFirstFiles(
  dataRoot: string,
  target: Awaited<ReturnType<typeof workspaceTarget>>,
  input: {
    readonly identity: WorkspaceCollectionIdentity;
    /** The commit that the package names, or null for an empty directory. */
    readonly commit: string | null;
    /** The commit that the Worker checked out now, or null when it checked out none. */
    readonly checkedOut: string | null;
    /** Whether an earlier Worker already worked in this directory without a cursor. */
    readonly hasEarlierWorkers?: boolean | undefined;
    /** Whether earlier Workers in this directory used Git, had none, or could not be verified. */
    readonly earlierGitSourceState?: AttachedWorkerGitSourceState | undefined;
    /** Lets the Host read the directory. */
    readonly collect: () => Promise<Readonly<Record<string, unknown>>>;
  },
  signal: AbortSignal
): Promise<WorkspaceSnapshotPair> {
  const { identity, commit, checkedOut, hasEarlierWorkers, earlierGitSourceState, collect } = input;
  if (hasEarlierWorkers) {
    if (commit !== null || checkedOut !== null || earlierGitSourceState === 'git')
      throw unknownStart(
        'The earlier directory already has Git work, and Core has no record of the commit with which it began.'
      );
    if (earlierGitSourceState === 'unknown')
      throw unknownStart(
        'The earlier directory already has work whose repository source Core cannot verify, and Core has no record of the commit with which it began.'
      );
    const publish = (baseline: FilesBaselinePublishInput) =>
      getCoreStorageClient(dataRoot).write(
        target,
        filesSyncStorageOperations.ops.baselinePublish,
        { workspaceId: identity.workspaceId, caller: CORE_CALLER, baseline },
        { signal }
      );
    await publish({ action: 'initialize', identity });
    await publish({
      action: 'accept',
      identity,
      head: EMPTY_DIRECTORY,
      expectedTree: EMPTY_DIRECTORY.tree,
      acceptedCommit: null,
    });
    return EMPTY_DIRECTORY;
  }
  if (commit !== null && checkedOut === null)
    throw unknownStart('The Worker did not report which commit of the repository it checked out.');
  if (commit !== null && checkedOut !== commit)
    throw unknownStart('The Worker checked out another commit of the repository.');
  const publish = (baseline: FilesBaselinePublishInput) =>
    getCoreStorageClient(dataRoot).write(
      target,
      filesSyncStorageOperations.ops.baselinePublish,
      { workspaceId: identity.workspaceId, caller: CORE_CALLER, baseline },
      { signal }
    );
  await publish({ action: 'initialize', identity });
  const report = await collect();
  const { outcome, head, cause } = report;
  if (outcome === 'credential_hit') {
    const file = credentialHitFile(report);
    throw new OperationError(
      WORKER_FILES_CONTAIN_SECRET,
      `The repository contains a secret that this Agent gets, so the Worker did not start.${file ? ` The Host found it in ${JSON.stringify(file)}.` : ''} Remove the secret from the repository, or give the Agent another one.`,
      409
    );
  }
  const first = WorkspaceSnapshotPairSchema.safeParse(head);
  if (outcome !== 'baseline' || !first.success) {
    const reason = WorkspaceCollectionRecoveryCauseSchema.safeParse(cause);
    if (reason.success && reason.data === 'candidate_too_large') {
      throw new OperationError(
        'workspace_collection_failed',
        'The files of the repository are more than 256 MiB together, so the Worker did not start. Use a repository with less content, or remove large files from it.',
        409
      );
    }
    throw new OperationError(
      'workspace_collection_failed',
      `The Host could not read the directory of the Worker, so the Worker did not start.${reason.success ? ` Its reason is ${reason.data}.` : ''}`,
      409
    );
  }
  if (commit === null && first.data.tree !== EMPTY_DIRECTORY.tree)
    throw unknownStart('The new directory of the Worker already had files.');
  await publish({
    action: 'accept',
    identity,
    head: first.data,
    expectedTree: commit === null ? EMPTY_DIRECTORY.tree : null,
    acceptedCommit: commit,
  });
  return first.data;
}
