import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJsonText } from '@openkit/protocol';
import type { WorkspaceMaterializationRecord } from '@openkit/protocol/retained';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { workspaceFilesRoot } from '../artifacts.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { fileWorkerMeasureFiles, fileWorkerReadText } from '../storage/file-worker-client.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import type { WorkspaceHandoff } from '../storage/workspace-handoff-read.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';
import type { WorkspaceHistoryScope } from './work-history.js';
import {
  contextPathRef,
  digestOf,
  digestOfPlaced,
  placedFiles,
  readKeptContext,
} from './worker-context-format.js';

/*
 * The proof of what one Worker got to read. It has three parts: the files that Core kept, two records
 * of Files that name the place where the Worker had them, and the record beside the package. The last
 * one is written last. A reader takes nothing for delivered unless all three still agree.
 */

/** The facts of a record that say which Worker had which package. */
interface ContextLineage {
  readonly workspaceId: string;
  readonly turnId: string;
  readonly launchId: string;
  readonly packageSnapshotId: string;
}

/** Where the Worker has its files. */
export interface ContextPlace {
  readonly backendKind: WorkspaceMaterializationRecord['backendKind'];
  readonly backendSessionId: string;
  readonly requiredCapabilities: readonly string[];
  /** When the Turn of the Worker started. */
  readonly startedAt: string;
}

export const handoffIds = (packageSnapshotId: string, turnId: string) => ({
  workspaceInputSnapshotId: `wis_${packageSnapshotId}_context_${turnId}`,
  workspaceMaterializationRecordId: `wmr_${packageSnapshotId}_context_${turnId}`,
});

/** What the two records of Files say about one package, whatever its Host is. */
function handoffFacts(
  { workspaceId, turnId, launchId, packageSnapshotId }: ContextLineage,
  contentDigest: string
) {
  const ids = handoffIds(packageSnapshotId, turnId);
  const base = { commit: null, contentDigest };
  return {
    input: {
      id: ids.workspaceInputSnapshotId,
      workspaceId,
      resourceId: `context_${turnId}`,
      resourceKind: 'filesystem' as const,
      strategy: 'filesystem' as const,
      pathScope: [`context_${turnId}`],
      writableRoots: [],
      ignoredPaths: [],
      generatedFiles: [],
      base,
    },
    materialization: {
      id: ids.workspaceMaterializationRecordId,
      inputSnapshotId: ids.workspaceInputSnapshotId,
      workspaceId,
      packageSnapshotId,
      strategy: 'filesystem' as const,
      materializedRootRef: workerSessionInputPaths(launchId).contextRoot,
      base,
    },
  };
}

/** Records that the files of a package are in the place of the Worker. */
export async function recordContextHandoff(
  { dataRoot, signal }: WorkspaceHistoryScope,
  { contentDigest, ...lineage }: ContextLineage & { readonly contentDigest: string },
  { backendKind, backendSessionId, requiredCapabilities, startedAt }: ContextPlace
): Promise<void> {
  const { workspaceId, packageSnapshotId } = lineage;
  const { input, materialization } = handoffFacts(lineage, contentDigest);
  await getCoreStorageClient(dataRoot).write(
    await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal }),
    filesSyncStorageOperations.ops.backendHandoffRecord,
    {
      workspaceId,
      caller: CORE_CALLER,
      inputSnapshots: [
        {
          ...input,
          backend: {
            kind: backendKind,
            label: `${backendKind} worker backend`,
            capabilitySummary: [...requiredCapabilities],
          },
          createdAt: startedAt,
        },
      ],
      materializationRecords: [
        {
          ...materialization,
          backendKind,
          workerSessionId: backendSessionId,
          policyDigest: digestOf(
            canonicalJsonText({ backendKind, packageSnapshotId, requiredCapabilities })
          ),
          readinessEvidence: [{ kind: 'sandbox.created', ref: backendSessionId }],
          createdAt: startedAt,
        },
      ],
    },
    { signal }
  );
}

const contains = (stored: object, expected: object) =>
  Object.entries(expected).every(([name, value]) =>
    isDeepStrictEqual((stored as Record<string, unknown>)[name], value)
  );

/**
 * Names the package that the Worker of a Turn got, when Core can still prove it.
 *
 * Null for a Turn without a Worker, and when a part of the proof is missing or changed. It reads what
 * was kept and never builds a package again from what the notebook says now.
 */
export async function readDeliveredContext(
  scope: WorkspaceHistoryScope,
  { threadId, turnId }: { readonly threadId: string; readonly turnId: string }
): Promise<string | null> {
  const { dataRoot, signal } = scope;
  const { workspaceId } = scope.owner;
  const directory = join(workspaceFilesRoot(scope), contextPathRef(threadId, turnId));
  try {
    const kept = await fileWorkerReadText(`${directory}.json`, { optional: true, signal });
    if (!kept.text) return null;
    const index = await fileWorkerReadText(join(directory, 'package.json'), { signal });
    const context = readKeptContext(kept.text, index.text ?? '');
    if (!context || !contains(context.record, { workspaceId, threadId, turnId })) return null;
    const { record, sources, files, digest } = context;
    // An imported record tells what another deployment did.
    if (String(record.requestId).startsWith('import-lineage:')) return null;
    const found = await fileWorkerMeasureFiles(
      files.map(({ path }) => join(directory, path)),
      signal
    );
    if (
      !files.every(
        ({ byteLength, contentDigest }, position) =>
          found[position]?.byteLength === byteLength &&
          found[position]?.contentDigest === contentDigest
      )
    )
      return null;

    const handoff = (await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal }),
      filesSyncStorageOperations.ops.syncList,
      {
        workspaceId,
        caller: CORE_CALLER,
        query: {
          kind: 'handoff',
          materializationRecordId: String(record.workspaceMaterializationRecordId),
        },
      },
      { signal }
    )) as WorkspaceHandoff | null;
    const expected = handoffFacts(
      record as unknown as ContextLineage,
      digestOfPlaced(placedFiles(files, sources))
    );
    return handoff &&
      contains(handoff.input, expected.input) &&
      contains(handoff.materialization, expected.materialization)
      ? digest
      : null;
  } catch {
    // A part that is gone or cannot be read proves nothing.
    signal?.throwIfAborted();
    return null;
  }
}
