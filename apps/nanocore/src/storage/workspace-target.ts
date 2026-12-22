import { join } from 'node:path';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { getCoreStorageClient, type StorageDbTarget } from './core-write-entry.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
} from './core-write-operation-table.js';
import {
  coreDbPath,
  lightAppDbPath,
  serverStoragePath,
  userDbPath,
  workspaceGenerationPath,
} from './fs-layout.js';

/** Current database selection of one Workspace, as the Core registry records it. */
interface WorkspaceDatabaseSelection {
  readonly lifecycleState: string;
  readonly generation: number | null;
}

/**
 * Internal database selection lookup. It decides no access: the operation that then runs on the
 * selected database authorizes its own caller, and the worker re-checks the selected generation.
 */
export const workspaceTargetOperations = defineOwnerStorageOperations('Workspace', {
  selection: {
    kind: 'read',
    op: 'workspace.database-selection',
    families: ['core'],
    validateInput: (payload: unknown): { readonly workspaceId: string } => {
      const workspaceId = (payload as { workspaceId?: unknown } | null)?.workspaceId;
      if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Workspace',
          check: 'workspace-id',
          stage: 'validate',
        });
      }
      return { workspaceId };
    },
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as WorkspaceDatabaseSelection | null,
    handler: (ctx, input: { readonly workspaceId: string }): WorkspaceDatabaseSelection | null =>
      ctx.tx.get<{ lifecycleState: string; generation: number | null }>(
        `SELECT lifecycle_state AS lifecycleState, active_db_generation AS generation
         FROM workspace_registry WHERE workspace_id = ?`,
        input.workspaceId
      ) ?? null,
  },
});

/** Core database target. */
export function coreTarget(dataRoot: string): StorageDbTarget<'core'> {
  return { dbKey: 'core', dbPath: coreDbPath(dataRoot), scope: 'core' };
}

/** One User's database target. */
export function userTarget(dataRoot: string, userId: string): StorageDbTarget<'user'> {
  return { dbKey: `user:${userId}`, dbPath: userDbPath(dataRoot, userId), scope: 'user' };
}

/** NanoHost database target. */
export function nanohostTarget(dataRoot: string): StorageDbTarget<'nanohost'> {
  return {
    dbKey: 'nanohost',
    dbPath: serverStoragePath(dataRoot, 'nanohost'),
    scope: 'nanohost',
  };
}

/** One Light App's database target. */
export function lightAppTarget(
  dataRoot: string,
  workspaceId: string,
  appId: string
): StorageDbTarget<'app'> {
  return {
    dbKey: `app:${workspaceId}:${appId}`,
    dbPath: lightAppDbPath(dataRoot, workspaceId, appId),
    scope: 'app',
  };
}

/**
 * Resolves the current database target of one active Workspace.
 *
 * Resolve once per operation and do not keep the result: a generation switch makes an old target
 * fail with `precondition`. An unknown or deleted Workspace is refused like a denied one; a Workspace that is
 * not active is refused as frozen. With `access: 'read'` an archiving or archived Workspace resolves
 * too; the worker still refuses a write on it.
 */
export async function workspaceTarget(
  dataRoot: string,
  workspaceId: string,
  options: {
    readonly access?: 'read' | 'write' | undefined;
    readonly signal?: AbortSignal | undefined;
  } = {}
): Promise<StorageDbTarget<'workspace'>> {
  const selection = await getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    workspaceTargetOperations.ops.selection,
    { workspaceId },
    { signal: options.signal }
  );
  if (!selection || selection.lifecycleState === 'deleted') {
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  }
  const admitted =
    selection.lifecycleState === 'active' ||
    (options.access === 'read' &&
      (selection.lifecycleState === 'archiving' || selection.lifecycleState === 'archived'));
  if (!admitted || selection.generation === null) {
    throw new OperationError('workspace_frozen', 'Workspace is temporarily frozen.', 409);
  }
  return {
    dbKey: `workspace:${workspaceId}`,
    dbPath: workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      selection.generation
    ),
    scope: 'workspace',
    generation: selection.generation,
  };
}
