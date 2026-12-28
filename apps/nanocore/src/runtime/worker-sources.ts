import { isDeepStrictEqual } from 'node:util';
import {
  type AgentEnvironmentPackage,
  requireCredentialFreeHttpsGitLocator,
  resolveWorkspaceDataSourceReference,
  type WorkspaceDataSource,
} from '@openkit/config-schema';
import type { Thread } from '@openkit/protocol';
import type { MaterializedWorkspaceRoot } from '@openkit/protocol/retained';
import type { AgentManifest } from '../agents/manifest.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import type { WorkspaceSnapshotCursor } from '../files/workspace-snapshot-chain.js';
import { getThread, type HistoryScope } from '../history/work-history.js';
import { OperationError } from '../operation-error.js';
import { requireScopedPolicy } from '../policy/admitted-document.js';
import {
  hasUnprovedWorkspaceSourcePolicy,
  requireWorkspaceRepositoryLocator,
  WORKSPACE_REPOSITORY_SOURCE,
  workspaceRepositorySource,
} from '../workspace/repository-source.js';
import type { AttachedWorkerGitSourceState } from './execution-turn-storage-ops.js';

/*
 * The repository that a Worker works on.
 *
 * It is the one that its Agent names, or else the one that is attached to the Workspace. The Worker
 * checks out exactly one commit from a public address into its own directory. Core refuses everything
 * that the Worker cannot do, with the reason; it never starts a Worker that lacks a named source.
 */

/** One repository as the package tells it to the Worker. The directory of the Worker is its target. */
export type WorkerSource = Omit<
  AgentEnvironmentPackage['workspace']['inputs'][number],
  'target'
> & {
  readonly source: {
    readonly url: string;
    readonly commit: string;
    readonly catalogEntryDigest: string;
  };
};

/** Where a Worker finds its repository, in the terms of the queue. Its package names the exact place. */
const WORKER_DIRECTORY = '/workspace/openkit';

const REMOVE_THE_ATTACHMENT =
  'An operator can remove the attached repository entry in Settings → Configuration and reload configuration. Then start a new Task.';
const CHANGE_THE_SOURCE =
  'Ask an operator to correct this source in Settings → Configuration, or to remove it from the Agent. Then start a new Task.';

function blocked(reason: string, exit: string, cause?: unknown): never {
  throw new OperationError('workspace_data_source_blocked', `${reason} ${exit}`, 409, { cause });
}

/** Reads the Thread and every Thread above it, because a Policy for one of them also applies here. */
async function threadScopes(scope: HistoryScope, threadId: string): Promise<readonly string[]> {
  const scopes: string[] = [];
  let next: Thread['parentThreadId'] = threadId;
  while (next && !scopes.includes(next)) {
    scopes.push(next);
    next = (await getThread(scope, next)).parentThreadId;
  }
  return scopes;
}

type Selection = { readonly inputId: string; readonly sourceRef: string } | null;

/** The one source that the Agent names, or null when it names none. */
function authoredSelection(agent: AgentManifest): Selection {
  const inputs = agent.workspace?.inputs ?? [];
  const [input] = inputs;
  if (!input) return null;
  const { id, sourceRef, access, ...constraints } = input;
  if (inputs.length > 1) blocked('A Worker works on one source at a time.', CHANGE_THE_SOURCE);
  if (!id || !sourceRef || Object.keys(constraints).length > 0)
    blocked('This source input has a constraint that a Worker cannot keep.', CHANGE_THE_SOURCE);
  if (access !== 'read-write')
    blocked('A Worker can only check out a source that it may change.', CHANGE_THE_SOURCE);
  return { inputId: id, sourceRef };
}

/** Reads from the current configuration which repository this Worker works on, or null for none. */
export async function readWorkerSource(
  config: Pick<
    RuntimeConfigSnapshot,
    'openKitConfig' | 'workspaceConfigs' | 'workspaceDataSourceCatalogs'
  >,
  agent: AgentManifest,
  history: HistoryScope,
  { workspaceId, threadId }: { readonly workspaceId: string; readonly threadId: string }
): Promise<WorkerSource | null> {
  const catalog = config.workspaceDataSourceCatalogs.find(
    (entry) => entry.workspaceId === workspaceId
  )?.catalog;
  const authored = authoredSelection(agent);
  const attached: WorkspaceDataSource | undefined = authored
    ? undefined
    : workspaceRepositorySource(catalog);
  const sourceRef = authored?.sourceRef ?? attached?.id;
  if (!sourceRef) return null;
  const exit = attached ? REMOVE_THE_ATTACHMENT : CHANGE_THE_SOURCE;
  if (!catalog) blocked('This Workspace has no readable list of sources.', exit);

  const scopes = await threadScopes(history, threadId);
  const thread = { threadId, resolveThreadScopes: () => scopes };
  const { server, workspace } = await withWorkerWorkspaceMembership(
    history,
    { mode: 'workspace', workspaceId },
    () => requireScopedPolicy(history.dataRoot, workspaceId)
  );
  for (const policy of [server, workspace])
    if (hasUnprovedWorkspaceSourcePolicy(policy, workspaceId, thread))
      blocked('Core cannot prove that the current Policy permits this source.', exit);

  try {
    if (attached) requireWorkspaceRepositoryLocator(attached);
    const resolved = resolveWorkspaceDataSourceReference({
      catalog,
      sourceRef,
      access: 'read-write',
      slotKind: 'worktree',
    });
    if (resolved.sourceKind !== 'git' || resolved.vaultGrantRef)
      throw new Error('A Worker can only check out a public Git repository.');
    const { url, commit } = requireCredentialFreeHttpsGitLocator(resolved.locator);
    const { sourceId, catalogEntryDigest, sensitivity } = resolved;
    return {
      id:
        authored?.inputId ??
        `${WORKSPACE_REPOSITORY_SOURCE}-${catalogEntryDigest.slice('sha256:'.length)}`,
      kind: 'directory',
      access: 'read-write',
      materialization: { strategy: 'git' },
      source: { kind: 'git', sourceId, sourceRef, catalogEntryDigest, sensitivity, url, commit },
    };
  } catch (cause) {
    blocked(cause instanceof Error ? cause.message : 'This source is unavailable.', exit, cause);
  }
}

