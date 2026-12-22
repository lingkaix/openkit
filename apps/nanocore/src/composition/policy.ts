import { compareCodeUnits, PermissionDecisionIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { OperationError } from '../operation-error.js';
import {
  listServerPermissionDecisionsOffMain,
  listWorkspacePermissionDecisionsOffMain,
} from '../policy/permission-decisions.js';
import { createResourcePolicyOperationImplementations } from '../policy/resource-policy-operations.js';
import { checkResourcePolicyCommandIntentAsync } from '../policy/resource-policy-requests.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import type { CoreModule, CoreServices } from './core-module.js';

const workspacePermissionCursorSchema = z.tuple([
  z.literal('permission.workspace-list'),
  WorkspaceIdSchema,
  z.string().datetime(),
  PermissionDecisionIdSchema,
]);

const serverPermissionCursorSchema = z.tuple([
  z.literal('permission.server-list'),
  z.string().datetime(),
  PermissionDecisionIdSchema,
]);

function comparePermissionDecisionPositions(
  left: { createdAt: string; decisionId: string },
  right: { createdAt: string; decisionId: string }
): number {
  return (
    compareCodeUnits(right.createdAt, left.createdAt) ||
    compareCodeUnits(right.decisionId, left.decisionId)
  );
}

function decodeWorkspacePermissionCursor(cursor: string | undefined, workspaceId: string) {
  if (cursor === undefined) return undefined;
  try {
    const bytes = Buffer.from(cursor, 'base64url');
    const position = workspacePermissionCursorSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (bytes.toString('base64url') !== cursor || position[1] !== workspaceId) {
      throw new Error('Invalid permission decision continuation.');
    }
    return { createdAt: position[2], decisionId: position[3] };
  } catch (cause) {
    throw new OperationError('invalid_request', 'Invalid permission decision continuation.', 400, {
      cause,
    });
  }
}

function decodeServerPermissionCursor(cursor: string | undefined) {
  if (cursor === undefined) return undefined;
  try {
    const bytes = Buffer.from(cursor, 'base64url');
    const position = serverPermissionCursorSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (bytes.toString('base64url') !== cursor) {
      throw new Error('Invalid permission decision continuation.');
    }
    return { createdAt: position[1], decisionId: position[2] };
  } catch (cause) {
    throw new OperationError('invalid_request', 'Invalid permission decision continuation.', 400, {
      cause,
    });
  }
}

function policyReadFailure(error: unknown): never {
  if (error instanceof OperationError) throw error;
  if (error instanceof StorageOperationRefusalError) {
    throw new OperationError(error.code, error.message, error.status, { cause: error });
  }
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    throw new OperationError('not_found', 'The retained record could not be read.', 404, {
      cause: error,
    });
  }
  if (error instanceof StoreRecordNotFoundError) {
    throw new OperationError('not_found', error.message, 404, { cause: error });
  }
  throw error;
}

/** Policy: retained permission decision reads, governed Workspace resource Policy, and off-Main authorization evidence. */
export function createPolicyModule({ dataRoot, runtimeConfig }: CoreServices): CoreModule {
  const filesForActor = (actor: Actor, workspaceId: string) =>
    new RuntimeConfigFileService({
      actor: { kind: 'user', id: actor.userId },
      dataRoot,
      userId: actor.userId,
      workspaceIds: [workspaceId],
      runtimeConfigManager: runtimeConfig,
      readRuntimeConfigStatus: () => runtimeConfig.status(),
    });
  const resourcePolicyOps = createResourcePolicyOperationImplementations({
    dataRoot,
    runtimeConfigOperations: {
      manager: runtimeConfig,
      filesForActor,
    },
  });
  return {
    owner: 'Policy',
    commandIntentChecks: {
      'workspace.resource-access-change': (record, actor) =>
        checkResourcePolicyCommandIntentAsync(
          {
            dataRoot,
            manager: runtimeConfig,
            files: filesForActor(actor, record.workspaceId),
          },
          record,
          actor
        ),
    },
    operations: {
      ...resourcePolicyOps,
      'permission.workspace-list': async (input, context) => {
        try {
          const workspaceId = input.workspaceId;
          const position = decodeWorkspacePermissionCursor(input.cursor, workspaceId);
          const remaining = (
            await listWorkspacePermissionDecisionsOffMain(dataRoot, workspaceId, context.caller)
          )
            .map((decision) => ({
              ...decision,
              ownerScope: 'workspace' as const,
              workspaceId,
            }))
            .sort(comparePermissionDecisionPositions)
            .filter(
              (decision) => !position || comparePermissionDecisionPositions(decision, position) > 0
            );
          const permissionDecisions =
            input.limit === undefined ? remaining : remaining.slice(0, input.limit);
          const last = permissionDecisions.at(-1);
          return {
            workspaceId,
            permissionDecisions,
            nextCursor:
              last && permissionDecisions.length < remaining.length
                ? Buffer.from(
                    JSON.stringify([
                      'permission.workspace-list',
                      workspaceId,
                      last.createdAt,
                      last.decisionId,
                    ])
                  ).toString('base64url')
                : null,
          };
        } catch (error) {
          policyReadFailure(error);
        }
      },
      'permission.server-list': async (input, context) => {
        try {
          const position = decodeServerPermissionCursor(input.cursor);
          const remaining = (await listServerPermissionDecisionsOffMain(dataRoot, context.caller))
            .map((decision) => ({
              ...decision,
              ownerScope: 'server' as const,
              workspaceId: null,
            }))
            .sort(comparePermissionDecisionPositions)
            .filter(
              (decision) => !position || comparePermissionDecisionPositions(decision, position) > 0
            );
          const permissionDecisions =
            input.limit === undefined ? remaining : remaining.slice(0, input.limit);
          const last = permissionDecisions.at(-1);
          return {
            permissionDecisions,
            nextCursor:
              last && permissionDecisions.length < remaining.length
                ? Buffer.from(
                    JSON.stringify(['permission.server-list', last.createdAt, last.decisionId])
                  ).toString('base64url')
                : null,
          };
        } catch (error) {
          policyReadFailure(error);
        }
      },
    },
  };
}
