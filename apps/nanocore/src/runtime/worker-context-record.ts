import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { canonicalJsonText } from '@openkit/protocol';
import type { WorkspaceMaterializationRecord } from '@openkit/protocol/retained';
import { workspaceFilesRoot } from '../artifacts.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { fileWorkerMeasureFiles, fileWorkerReadText } from '../storage/file-worker-client.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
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
 * The proof of what one Worker got to read. It has three parts: the files that Core kept, two records
 * of Files that name the place where the Worker had them, and the record beside the package. The last
 * one is written last. A reader takes nothing for delivered unless all three still agree.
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
 * What Files keeps of each input of a Worker: what it was, and where the Worker had it. The package of
 * the launch and the place decide every value, so a reader can work them out again.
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

const contains = (stored: object, expected: object) =>
  Object.entries(expected).every(([name, value]) =>
    isDeepStrictEqual((stored as Record<string, unknown>)[name], value)
  );

const isSame = (left: object, right: object) =>
  canonicalJsonText(left) === canonicalJsonText(right);

/** Whether the launch, the start of the Turn and both records of Files say the same of one package. */
function agrees(
  { record, files, sources }: KeptContext,
  launch: AgentEnvironmentPackage,
  startedAt: string,
  stored: WorkspaceHandoff
): boolean {
  const { workspaceId, threadId, turnId, launchId, requestId, packageSnapshotId } = record;
  const { workerSessionId, readinessEvidence, backendKind } = stored.materialization;
  const [expected] = handoffsOf(launch, {
    backendKind,
    backendSessionId: workerSessionId,
    startedAt,
  }).filter(({ input }) => input.resourceId === `context_${turnId}`);
  return (
    launch.snapshotId === packageSnapshotId &&
    contains(launch.scope, { workspaceId, threadId, turnId, launchId, requestId }) &&
    expected !== undefined &&
    expected.input.base.contentDigest === digestOfPlaced(placedFiles(files, sources)) &&
    isSame(stored.input, expected.input) &&
    // A place can have been proved in more than one way. Each proof of a Sandbox names this one.
    readinessEvidence.length > 0 &&
    readinessEvidence.every(
      ({ kind, ref }) => !kind.startsWith('sandbox.') || ref === workerSessionId
    ) &&
    isSame(stored.materialization, { ...expected.materialization, readinessEvidence })
  );
}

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
    const { record, files, digest } = context;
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

    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
    const [handoff, launch, turn] = await Promise.all([
      getCoreStorageClient(dataRoot).read(
        target,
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
      ) as Promise<WorkspaceHandoff | null>,
      findAgentEnvironmentPackageSnapshotOffMain(
        { workspaceId, databasePath: target.dbPath },
        { launchId: String(record.launchId), snapshotId: String(record.packageSnapshotId) },
        signal
      ),
      getTurnMetadata(scope, turnId),
    ]);
    return handoff && launch && agrees(context, launch.snapshot, turn.startedAt ?? '', handoff)
      ? digest
      : null;
  } catch {
    // A part that is gone or cannot be read proves nothing.
    signal?.throwIfAborted();
    return null;
  }
}
