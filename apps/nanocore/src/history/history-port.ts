import type {
  GoalView,
  OperationInput,
  ThreadTimelineInput,
  ThreadTimelineResponse,
} from '@openkit/app-api-schemas';
import type {
  CreateThreadRequestSchema,
  Item,
  PortOutcome,
  PortReadBackKey,
  PortRefusal,
  PortScope,
  Thread,
  WorkOwner,
} from '@openkit/protocol';
import type { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import type { GoalOperationId, GoalOwnerContext } from '../runtime/goal-owner.js';
import type {
  GrantEvaluation,
  GrantStepResult,
  PendingRequestActor,
  PendingRequestDisposition,
  PendingRequestRecord,
} from '../runtime/pending-requests.js';
import type { SecurityAlarmPublication } from '../security/publication.js';

/** Closed refusal codes returned by P06 `HistoryPort`. */
export type HistoryRefusalCode =
  | 'not_found'
  | 'access_denied'
  | 'invalid_request'
  | 'stale_plan_revision'
  | 'handoff_mismatch'
  | 'implicit_completion_forbidden'
  | 'second_active_turn_forbidden'
  | 'pending_claim_conflict'
  | 'idempotency_conflict'
  | 'security_publication_forbidden'
  | 'recovery_required';

/** Pending request decision input (`answer`, `deny`, or `withdraw`) bound to its workspace owner. */
export type HistoryPendingDecisionInput =
  | {
      readonly kind: 'answer';
      readonly workspaceId: string;
      readonly requestId: string;
      readonly actor: PendingRequestActor;
      readonly answers: Readonly<Record<string, readonly [string]>>;
      readonly now?: string;
      readonly decisionContext?: Actor;
    }
  | {
      readonly kind: 'deny';
      readonly workspaceId: string;
      readonly requestId: string;
      readonly actor: PendingRequestActor;
      readonly now?: string;
      readonly decisionContext?: Actor;
    }
  | {
      readonly kind: 'withdraw';
      readonly workspaceId: string;
      readonly requestId: string;
      readonly actor: PendingRequestActor;
      readonly now?: string;
    };

/** Captured approval grant claim or completion input enforcing single execution claim. */
export type HistoryGrantClaimInput =
  | {
      readonly stage: 'claim';
      readonly workspaceId: string;
      readonly requestId: string;
      readonly actor: PendingRequestActor;
      readonly expectedCallDigest?: string;
      readonly now?: string;
      readonly decisionContext?: Actor;
      readonly evaluate: () => GrantEvaluation;
    }
  | {
      readonly stage: 'finish';
      readonly workspaceId: string;
      readonly requestId: string;
      readonly disposition: Exclude<PendingRequestDisposition, 'denied-not-executed'>;
      readonly reason: string | null;
      readonly heldResult: unknown;
      readonly now?: string;
    };

/** Security finding read or publication request with zero automatic remediation authority. */
export type HistorySecurityFindingInput =
  | {
      readonly mode: 'read';
      readonly workspaceId: string;
      readonly threadId: string;
      readonly requestId: string;
    }
  | {
      readonly mode: 'publish';
      readonly workspaceId: string;
      readonly threadId: string;
      readonly requestId: string;
      readonly autoRemediate?: boolean;
    };

/**
 * P06 History public port (`apps/nanocore/src/history/index.ts`).
 * Owns Thread, Turn, Item timeline records, PendingRequest decisions and single-claim grants,
 * folded Work Goal/Plan/completion records, and folded Security finding publications.
 */
export interface HistoryPort {
  createThread(input: {
    readonly request: z.infer<typeof CreateThreadRequestSchema>;
    readonly actor: Actor;
  }): Promise<PortOutcome<Thread, HistoryRefusalCode>>;

  readThread(input: {
    readonly owner: WorkOwner;
    readonly threadId: string;
    readonly actor: Actor;
  }): Promise<PortOutcome<Thread, HistoryRefusalCode>>;

  readTimeline(input: {
    readonly request: ThreadTimelineInput;
    readonly actor: Actor;
    readonly recheckAdmission?: () => Promise<void>;
  }): Promise<PortOutcome<ThreadTimelineResponse, HistoryRefusalCode>>;

  appendItem(input: {
    readonly item: Item;
    readonly requestId: string;
  }): Promise<PortOutcome<Item, HistoryRefusalCode>>;

  decidePendingRequest(
    input: HistoryPendingDecisionInput
  ): Promise<PortOutcome<PendingRequestRecord, HistoryRefusalCode>>;

  claimApprovalGrant(
    input: HistoryGrantClaimInput
  ): Promise<PortOutcome<GrantStepResult | PendingRequestRecord, HistoryRefusalCode>>;

  executeGoalCommand<K extends Exclude<GoalOperationId, 'goal.read'>>(input: {
    readonly operation: K;
    readonly arguments: OperationInput<K>;
    readonly context: GoalOwnerContext & {
      readonly requesterKind?: 'person' | 'coordinator' | 'worker';
    };
  }): Promise<PortOutcome<GoalView, HistoryRefusalCode>>;

  readGoalView(input: {
    readonly workspaceId: string;
    readonly goalId: string;
  }): Promise<PortOutcome<GoalView, HistoryRefusalCode>>;

  recordSecurityFinding(
    input: HistorySecurityFindingInput
  ): Promise<PortOutcome<SecurityAlarmPublication | null, HistoryRefusalCode>>;
}

/** Handle-free narrow composition dependencies used to bind `HistoryPort`. */
export interface HistoryPortDependencies {
  createThread(request: z.infer<typeof CreateThreadRequestSchema>, actor: Actor): Promise<Thread>;
  readThread(owner: WorkOwner, threadId: string, actor: Actor): Promise<Thread>;
  readTimeline(
    request: ThreadTimelineInput,
    actor: Actor,
    recheckAdmission?: () => Promise<void>
  ): Promise<ThreadTimelineResponse>;
  appendItem(item: Item): Promise<Item>;
  decidePendingRequest(input: HistoryPendingDecisionInput): Promise<PendingRequestRecord | null>;
  claimApprovalGrant(
    input: HistoryGrantClaimInput
  ): Promise<GrantStepResult | PendingRequestRecord | null>;
  executeGoalCommand<K extends Exclude<GoalOperationId, 'goal.read'>>(
    operation: K,
    value: OperationInput<K>,
    context: GoalOwnerContext
  ): Promise<GoalView>;
  readGoalView(workspaceId: string, goalId: string): Promise<GoalView>;
  readSecurityFinding(input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly requestId: string;
  }): Promise<SecurityAlarmPublication | null>;
  publishSecurityFinding(input: {
    readonly requestId: string;
  }): Promise<
    | { readonly status: 'published'; readonly publication: SecurityAlarmPublication }
    | { readonly status: 'busy' }
  >;
  classifyFailure(error: unknown): {
    readonly status: 'refused-before-post' | 'unknown-after-post';
    readonly code: HistoryRefusalCode;
    readonly message: string;
  };
}

