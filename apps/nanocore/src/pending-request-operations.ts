import type { PENDING_REQUEST_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { ApprovalRequestSchema, PendingRequestOutcomeSchema } from '@openkit/protocol';
import { z } from 'zod';
import { requireExactEffect } from './approval-effect.js';
import type { Actor } from './auth/identity.js';
import { KernelCommandError } from './generative-kernel/errors.js';
import { KnowledgePageValidationError } from './knowledge/okf.js';
import type { OperationImplementations } from './operation-contract.js';
import {
  IdempotencyKeyConflictError,
  OperationError,
  TurnStartValidationError,
  WORKSPACE_ACCESS_DENIED,
} from './operation-error.js';
import { type CapturedCall, runCapturedCall } from './runtime/approved-commands.js';
import {
  answerGate,
  type GateActorAuthority,
  type GateReadCaller,
  type GateRecord,
  getGate,
  isCommandIntentApproval,
  type PendingRequestRecord,
  preflightPendingRequest,
  projectApprovalRequest,
  projectGateOutcome,
  readGateLineage,
  respondGate,
  withdrawGate,
} from './runtime/gate.js';
import { deliverOutcomes } from './runtime/gate-delivery.js';
import { PendingRequestCommandError } from './runtime/pending-request-error.js';
import type { StorageDbTarget } from './storage/core-write-entry.js';

export type { GateActorAuthority, GateRecord, PendingRequestRecord };

/** Resolves the active selected Workspace SQLite target (path + generation) for off-Main Gate ops. */
export type ResolveWorkspaceStorageTarget = (
  workspaceId: string
) => StorageDbTarget<'workspace'> | Promise<StorageDbTarget<'workspace'>>;

/** Evaluates live deciding authority on Main from authenticated Actor + Core/Policy state. */
export type EvaluateGateActorAuthority = (input: {
  readonly actor: Actor;
  readonly workspaceId: string;
  readonly policyOperation: 'approval.respond';
}) => GateActorAuthority | Promise<GateActorAuthority>;

/**
 * Proves with current facts that `actor` may approve the command that a request asks for.
 *
 * It returns only when the command may run. Everything else is a refusal, also a record that the
 * owner does not recognize.
 */
export type CommandIntentCheck = (record: GateRecord, actor: Actor) => Promise<void>;

/** The check of each command, by the operation that its request names. */
export type CommandIntentChecks = Readonly<Record<string, CommandIntentCheck>>;

/** Hands a command request to the owner of the command. A request without a command passes. */
export function createCommandIntentCheck(checks: CommandIntentChecks): CommandIntentCheck {
  return async (record, actor) => {
    if (!isCommandIntentApproval(record)) return;
    const operation = record.governedIntent?.operation;
    if (typeof operation !== 'string' || !Object.hasOwn(checks, operation))
      throw new OperationError(
        'pending_request_check_unavailable',
        'The command of this request cannot be checked now.',
        503
      );
    await checks[operation]!(record, actor);
  };
}

/** Tells whether an owner's check passes. A refusal is an answer; a failure to check is not. */
export async function passesCommandIntentCheck(check: () => Promise<void>): Promise<boolean> {
  try {
    await check();
    return true;
  } catch (error) {
    if (error instanceof PendingRequestCommandError || error instanceof OperationError)
      return false;
    throw error;
  }
}

export interface PendingRequestOperationDependencies {
  readonly dataRoot: string;
  readonly resolveWorkspaceTarget: ResolveWorkspaceStorageTarget;
  readonly evaluateActorAuthority: EvaluateGateActorAuthority;
  readonly checkCommandIntent: CommandIntentCheck;
  readonly capturedCall: CapturedCall;
}

/**
 * Joins `approval.respond`, `question.answer`, and `pending-request.withdraw` directly onto the
 * single generic off-Main write transport and table-driven lifecycle runner (`runtime/gate.ts`).
 *
 * Supplies real deciding authority (responsibility, current administrator eligibility, Policy) and
 * independent version/generation evidence under admission. Zero `FsStore`, zero per-domain worker
 * messages, zero Main-thread SQLite I/O.
 */
export function createPendingRequestOperationImplementations({
  dataRoot,
  resolveWorkspaceTarget,
  evaluateActorAuthority,
  checkCommandIntent,
  capturedCall,
}: PendingRequestOperationDependencies) {
  return {
    'approval.respond': async (input, context) => {
      const actor = context.actor as Actor;
      try {
        const target = await resolveWorkspaceTarget(input.workspaceId);
        const authority = async () => {
          const current = await evaluateActorAuthority({
            actor,
            workspaceId: input.workspaceId,
            policyOperation: 'approval.respond',
          });
          if (!current.policyPermits)
            throw new OperationError(
              WORKSPACE_ACCESS_DENIED.code,
              WORKSPACE_ACCESS_DENIED.message,
              WORKSPACE_ACCESS_DENIED.status
            );
          return current;
        };
        const actorAuthority = await authority();
        const caller: GateReadCaller = { actorId: actor.userId, actorAuthority };
        const lineage = await readGateLineage(dataRoot, target, input.approvalRequestId, caller);
        if (!lineage || lineage.workspaceId !== input.workspaceId) {
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            WORKSPACE_ACCESS_DENIED.message,
            WORKSPACE_ACCESS_DENIED.status
          );
        }
        let decidingAuthority = actorAuthority;
        if (input.decision === 'granted' && lineage.state === 'pending') {
          const current = await getGate(dataRoot, target, input.approvalRequestId, caller);
          if (current) {
            // Only a person who may decide learns why it cannot be granted. The write refuses others.
            if (
              current.responsibleUserId === actor.userId ||
              actorAuthority.isDeploymentAdministrator
            )
              await requireExactEffect(dataRoot, current);
            // Last, because the write goes out in the same step: a change that completes after these
            // reads, and all work that starts after such a change, comes after this decision.
            await Promise.all([checkCommandIntent(current, actor), context.recheckAdmission?.()]);
            decidingAuthority = await authority();
          }
        }
        const { record, replayed } = await respondGate(dataRoot, target, {
          channelProof: context.channelProof,
          approvalRequestId: input.approvalRequestId,
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          turnId: input.turnId,
          decision: input.decision,
          actorId: actor.userId,
          actorAuthority: decidingAuthority,
          decidingCredential: actor,
          requestId: input.requestId,
          expectedUpdatedAt: lineage.updatedAt,
          expectedGeneration: target.generation,
          expectedTurnRevision: lineage.parentTurnRevision ?? 0,
        });
        if (!replayed && record.serverId !== null && record.claim === 'claimed')
          await runCapturedCall(dataRoot, record, capturedCall);
        await deliverOutcomes(dataRoot, record.workspaceId, record.threadId);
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
        const target = await resolveWorkspaceTarget(input.workspaceId);
        const actorAuthority = await evaluateActorAuthority({
          actor,
          workspaceId: input.workspaceId,
          policyOperation: 'approval.respond',
        });
        if (!actorAuthority.policyPermits) {
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            WORKSPACE_ACCESS_DENIED.message,
            WORKSPACE_ACCESS_DENIED.status
          );
        }
        const caller: GateReadCaller = { actorId: actor.userId, actorAuthority };
        const lineage = await readGateLineage(dataRoot, target, input.userInputRequestId, caller);
        if (!lineage || lineage.workspaceId !== input.workspaceId) {
          throw new PendingRequestCommandError(
            'recovery_required',
            'The pending request is missing.',
            409
          );
        }
        const { record } = await answerGate(dataRoot, target, {
          channelProof: context.channelProof,
          userInputRequestId: input.userInputRequestId,
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          answers: input.answers,
          actorId: actor.userId,
          actorAuthority,
          decidingCredential: actor,
          requestId: input.requestId,
          expectedUpdatedAt: lineage.updatedAt,
          expectedGeneration: target.generation,
          expectedTurnRevision: lineage.parentTurnRevision ?? 0,
        });
        await deliverOutcomes(dataRoot, record.workspaceId, record.threadId);
        return PendingRequestOutcomeSchema.parse(projectGateOutcome(record));
      } catch (error) {
        throw pendingCommandFailure(error, 'user_input_answer_failed');
      }
    },

    'pending-request.withdraw': async (input, context) => {
      const actor = context.actor as Actor;
      try {
        const target = await resolveWorkspaceTarget(input.workspaceId);
        const actorAuthority = await evaluateActorAuthority({
          actor,
          workspaceId: input.workspaceId,
          policyOperation: 'approval.respond',
        });
        if (!actorAuthority.policyPermits) {
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            WORKSPACE_ACCESS_DENIED.message,
            WORKSPACE_ACCESS_DENIED.status
          );
        }
        const caller: GateReadCaller = { actorId: actor.userId, actorAuthority };
        const lineage = await readGateLineage(dataRoot, target, input.pendingRequestId, caller);
        if (!lineage || lineage.workspaceId !== input.workspaceId) {
          throw new PendingRequestCommandError(
            'recovery_required',
            'The pending request is missing.',
            409
          );
        }
        const { record } = await withdrawGate(dataRoot, target, {
          pendingRequestId: input.pendingRequestId,
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          actorId: actor.userId,
          actorAuthority,
          requestId: input.requestId,
          expectedUpdatedAt: lineage.updatedAt,
          expectedGeneration: target.generation,
          expectedTurnRevision: lineage.parentTurnRevision ?? 0,
        });
        await deliverOutcomes(dataRoot, record.workspaceId, record.threadId);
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

/** Reads selected-Workspace caller-authorized minimal Gate lineage off the Main loop. */
export async function readPendingOperationLineage(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  childId: string,
  caller: GateReadCaller
) {
  return readGateLineage(dataRoot, target, childId, caller);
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
