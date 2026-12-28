import {
  PolicyDelegationV1Schema,
  PolicyResourceV1Schema,
  PolicyScopeV1Schema,
} from '@openkit/protocol';
import type { GoalRecord } from '@openkit/protocol/retained';
import { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import { GOAL_COORDINATOR_AGENT_ID } from '../history/core-run-turns.js';
import { readThreadRow, readTurnRow } from '../history/history-records.js';
import { validGoalDomain } from '../policy/workspace-access.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { type GoalRow, isOpenGoal } from '../storage/lifecycle-bindings-agents.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { isThreadOpenToWholeWorkspaceInTx, workspaceVisibilityRefusal } from './goal-evidence.js';

export type GoalDelegationStatement = z.output<typeof PolicyDelegationV1Schema>;

/** Authored delegation input submitted by a person on goal.create, goal.intent.revise, or subtree delegation. */
export const GoalDelegationInputSchema = z
  .object({
    id: z.string().min(1).max(160).optional(),
    /** Required explicit scope: null = whole Goal, card ID = that card and its current descendants. */
    rootCardId: z.string().min(1).max(160).nullable(),
    scope: PolicyScopeV1Schema,
    notAfter: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();

export type GoalDelegationInput = z.output<typeof GoalDelegationInputSchema>;

const invalidDomain = (): never => {
  throw new StorageOperationRefusalError('goal_domain_invalid');
};

/**
 * Validates that every resource in a Goal delegation belongs to this Workspace and targets only
 * this Goal, this Workspace, a currently readable Thread or Turn in this Workspace, or a
 * same-Workspace MCP Tool. External Action resources are refused (R2).
 */
export function requireOwnGoalDelegation(
  tx: StorageReadTx,
  { workspaceId, goalId }: { readonly workspaceId: string; readonly goalId: string },
  input: GoalDelegationInput,
  caller: StorageCaller,
  now: string
): void {
  if (input.notAfter !== undefined && Date.parse(input.notAfter) <= Date.parse(now))
    invalidDomain();
  if (input.rootCardId !== null) {
    const exists = tx.get(
      'SELECT 1 FROM goal_cards WHERE goal_id = ? AND card_id = ?',
      goalId,
      input.rootCardId
    );
    if (!exists) invalidDomain();
  }
  const owner = { kind: 'workspace' as const, workspaceId };
  const requireWorkspaceWideThread = (threadId: string | undefined) => {
    const thread = threadId ? readThreadRow(tx, owner, threadId)?.thread : undefined;
    if (!thread) invalidDomain();
    if (!isThreadOpenToWholeWorkspaceInTx(tx, workspaceId, thread!.id, caller)) {
      throw workspaceVisibilityRefusal('goal-delegation-resource-workspace-wide');
    }
    return true;
  };
  for (const subject of input.scope.subjects) {
    if (subject.kind !== 'agent') invalidDomain();
  }
  for (const resource of input.scope.resources) {
    const parsed = PolicyResourceV1Schema.safeParse(resource);
    if (!parsed.success) throw new StorageOperationRefusalError('goal_domain_invalid');
    const res = parsed.data;
    // R2 refuses both external-action and action selectors on Goal delegations.
    if (res.kind === 'mcp-tool') {
      if (res.workspaceId !== workspaceId)
        throw new StorageOperationRefusalError('goal_domain_invalid');
      continue;
    }
    if (res.kind !== 'container') throw new StorageOperationRefusalError('goal_domain_invalid');
    const { container } = res;
    if (container.owner.kind !== 'workspace' || container.owner.workspaceId !== workspaceId)
      throw new StorageOperationRefusalError('goal_domain_invalid');
    const { kind, id } = container;
    const own =
      (kind === 'goal' && id === goalId) ||
      (kind === 'workspace' && id === workspaceId) ||
      (kind === 'thread' && requireWorkspaceWideThread(id)) ||
      (kind === 'turn' && requireWorkspaceWideThread(readTurnRow(tx, owner, id)?.turn.threadId));
    if (!own) throw new StorageOperationRefusalError('goal_domain_invalid');
  }
}

/**
 * Derives the committed Goal delegation statement directly from the authenticated human command.
 * Never copies attribution, delegate, Workspace, Goal, intent revision, or command UUID from
 * untrusted caller payload fields.
 */
export function buildCommittedGoalDelegation(input: {
  readonly workspaceId: string;
  readonly goalId: string;
  readonly intentRevision: number;
  readonly commandRequestId: string;
  readonly actorUserId: string;
  readonly authoredAt: string;
  readonly delegation: GoalDelegationInput;
}): GoalDelegationStatement {
  const {
    workspaceId,
    goalId,
    intentRevision,
    commandRequestId,
    actorUserId,
    authoredAt,
    delegation,
  } = input;
  return PolicyDelegationV1Schema.parse({
    id: delegation.id ?? `goal-domain:${goalId}:r${intentRevision}`,
    kind: 'delegation',
    state: 'active',
    purpose: 'goal-domain',
    author: { kind: 'human', id: actorUserId },
    authority: { kind: 'human', userId: actorUserId },
    authoredAt,
    delegate: { kind: 'agent', id: GOAL_COORDINATOR_AGENT_ID },
    scope: delegation.scope,
    lifetime: {
      anchor: {
        owner: { kind: 'workspace', workspaceId },
        kind: 'goal',
        id: goalId,
      },
      ...(delegation.notAfter !== undefined ? { notAfter: delegation.notAfter } : {}),
    },
    source: {
      workspaceId,
      goalId,
      intentRevision,
      commandRequestId,
      rootCardId: delegation.rootCardId,
    },
  });
}

/**
 * Resolves the single current Goal delegation bound to the Goal's authoritative intent-history
 * entry. Fails closed on stopped/paused/closed Goals, mismatched grantor/command/Workspace/Goal/
 * revision, finite uses, expired lifetime, or external-action resources.
 */
export function resolveCurrentGoalDelegation(
  row: GoalRow,
  now: number
): {
  readonly delegation: GoalDelegationStatement;
  readonly grantorUserId: string;
  readonly grantIntentRevision: number;
} | null {
  const { goal } = row;
  if (!isOpenGoal(row) || goal.paused !== null || goal.delegationRevision === null) return null;
  const entry = goal.intentHistory.find((item) => item.revision === goal.delegationRevision);
  if (!entry || !entry.delegation) return null;
  const parsed = PolicyDelegationV1Schema.safeParse(entry.delegation);
  if (!parsed.success) return null;
  const delegation = parsed.data;
  const { notAfter } = delegation.lifetime;
  if (
    !validGoalDomain(delegation) ||
    delegation.state !== 'active' ||
    entry.actorId !== goal.responsibleUserId ||
    delegation.author.id !== entry.actorId ||
    delegation.authority.kind !== 'human' ||
    delegation.authority.userId !== entry.actorId ||
    delegation.delegate.id !== GOAL_COORDINATOR_AGENT_ID ||
    delegation.source.workspaceId !== goal.workspaceId ||
    delegation.source.goalId !== goal.goalId ||
    delegation.source.intentRevision !== entry.revision ||
    delegation.source.commandRequestId !== entry.commandRequestId ||
    (notAfter !== undefined && Date.parse(notAfter) <= now)
  )
    return null;
  return {
    delegation,
    grantorUserId: entry.actorId,
    grantIntentRevision: entry.revision,
  };
}

/** Restores a stored non-secret credential identity without undefined optional properties. */
export function goalActor(goal: Pick<GoalRecord, 'responsibleActorContext'>): Actor {
  const value = goal.responsibleActorContext;
  return {
    userId: value.userId,
    kind: value.kind,
    ...(value.tokenId ? { tokenId: value.tokenId } : {}),
    ...(value.tokenScope ? { tokenScope: value.tokenScope } : {}),
    ...(value.tokenWorkspaceIds ? { tokenWorkspaceIds: value.tokenWorkspaceIds } : {}),
    ...(value.adminTokenId ? { adminTokenId: value.adminTokenId } : {}),
  };
}