function makeHistoryRefusal(
  code: HistoryRefusalCode,
  message: string,
  requestId?: string,
  safeRecoveryAction?: string
): PortRefusal<HistoryRefusalCode> {
  return {
    code,
    message,
    owner: 'history',
    ...(requestId !== undefined ? { requestId } : {}),
    ...(safeRecoveryAction !== undefined ? { safeRecoveryAction } : {}),
  };
}

function makeHistoryReadBackKey(
  scope: PortScope,
  operation: string,
  requestId: string,
  correlationId?: string
): PortReadBackKey {
  return {
    owner: 'history',
    scope,
    operation,
    requestId,
    ...(correlationId !== undefined ? { correlationId } : {}),
  };
}

/** Binds P06 `HistoryPort` to existing Thread, PendingRequest, Goal, and Security owners. */
export function bindHistoryPort(dependencies: HistoryPortDependencies): HistoryPort {
  const settle = async <T>(
    scope: PortScope,
    operation: string,
    requestId: string,
    run: () => Promise<T>,
    correlationId?: string
  ): Promise<PortOutcome<T, HistoryRefusalCode>> => {
    try {
      const value = await run();
      return { status: 'committed', value };
    } catch (error) {
      const classified = dependencies.classifyFailure(error);
      if (classified.status === 'unknown-after-post') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeHistoryReadBackKey(scope, operation, requestId, correlationId),
          reason: classified.message,
        };
      }
      return {
        status: 'refused-before-post',
        refusal: makeHistoryRefusal(classified.code, classified.message, requestId),
      };
    }
  };

  return {
    createThread({ request, actor }) {
      return settle(
        { kind: 'workspace', workspaceId: request.workspaceId },
        'history.createThread',
        request.requestId,
        () => dependencies.createThread(request, actor)
      );
    },

    readThread({ owner, threadId, actor }) {
      return settle({ kind: 'thread', owner, threadId }, 'history.readThread', threadId, () =>
        dependencies.readThread(owner, threadId, actor)
      );
    },

    readTimeline({ request, actor, recheckAdmission }) {
      return settle(
        {
          kind: 'thread',
          owner: { kind: 'workspace', workspaceId: request.workspaceId },
          threadId: request.threadId,
        },
        'history.readTimeline',
        `${request.threadId}:timeline`,
        () => dependencies.readTimeline(request, actor, recheckAdmission)
      );
    },

    appendItem({ item, requestId }) {
      return settle(
        { kind: 'thread', owner: item.owner, threadId: item.threadId },
        'history.appendItem',
        requestId,
        () => dependencies.appendItem(item),
        item.id
      );
    },

    async decidePendingRequest(input) {
      const outcome = await settle(
        { kind: 'workspace', workspaceId: input.workspaceId },
        `history.pending.${input.kind}`,
        input.requestId,
        () => dependencies.decidePendingRequest(input)
      );
      if (outcome.status !== 'committed') {
        return outcome;
      }
      if (outcome.value === null) {
        return {
          status: 'refused-before-post',
          refusal: makeHistoryRefusal(
            'pending_claim_conflict',
            'Pending request is no longer unclaimed in pending state.',
            input.requestId
          ),
        };
      }
      return { status: 'committed', value: outcome.value };
    },

    async claimApprovalGrant(input) {
      const outcome = await settle(
        { kind: 'workspace', workspaceId: input.workspaceId },
        `history.grant.${input.stage}`,
        input.requestId,
        () => dependencies.claimApprovalGrant(input)
      );
      if (outcome.status !== 'committed') {
        return outcome;
      }
      if (outcome.value === null) {
        return {
          status: 'refused-before-post',
          refusal: makeHistoryRefusal(
            'pending_claim_conflict',
            'Approval grant claim state did not match.',
            input.requestId
          ),
        };
      }
      if ('applied' in outcome.value && outcome.value.applied === 'lost') {
        return {
          status: 'refused-before-post',
          refusal: makeHistoryRefusal(
            'pending_claim_conflict',
            'Approval grant claim lost compare-and-set.',
            input.requestId
          ),
        };
      }
      return { status: 'committed', value: outcome.value };
    },

    async executeGoalCommand({ operation, arguments: args, context }) {
      if (
        context.requesterKind === 'worker' &&
        (operation === 'goal.completion.accept' || operation === 'goal.plan.approve')
      ) {
        return {
          status: 'refused-before-post',
          refusal: makeHistoryRefusal(
            'implicit_completion_forbidden',
            'Worker completion cannot approve a Plan or close a Goal.'
          ),
        };
      }
      const workspaceId =
        typeof (args as { readonly workspaceId?: unknown }).workspaceId === 'string'
          ? (args as { readonly workspaceId: string }).workspaceId
          : 'unknown';
      const requestId =
        typeof (args as { readonly requestId?: unknown }).requestId === 'string'
          ? (args as { readonly requestId: string }).requestId
          : operation;
      return settle({ kind: 'workspace', workspaceId }, `history.${operation}`, requestId, () =>
        dependencies.executeGoalCommand(operation, args, context)
      );
    },

    readGoalView({ workspaceId, goalId }) {
      return settle({ kind: 'workspace', workspaceId }, 'history.readGoalView', goalId, () =>
        dependencies.readGoalView(workspaceId, goalId)
      );
    },

    async recordSecurityFinding(input) {
      const scope: PortScope = {
        kind: 'thread',
        owner: { kind: 'workspace', workspaceId: input.workspaceId },
        threadId: input.threadId,
      };
      if (input.mode === 'read') {
        return settle(scope, 'history.security.read', input.requestId, () =>
          dependencies.readSecurityFinding(input)
        );
      }
      if (input.autoRemediate === true) {
        return {
          status: 'refused-before-post',
          refusal: makeHistoryRefusal(
            'security_publication_forbidden',
            'Security findings never grant automatic remediation authority.',
            input.requestId
          ),
        };
      }
      return settle(scope, 'history.security.publish', input.requestId, async () => {
        const result = await dependencies.publishSecurityFinding({ requestId: input.requestId });
        return result.status === 'published' ? result.publication : null;
      });
    },
  };
}
