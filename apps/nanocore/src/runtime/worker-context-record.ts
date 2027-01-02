import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { canonicalJsonText, LaunchIdSchema } from '@openkit/protocol';
import type {
  ArtifactMaterialProposal,
  WorkspaceMaterializationRecord,
} from '@openkit/protocol/retained';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { workspaceFilesRoot } from '../files/artifacts.js';
import { filesSyncStorageOperations } from '../files/files-storage-operations.js';
import type { WorkspaceHandoff } from '../files/workspace-handoff-read.js';
import type { WorkspaceHistoryScope } from '../history/work-history.js';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { fileWorkerMeasureFiles, fileWorkerReadText } from '../storage/file-worker-client.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  AgentEnvironmentSnapshotReadError,
  findAgentEnvironmentPackageSnapshotOffMain,
} from './aep-snapshot-store.js';
import { getWorkerBackendSessionByPackageOffMain } from './worker-backend-session-storage-ops.js';
import {
  findTakenContextOffMain,
  listTakenContextsOffMain,
} from './worker-checkpoint-storage-ops.js';
import {
  contextPathRef,
  digestOf,
  type KeptContext,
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
  const context = await readPlaced(scope, taken);
  // An imported record tells what another deployment did.
  return context && !isImported(context) ? context.digest : null;
}

/** The exact initiating Item of a verified Worker start. Missing evidence leaves the Item unabridged. */
export async function readVerifiedWorkerRequest(
  scope: WorkspaceHistoryScope,
  turn: { readonly threadId: string; readonly turnId: string }
): Promise<KeptContext['request']> {
  const { dataRoot, signal, owner } = scope;
  const { workspaceId } = owner;
  const { threadId, turnId } = turn;
  try {
    const context = await readPlaced(scope, turn);
    if (!context?.request || isImported(context)) return null;
    const { record } = context;
    const { packageSnapshotId, launchId } = record;
    if (
      record.workspaceId !== workspaceId ||
      record.threadId !== threadId ||
      record.turnId !== turnId ||
      typeof packageSnapshotId !== 'string' ||
      !packageSnapshotId ||
      typeof launchId !== 'string' ||
      !LaunchIdSchema.safeParse(launchId).success
    )
      return null;

    const ids = handoffIds(packageSnapshotId, turnId);
    if (
      record.workspaceInputSnapshotId !== ids.workspaceInputSnapshotId ||
      record.workspaceMaterializationRecordId !== ids.workspaceMaterializationRecordId
    )
      return null;
    const taken = await findTakenContextOffMain(
      dataRoot,
      { workspaceId, turnId, delivery: { threadId, launchId, packageSnapshotId, ...ids } },
      signal
    );
    if (
      !taken?.delivery ||
      (taken.digest !== null && taken.digest !== context.digest) ||
      (taken.delivery.checkpointRequestId !== null &&
        taken.delivery.checkpointRequestId !== record.requestId)
    )
      return null;

    signal?.throwIfAborted();
    const backend = await getWorkerBackendSessionByPackageOffMain(dataRoot, packageSnapshotId);
    signal?.throwIfAborted();
    if (
      !backend ||
      backend.workspaceId !== workspaceId ||
      backend.threadId !== threadId ||
      backend.turnId !== turnId ||
      backend.launchId !== launchId ||
      backend.backendKind !== taken.delivery.handoff.materialization.backendKind ||
      backend.workspaceHandoffState !== 'complete'
    )
      return null;
    const { dbPath: databasePath } = await workspaceTarget(dataRoot, workspaceId, {
      access: 'read',
      signal,
    });
    const launch = await findAgentEnvironmentPackageSnapshotOffMain(
      { workspaceId, databasePath },
      { launchId, snapshotId: packageSnapshotId },
      signal
    );
    if (
      !launch ||
      launch.threadId !== threadId ||
      launch.turnId !== turnId ||
      launch.backendKind !== backend.backendKind
    )
      return null;

    const inputId = `context_${turnId}`;
    const inputs = launch.snapshot.workspace.inputs.filter(({ id }) => id === inputId);
    const [input] = inputs;
    if (
      inputs.length !== 1 ||
      !input ||
      input.kind !== 'generated' ||
      input.source.kind !== 'generated' ||
      input.source.pathRef !== contextPathRef(threadId, turnId) ||
      input.target !== workerSessionInputPaths(launchId).contextRoot ||
      input.access !== 'read-only' ||
      input.materialization?.strategy !== 'filesystem' ||
      input.materialization.slotId !== 'context' ||
      input.materialization.contentDigest !== context.placedDigest
    )
      return null;

    // Use the writer's exact projection, including the frozen capabilities and the original start time.
    const expected = handoffsOf(launch.snapshot, {
      backendKind: taken.delivery.handoff.materialization.backendKind,
      backendSessionId: backend.backendSessionId,
      startedAt: taken.delivery.startedAt,
    }).find(({ input }) => input.id === ids.workspaceInputSnapshotId);
    if (!isDeepStrictEqual(expected, taken.delivery.handoff)) return null;
    await requireFiles(scope, turn, context);
    return context.request;
  } catch (error) {
    signal?.throwIfAborted();
    if (
      error instanceof AgentEnvironmentSnapshotReadError ||
      (error instanceof OperationError && error.code === 'recovery_required')
    )
      return null;
    throw error;
  }
}

