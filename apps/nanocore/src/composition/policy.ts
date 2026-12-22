import { compareCodeUnits, PermissionDecisionIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { OperationError } from '../operation-error.js';
import {
  listServerPermissionDecisionsOffMain,
  listWorkspacePermissionDecisionsOffMain,
} from '../policy/permission-decisions.js';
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

/** Policy: retained permission decision reads and off-Main authorization evidence. */
export function createPolicyModule({ dataRoot }: CoreServices): CoreModule {
  return {
    owner: 'Policy',
    operations: {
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
