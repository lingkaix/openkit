import type { ENVIRONMENT_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { z } from 'zod';
import { listThreads, workspaceHistory } from '../history/work-history.js';
import type { FamilyImplementations } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import type { StorageCaller } from '../storage/storage-caller.js';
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

  /** The records of a Workspace that belong to the Threads of one caller. */
  async function recordsOf(workspaceId: string, caller: StorageCaller, signal?: AbortSignal) {
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
    const threads = await listThreads({
      ...workspaceHistory(dataRoot, workspaceId, caller),
      signal,
    });
    return {
      workspaceId,
      databasePath: target.dbPath,
      threadIds: threads.map(({ id }) => id),
    };
  }

  return {
    'environment.snapshot-list': async (input, context) => {
      try {
        const scope = await recordsOf(input.workspaceId, context.caller, context.signal);
        const items = await listExportableAgentEnvironmentPackageSnapshotsOffMain(
          { ...scope, turnId: input.turnId },
          context.signal
        );
        return { items };
      } catch (error) {
        snapshotFailure(error);
      }
    },
    'environment.snapshot-read': async (input, context) => {
      try {
        const record = await readAgentEnvironmentPackageSnapshotByIdOffMain(
          await recordsOf(input.workspaceId, context.caller, context.signal),
          input.snapshotId,
          context.signal
        );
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