/**
 * Names the revisions of one Material that the Workers of a Thread got: the last one, and the one of
 * the Worker that works now. It keeps no fact of its own; the packages that the Workers took say it.
 */
export async function readGivenMaterial(
  scope: WorkspaceHistoryScope,
  threadId: string,
  materialId: string
): Promise<{ readonly last: string | null; readonly current: string | null }> {
  const { dataRoot, signal } = scope;
  const { workspaceId } = scope.owner;
  for (const taken of await listTakenContextsOffMain(dataRoot, { workspaceId, threadId }, signal)) {
    const context = await readPlaced(scope, taken);
    // Another revision, or none, would be a guess when what the Worker took is lost.
    if (!context && !taken.wasPlaced) continue;
    if (!context || (taken.digest && context.digest !== taken.digest)) throw unreadable();
    const given = context.materials.find((one) => one.materialId === materialId)?.revisionId;
    if (!given) continue;
    await requireFiles(scope, taken, context);
    return { last: given, current: taken.isUnfinished && !isImported(context) ? given : null };
  }
  return { last: null, current: null };
}

/** The Material revision that a Worker proposes to follow. Its own Turn must have got exactly that one. */
export async function requireGivenMaterial(
  scope: WorkspaceHistoryScope,
  turn: { readonly threadId: string; readonly turnId: string },
  proposal: ArtifactMaterialProposal
): Promise<{ readonly mediaType: string }> {
  const context = await readPlaced(scope, turn);
  if (!context) throw unreadable();
  const given = context.materials.find(
    ({ materialId, revisionId, contentDigest }) =>
      materialId === proposal.materialId &&
      revisionId === proposal.baseRevisionId &&
      contentDigest === proposal.baseContentDigest
  );
  if (given) return given;
  throw new OperationError(
    'invalid_request',
    'This Turn did not receive that revision of the Material. Copy materialId, revisionId and contentDigest from materialSelections in package.json. Without one there, submit the file without materialProposal.',
    400
  );
}

const unreadable = (cause?: unknown) =>
  new OperationError(
    'recovery_required',
    'What a Worker of this Thread got to read cannot be read any more.',
    409,
    { cause }
  );

/** A file that is damaged, or that something else took the place of, is lost like one that is gone. */
const isLost = (error: unknown): never => {
  if ((error as { code?: unknown } | null)?.code === 'recovery_required') throw unreadable(error);
  throw error;
};

/** Proves that Core still has each file of a package with the bytes that the Worker got. */
async function requireFiles(
  scope: WorkspaceHistoryScope,
  { threadId, turnId }: { readonly threadId: string; readonly turnId: string },
  { files }: KeptContext
): Promise<void> {
  const directory = join(workspaceFilesRoot(scope), contextPathRef(threadId, turnId));
  const measured = await fileWorkerMeasureFiles(
    files.map(({ path }) => join(directory, path)),
    scope.signal
  ).catch(isLost);
  if (files.some((file, index) => file.contentDigest !== measured[index]?.contentDigest))
    throw unreadable();
}

const isImported = ({ record }: KeptContext) =>
  String(record.requestId).startsWith('import-lineage:');

/** Reads the package that Core placed for the Worker of one Turn. Null when it is not complete. */
async function readPlaced(
  scope: WorkspaceHistoryScope,
  { threadId, turnId }: { readonly threadId: string; readonly turnId: string }
): Promise<KeptContext | null> {
  const directory = join(workspaceFilesRoot(scope), contextPathRef(threadId, turnId));
  const [record, index] = await Promise.all(
    [`${directory}.json`, join(directory, 'package.json')].map((path) =>
      fileWorkerReadText(path, { optional: true, signal: scope.signal })
    )
  ).catch(isLost);
  return record?.text && index?.text ? readKeptContext(record.text, index.text) : null;
}