/**
 * Reads the source that a Task is accepted with, as its entry in the queue keeps it: one, or none.
 *
 * A Task can wait for its Worker, and the source may change in that time. A source that Core cannot use
 * is kept as none. The start of the Worker reads it again and then tells the reason to the person.
 */
export async function admitWorkerSource(
  config: Parameters<typeof readWorkerSource>[0] & Pick<RuntimeConfigSnapshot, 'agentManifests'>,
  agentId: string | null,
  history: HistoryScope,
  place: Parameters<typeof readWorkerSource>[3]
): Promise<AdmittedRoot[]> {
  const agent = config.agentManifests.find(({ id }) => id === agentId);
  if (!agent) return [];
  try {
    const source = await readWorkerSource(config, agent, history, place);
    return source ? [rootOf(source)] : [];
  } catch (error) {
    if (error instanceof OperationError && error.code === 'workspace_data_source_blocked')
      return [];
    throw error;
  }
}

type AdmittedRoot = Extract<MaterializedWorkspaceRoot, { sourceKind: 'remote-git' }> & {
  readonly catalogEntryDigest: string;
};

const rootOf = ({ id, source }: WorkerSource): AdmittedRoot => ({
  id,
  sourceKind: 'remote-git',
  sourceCommit: source.commit,
  catalogEntryDigest: source.catalogEntryDigest,
  workerPath: WORKER_DIRECTORY,
  access: 'read-write',
});

/** Requires that a Task works on the source that it was accepted with, or on none if it had none. */
export function assertAdmittedSource(admittedJson: string, source: WorkerSource | null): void {
  if (!isDeepStrictEqual(JSON.parse(admittedJson), source ? [rootOf(source)] : []))
    blocked(
      'The repository of this Task changed after the Task was accepted.',
      'Send the Task again to work with the current one.'
    );
}

/** Why a directory's existing files do not fit the repository commit asked for now. */
export interface DirectorySourceConflict {
  readonly reason: string;
  readonly exit: string;
}

/**
 * Checks whether a directory with existing files (or earlier Workers without a cursor) fits the
 * repository commit asked for now. Shared by `thread.read`'s earlier-directory offer and Task start.
 */
export function checkDirectorySourceCompatibility(
  requestedCommit: string | null,
  cursor: WorkspaceSnapshotCursor | null,
  earlier?: {
    readonly hadEarlierWorkers: boolean;
    readonly earlierGitSourceState: AttachedWorkerGitSourceState;
  }
): DirectorySourceConflict | null {
  if (!cursor) {
    if (
      earlier?.hadEarlierWorkers &&
      (requestedCommit !== null || earlier.earlierGitSourceState !== 'none')
    ) {
      return {
        reason:
          earlier.earlierGitSourceState === 'unknown' && requestedCommit === null
            ? 'The earlier directory already has work whose repository source Core cannot verify, and Core has no record of the commit with which it began.'
            : 'The earlier directory already has Git work, and Core has no record of the commit with which it began.',
        exit: 'Start a new Task to work in a new directory.',
      };
    }
    return null;
  }
  if (cursor.acceptedCommit === requestedCommit) return null;
  return {
    reason:
      cursor.acceptedCommit === null
        ? 'This Thread began its files without this repository, and Core does not mix the two.'
        : 'This Thread began its files with another commit of the repository than the attached one.',
    exit: requestedCommit
      ? 'Start a new Task to work on the attached commit.'
      : 'Start a new Task to work without a repository.',
  };
}

/**
 * Requires that a directory which already has files began with the commit that is asked for now.
 *
 * It keeps the work of the Thread, so it cannot move to another commit or leave its repository, and a
 * Worker must not be told that it works on something else than what is there.
 */
export function assertSourceFitsFiles(
  source: WorkerSource | null,
  cursor: WorkspaceSnapshotCursor | null,
  earlier?: {
    readonly hadEarlierWorkers: boolean;
    readonly earlierGitSourceState: AttachedWorkerGitSourceState;
  }
): void {
  const conflict = checkDirectorySourceCompatibility(
    source?.source.commit ?? null,
    cursor,
    earlier
  );
  if (conflict) blocked(conflict.reason, conflict.exit);
}

/** Requires that the configuration still names the source that the package carries. */
export function assertSameSource(planned: WorkerSource | null, current: WorkerSource | null): void {
  if (!isDeepStrictEqual(planned, current))
    blocked('The source of this Task changed while the Worker started.', 'Send the Task again.');
}
