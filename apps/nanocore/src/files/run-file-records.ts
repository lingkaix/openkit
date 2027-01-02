import type { TurnDeliveredFiles } from '@openkit/app-api-schemas';
import type {
  WorkspaceInputSnapshot,
  WorkspaceMaterializationRecord,
} from '@openkit/protocol/retained';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  type FilesBaselinePublishInput,
  filesSyncStorageOperations,
} from './files-storage-operations.js';

export type { FilesBaselinePublishInput };

/** Records the input snapshots and materialization records handed off to a Worker run. */
export async function recordRunInputHandoff(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly inputSnapshots: readonly WorkspaceInputSnapshot[];
    readonly materializationRecords: readonly WorkspaceMaterializationRecord[];
  },
  signal?: AbortSignal
): Promise<void> {
  await getCoreStorageClient(dataRoot).write(
    await workspaceTarget(dataRoot, input.workspaceId, { access: 'write', signal }),
    filesSyncStorageOperations.ops.backendHandoffRecord,
    {
      workspaceId: input.workspaceId,
      caller: CORE_CALLER,
      inputSnapshots: [...input.inputSnapshots],
      materializationRecords: [...input.materializationRecords],
    },
    { signal }
  );
}

/** Publishes a Worker directory baseline transition against an already-resolved Workspace target. */
export async function publishRunBaseline(
  dataRoot: string,
  target: Awaited<ReturnType<typeof workspaceTarget>>,
  baseline: FilesBaselinePublishInput,
  signal?: AbortSignal
): Promise<{ readonly ok: true; readonly moved?: boolean | undefined }> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    filesSyncStorageOperations.ops.baselinePublish,
    { workspaceId: baseline.identity.workspaceId, caller: CORE_CALLER, baseline },
    { signal }
  );
  return value;
}

/** Lists Worker launch IDs that still have uncollected files in one Workspace. */
export async function listUncollectedRunLaunches(
  dataRoot: string,
  workspaceId: string
): Promise<readonly string[]> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  const uncollected = (await getCoreStorageClient(dataRoot).read(
    target,
    filesSyncStorageOperations.ops.captureRead,
    {
      workspaceId,
      caller: CORE_CALLER,
      query: { kind: 'uncollected-launches' },
    }
  )) as { readonly launchIds: readonly string[] };
  return uncollected.launchIds;
}

/** Reads the files a Worker delivered during one Turn for an authorized caller. */
export async function readTurnDeliveries(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly threadId: string;
    readonly turnId: string;
    readonly mayReadArtifacts: boolean;
  },
  options?: { readonly signal?: AbortSignal | undefined }
): Promise<TurnDeliveredFiles> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read' });
  const delivered = await getCoreStorageClient(dataRoot).read(
    target,
    filesSyncStorageOperations.ops.syncList,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      query: {
        kind: 'turn-deliveries',
        threadId: input.threadId,
        turnId: input.turnId,
        mayReadArtifacts: input.mayReadArtifacts,
      },
    },
    options
  );
  return delivered as TurnDeliveredFiles;
}
