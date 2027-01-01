import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { WorkerTaskError } from '../storage/file-worker-error.js';
import {
  findAgentEnvironmentPackageSnapshotInWorker,
  listExportableAgentEnvironmentPackageSnapshotsInWorker,
  readAgentEnvironmentPackageSnapshotByIdInWorker,
  recordAgentEnvironmentPackageSnapshotInWorker,
  serializeAepSnapshotRecord,
} from './aep-snapshot-worker-ops.js';
import {
  AgentEnvironmentSnapshotPreparationError,
  AgentEnvironmentSnapshotReadError,
} from './agent-environment-snapshot-errors.js';
import { type ReadTranscriptInput, readWorkerTranscript } from './worker-transcript-reading.js';

export const runtimeFileHandlers = {
  async 'record-aep-snapshot'(request: {
    readonly workspaceId: string;
    readonly databasePath: string;
    readonly environmentPackage: AgentEnvironmentPackage;
    readonly createdAt: string;
  }) {
    try {
      const record = await recordAgentEnvironmentPackageSnapshotInWorker(
        { workspaceId: request.workspaceId, databasePath: request.databasePath },
        { environmentPackage: request.environmentPackage, createdAt: request.createdAt }
      );
      return serializeAepSnapshotRecord(record);
    } catch (error) {
      if (error instanceof AgentEnvironmentSnapshotPreparationError) {
        throw new WorkerTaskError('invalid_request', 'aep_snapshot_preparation_error', {
          cause: error,
        });
      }
      if (error instanceof AgentEnvironmentSnapshotReadError) {
        throw new WorkerTaskError('not_found', 'aep_snapshot_read_error', { cause: error });
      }
      throw error;
    }
  },

  async 'find-aep-snapshot'(request: {
    readonly workspaceId: string;
    readonly databasePath: string;
    readonly launchId: string;
    readonly snapshotId: string;
  }) {
    try {
      const record = await findAgentEnvironmentPackageSnapshotInWorker(
        { workspaceId: request.workspaceId, databasePath: request.databasePath },
        { launchId: request.launchId, snapshotId: request.snapshotId }
      );
      return record ? serializeAepSnapshotRecord(record) : null;
    } catch (error) {
      if (error instanceof AgentEnvironmentSnapshotReadError) {
        throw new WorkerTaskError('not_found', 'aep_snapshot_read_error', { cause: error });
      }
      throw error;
    }
  },

  async 'list-aep-snapshots'(request: {
    readonly workspaceId: string;
    readonly databasePath: string;
    readonly threadIds?: readonly string[] | undefined;
    readonly turnId?: string | undefined;
  }) {
    try {
      const records = await listExportableAgentEnvironmentPackageSnapshotsInWorker({
        workspaceId: request.workspaceId,
        databasePath: request.databasePath,
        threadIds: request.threadIds,
        turnId: request.turnId,
      });
      return records.map(serializeAepSnapshotRecord);
    } catch (error) {
      if (error instanceof AgentEnvironmentSnapshotReadError) {
        throw new WorkerTaskError('not_found', 'aep_snapshot_read_error', { cause: error });
      }
      throw error;
    }
  },

  async 'read-aep-snapshot-by-id'(request: {
    readonly workspaceId: string;
    readonly databasePath: string;
    readonly threadIds?: readonly string[] | undefined;
    readonly snapshotId: string;
  }) {
    try {
      const record = await readAgentEnvironmentPackageSnapshotByIdInWorker(
        {
          workspaceId: request.workspaceId,
          databasePath: request.databasePath,
          threadIds: request.threadIds,
        },
        request.snapshotId
      );
      return record ? serializeAepSnapshotRecord(record) : null;
    } catch (error) {
      if (error instanceof AgentEnvironmentSnapshotReadError) {
        throw new WorkerTaskError('not_found', 'aep_snapshot_read_error', { cause: error });
      }
      throw error;
    }
  },

  'read-worker-transcript'(request: { readonly transcript: ReadTranscriptInput }) {
    return readWorkerTranscript(request.transcript);
  },
};
