import type { PENDING_REQUEST_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { ApprovalRequestSchema, PendingRequestOutcomeSchema } from '@openkit/protocol';
import { z } from 'zod';
import type { Actor } from './auth/identity.js';
import { KernelCommandError } from './generative-kernel/errors.js';
import { KnowledgePageValidationError } from './knowledge/okf.js';
import type { OperationImplementations } from './operation-contract.js';
import {
  IdempotencyKeyConflictError,
  OperationError,
  TurnStartValidationError,
} from './operation-error.js';
import {
  answerGate,
  type GateRecord,
  type PendingRequestRecord,
  preflightPendingRequest,
  projectApprovalRequest,
  projectGateOutcome,
  readGateLineage,
  respondGate,
  withdrawGate,
  workspaceStorageTarget,
} from './runtime/gate.js';
import { PendingRequestCommandError } from './runtime/pending-request-error.js';
import type { StorageDbTarget } from './storage/core-write-entry.js';

export type { GateRecord, PendingRequestRecord };

/** Resolves the active Workspace SQLite target for off-Main Gate reads and writes. */
export type ResolveWorkspaceStorageTarget = (workspaceId: string) => StorageDbTarget;

/**
 * Joins `approval.respond`, `question.answer`, and `pending-request.withdraw` directly onto the
 * single generic off-Main write transport and table-driven lifecycle runner (`runtime/gate.ts`).
 *
 * Zero `FsStore`, zero per-domain worker messages, zero Main-thread SQLite I/O.
 */
export function createPendingRequestOperationImplementations({
  dataRoot,
  resolveWorkspaceTarget,
}: {
  readonly dataRoot: string;
  readonly resolveWorkspaceTarget: ResolveWorkspaceStorageTarget;
}) {
  return {
    'approval.respond': async (input, context) => {
      const actor = context.actor as Actor;
      try {
        const target = resolveWorkspaceTarget(input.workspaceId);
        const { record } = await respondGate(dataRoot, target, {
          approvalRequestId: input.approvalRequestId,
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          turnId: input.turnId,
          decision: input.decision,
          actorId: actor.userId,
          requestId: input.requestId,
        });
        const projected = projectApprovalRequest(record);
        if (!projected) {
          throw new PendingRequestCommandError(
            'recovery_required',
            'The approval projection is missing.',
            409
          );
        }
        return ApprovalRequestSchema.parse(projected);
      } catch (error) {
        throw pendingCommandFailure(error, 'approval_respond_failed');
      }
    },

    'question.answer': async (input, context) => {
      const actor = context.actor as Actor;
      try {
        const target = resolveWorkspaceTarget(input.workspaceId);
        const { record } = await answerGate(dataRoot, target, {
          userInputRequestId: input.userInputRequestId,
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          answers: input.answers,
          actorId: actor.userId,
          requestId: input.requestId,
        });
        return PendingRequestOutcomeSchema.parse(projectGateOutcome(record));
      } catch (error) {
        throw pendingCommandFailure(error, 'user_input_answer_failed');
      }
    },

    'pending-request.withdraw': async (input, context) => {
      const actor = context.actor as Actor;
      try {
        const target = resolveWorkspaceTarget(input.workspaceId);
        const { record } = await withdrawGate(dataRoot, target, {
          pendingRequestId: input.pendingRequestId,
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          actorId: actor.userId,
          requestId: input.requestId,
        });
        return PendingRequestOutcomeSchema.parse(projectGateOutcome(record));
      } catch (error) {
        throw pendingCommandFailure(error, 'pending_request_withdraw_failed');
      }
    },
  } satisfies Pick<OperationImplementations, keyof typeof PENDING_REQUEST_OPERATION_DEFINITIONS>;
}

/** Preserves the command owner's typed refusal and its previous fallback code and status. */
function pendingCommandFailure(error: unknown, code: string): OperationError {
  if (
    error instanceof PendingRequestCommandError ||
    error instanceof IdempotencyKeyConflictError ||
    error instanceof KernelCommandError ||
    error instanceof TurnStartValidationError ||
    error instanceof KnowledgePageValidationError
  ) {
    return new OperationError(error.code, error.message, error.status, { cause: error });
  }
  if (error instanceof OperationError) return error;
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return new OperationError(code, error.message, 404, { cause: error });
  }
  throw error;
}

/** Reads selected-Workspace minimal Gate lineage off the Main loop. */
export async function readPendingOperationLineage(
  dataRoot: string,
  workspaceId: string,
  workspaceDbPath: string,
  childId: string
) {
  return readGateLineage(dataRoot, workspaceStorageTarget(workspaceId, workspaceDbPath), childId);
}

/** Pending-owned Tool preflight translates only its known command refusal. */
export function preflightPendingToolRequest(
  ...args: Parameters<typeof preflightPendingRequest>
): ReturnType<typeof preflightPendingRequest> {
  try {
    return preflightPendingRequest(...args);
  } catch (error) {
    if (error instanceof PendingRequestCommandError) {
      throw new OperationError(error.code, error.message, error.status, { cause: error });
    }
    throw error;
  }
}
