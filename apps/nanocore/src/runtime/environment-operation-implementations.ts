import type { ENVIRONMENT_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { z } from 'zod';
import type { FamilyImplementations } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  AgentEnvironmentSnapshotReadError,
  listExportableAgentEnvironmentPackageSnapshotsOffMain,
  readAgentEnvironmentPackageSnapshotByIdOffMain,
} from './aep-snapshot-store.js';

/** Reads the existing redacted AEP snapshot ledger off-Main through the shared file worker. */
export function createEnvironmentOperationImplementations(dependencies: {
  readonly dataRoot: string;
}) {
  const { dataRoot } = dependencies;

  async function list(workspaceId: string, signal?: AbortSignal) {
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
    return listExportableAgentEnvironmentPackageSnapshotsOffMain(
      { workspaceId, databasePath: target.dbPath },
      signal
    );
  }

  async function readOne(workspaceId: string, snapshotId: string, signal?: AbortSignal) {
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
    return readAgentEnvironmentPackageSnapshotByIdOffMain(
      { workspaceId, databasePath: target.dbPath },
      snapshotId,
      signal
    );
  }

  return {
    'environment.snapshot-list': async (input, context) => {
      try {
        return { items: await list(input.workspaceId, context.signal) };
      } catch (error) {
        snapshotFailure(error);
      }
    },
    'environment.snapshot-read': async (input, context) => {
      try {
        const record = await readOne(input.workspaceId, input.snapshotId, context.signal);
        if (!record || record.workspaceId !== input.workspaceId) {
          throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
        }
        return record;
      } catch (error) {
        snapshotFailure(error);
      }
    },
  } satisfies FamilyImplementations<typeof ENVIRONMENT_OPERATION_DEFINITIONS>;
}

/** Preserves decoder redaction without treating unexpected exceptions as missing snapshots. */
function snapshotFailure(error: unknown): never {
  if (
    error instanceof AgentEnvironmentSnapshotReadError ||
    error instanceof SyntaxError ||
    error instanceof z.ZodError
  ) {
    throw new OperationError('not_found', 'The retained record could not be read.', 404, {
      cause: error,
    });
  }
  throw error;
}
