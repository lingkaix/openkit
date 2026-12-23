import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { canonicalJsonText } from '@openkit/protocol';
import type { WorkspaceMaterializationRecord } from '@openkit/protocol/retained';
import { workspaceFilesRoot } from '../artifacts.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { fileWorkerMeasureFiles, fileWorkerReadText } from '../storage/file-worker-client.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { findTakenContextOffMain } from '../storage/worker-checkpoint-storage-ops.js';
import type { WorkspaceHandoff } from '../storage/workspace-handoff-read.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';
import { findAgentEnvironmentPackageSnapshotOffMain } from './aep-snapshot-store.js';
import { getTurnMetadata, type WorkspaceHistoryScope } from './work-history.js';
import {
  contextPathRef,
  digestOf,
  digestOfPlaced,
  type KeptContext,
  placedFiles,
  readKeptContext,
} from './worker-context-format.js';

/*
 * What one Worker got to read. Before its start, Core keeps the files, two records of Files that name
 * their place, and the record beside the package: they say what was placed. Only the answer of the
 * Worker to its start shows that it took the package; the checkpoint of its Turn then names it.
 */

/** Where the Worker has its files. */
export interface WorkerPlace {
  readonly backendKind: WorkspaceMaterializationRecord['backendKind'];
  readonly backendSessionId: string;
  /** When the Turn of the Worker started. */
  readonly startedAt: string;
}

const inputIds = (packageSnapshotId: string, inputId: string) => ({
  workspaceInputSnapshotId: `wis_${packageSnapshotId}_${inputId}`,
  workspaceMaterializationRecordId: `wmr_${packageSnapshotId}_${inputId}`,
});

export const handoffIds = (packageSnapshotId: string, turnId: string) =>
  inputIds(packageSnapshotId, `context_${turnId}`);

/**
 * What Files keeps of each input of a Worker: what it was, and where it was placed for the Worker.
 */
function handoffsOf(
  { snapshotId, scope: { workspaceId }, workspace, backend }: AgentEnvironmentPackage,
  { backendKind, backendSessionId, startedAt }: WorkerPlace
): WorkspaceHandoff[] {
  const { requiredCapabilities } = backend;
  return workspace.inputs.map(({ id, access, source, target, materialization }) => {
    const ids = inputIds(snapshotId, id);
    const isRepository = source.kind === 'git';
    const base = {
      commit: isRepository && typeof source.commit === 'string' ? source.commit : null,
      contentDigest:
        typeof materialization?.contentDigest === 'string' ? materialization.contentDigest : null,
    };
    const shared = {
      workspaceId,
      strategy: isRepository ? ('git' as const) : ('filesystem' as const),
      ...(isRepository && typeof source.sourceId === 'string' ? { sourceId: source.sourceId } : {}),
      base,
      createdAt: startedAt,
    };
    return {
      input: {
        ...shared,
        id: ids.workspaceInputSnapshotId,
        resourceId: id,
        resourceKind: isRepository ? 'git_repository' : 'filesystem',
        pathScope: [id],
        writableRoots: access === 'read-write' ? [id] : [],
        ignoredPaths: [],
        generatedFiles: [],
        backend: {
          kind: backendKind,
          label: `${backendKind} worker backend`,
          capabilitySummary: [...requiredCapabilities],
        },
      },
      materialization: {
        ...shared,
        id: ids.workspaceMaterializationRecordId,
        inputSnapshotId: ids.workspaceInputSnapshotId,
        packageSnapshotId: snapshotId,
        materializedRootRef: target,
        backendKind,
        workerSessionId: backendSessionId,
        policyDigest: digestOf(
          canonicalJsonText({ backendKind, packageSnapshotId: snapshotId, requiredCapabilities })
        ),
        readinessEvidence: [{ kind: 'sandbox.created', ref: backendSessionId }],
      },
    };
  });
}

/** Records that the inputs of a Worker are in its place. */
export async function recordInputHandoff(
  { dataRoot, signal }: WorkspaceHistoryScope,
  environmentPackage: AgentEnvironmentPackage,
  place: WorkerPlace
): Promise<void> {
  const { workspaceId } = environmentPackage.scope;
  const handoffs = handoffsOf(environmentPackage, place);
  await getCoreStorageClient(dataRoot).write(
    await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal }),
    filesSyncStorageOperations.ops.backendHandoffRecord,
    {
      workspaceId,
      caller: CORE_CALLER,
      inputSnapshots: handoffs.map(({ input }) => input),
      materializationRecords: handoffs.map(({ materialization }) => materialization),
    },
    { signal }
  );
}

/**
 * Names the Context Package that the Worker of a Turn started with.
 *
 * Null for a Turn without a Worker, and while nothing shows that its Worker started. What is lost
 * later does not change what the Worker got; a copy of the Workspace notices the loss.
 */
export async function readTakenContext(
  scope: WorkspaceHistoryScope,
  { threadId, turnId }: { readonly threadId: string; readonly turnId: string }
): Promise<string | null> {
  const { dataRoot, signal } = scope;
  const { workspaceId } = scope.owner;
  const taken = await findTakenContextOffMain(dataRoot, { workspaceId, turnId }, signal);
  if (taken?.threadId !== threadId) return null;
  if (taken.digest) return taken.digest;
  // The start is not on record: an earlier release, or a crash around it. The record of what was placed names the package.
  const directory = join(workspaceFilesRoot(scope), contextPathRef(threadId, turnId));
  const [record, index] = await Promise.all(
    [`${directory}.json`, join(directory, 'package.json')].map((path) =>
      fileWorkerReadText(path, { optional: true, signal })
    )
  );
  if (!record?.text || !index?.text) return null;
  const context = readKeptContext(record.text, index.text);
  // An imported record tells what another deployment did.
  return context && !String(context.record.requestId).startsWith('import-lineage:')
    ? context.digest
    : null;
}
