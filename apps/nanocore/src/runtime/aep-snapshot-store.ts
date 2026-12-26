import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import {
  AgentEnvironmentSnapshotPreparationError,
  AgentEnvironmentSnapshotReadError,
} from '../storage/agent-environment-snapshot-errors.js';
import {
  FileWorkerError,
  fileWorkerFindAepSnapshot,
  fileWorkerListAepSnapshots,
  fileWorkerReadAepSnapshotById,
  fileWorkerRecordAepSnapshot,
} from '../storage/file-worker-client.js';
import type { SerializedAepSnapshotRecord } from '../storage/file-worker-protocol.js';
import type {
  AgentEnvironmentPackageSnapshotReadRecord,
  AgentEnvironmentPackageSnapshotRecord,
} from './aep-snapshot-worker-ops.js';

export { admittedPolicyDigest } from './aep-snapshot-worker-ops.js';
export {
  type AgentEnvironmentPackageSnapshotReadRecord,
  type AgentEnvironmentPackageSnapshotRecord,
  AgentEnvironmentSnapshotPreparationError,
  AgentEnvironmentSnapshotReadError,
};

function attachRetainedSnapshot(
  serialized: SerializedAepSnapshotRecord
): AgentEnvironmentPackageSnapshotReadRecord {
  const record: AgentEnvironmentPackageSnapshotRecord = { ...serialized.record };
  return Object.defineProperty(record, 'retainedSnapshot', {
    value: serialized.retainedSnapshot,
  }) as AgentEnvironmentPackageSnapshotReadRecord;
}

function mapAepWorkerError(error: unknown): never {
  if (error instanceof FileWorkerError) {
    if (error.code === 'invalid_request' && error.message === 'aep_snapshot_preparation_error') {
      throw new AgentEnvironmentSnapshotPreparationError({ cause: error });
    }
    if (error.code === 'not_found' && error.message === 'aep_snapshot_read_error') {
      throw new AgentEnvironmentSnapshotReadError({ cause: error });
    }
  }
  throw error;
}

/** Persists one redacted AEP snapshot off-Main inside the shared file worker. */
export async function recordAgentEnvironmentPackageSnapshotOffMain(
  scope: { readonly workspaceId: string; readonly databasePath: string },
  input: { readonly environmentPackage: AgentEnvironmentPackage; readonly createdAt: string },
  signal?: AbortSignal
): Promise<AgentEnvironmentPackageSnapshotRecord> {
  try {
    const serialized = await fileWorkerRecordAepSnapshot(
      {
        workspaceId: scope.workspaceId,
        databasePath: scope.databasePath,
        environmentPackage: input.environmentPackage,
        createdAt: input.createdAt,
      },
      signal
    );
    return attachRetainedSnapshot(serialized);
  } catch (error) {
    mapAepWorkerError(error);
  }
}

/** Reads the snapshot of one launch off-Main inside the shared file worker, or answers null when absent. */
export async function findAgentEnvironmentPackageSnapshotOffMain(
  scope: { readonly workspaceId: string; readonly databasePath: string },
  { launchId, snapshotId }: { readonly launchId: string; readonly snapshotId: string },
  signal?: AbortSignal
): Promise<AgentEnvironmentPackageSnapshotReadRecord | null> {
  try {
    const serialized = await fileWorkerFindAepSnapshot(
      {
        workspaceId: scope.workspaceId,
        databasePath: scope.databasePath,
        launchId,
        snapshotId,
      },
      signal
    );
    return serialized ? attachRetainedSnapshot(serialized) : null;
  } catch (error) {
    mapAepWorkerError(error);
  }
}

/** Lists redacted AEP snapshots off-Main inside the shared file worker in stable order, of the given Threads or of all, and of one Turn when it is given. */
export async function listExportableAgentEnvironmentPackageSnapshotsOffMain(
  scope: {
    readonly workspaceId: string;
    readonly databasePath: string;
    readonly threadIds?: readonly string[] | undefined;
    readonly turnId?: string | undefined;
  },
  signal?: AbortSignal
): Promise<AgentEnvironmentPackageSnapshotReadRecord[]> {
  try {
    const items = await fileWorkerListAepSnapshots(
      {
        workspaceId: scope.workspaceId,
        databasePath: scope.databasePath,
        threadIds: scope.threadIds,
        turnId: scope.turnId,
      },
      signal
    );
    return items.map(attachRetainedSnapshot);
  } catch (error) {
    mapAepWorkerError(error);
  }
}

/** Reads a single redacted AEP snapshot by id off-Main inside the shared file worker, of the given Threads or of all. */
export async function readAgentEnvironmentPackageSnapshotByIdOffMain(
  scope: {
    readonly workspaceId: string;
    readonly databasePath: string;
    readonly threadIds?: readonly string[] | undefined;
  },
  snapshotId: string,
  signal?: AbortSignal
): Promise<AgentEnvironmentPackageSnapshotReadRecord | null> {
  try {
    const serialized = await fileWorkerReadAepSnapshotById(
      {
        workspaceId: scope.workspaceId,
        databasePath: scope.databasePath,
        threadIds: scope.threadIds,
        snapshotId,
      },
      signal
    );
    return serialized ? attachRetainedSnapshot(serialized) : null;
  } catch (error) {
    mapAepWorkerError(error);
  }
}
