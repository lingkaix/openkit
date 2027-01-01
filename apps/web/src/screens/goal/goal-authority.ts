import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';
import { looksLikeIdentifier } from '../chat/timeline/present';

export type GoalView = OperationOutput<'goal.read'>;
export type GoalRecord = NonNullable<GoalView['goal']>;
export type GoalCard = GoalView['cards'][number];
export type GoalSettings = GoalRecord['settings'];
export type GoalDelegationRecord = NonNullable<GoalRecord['intentHistory'][number]['delegation']>;
export type GoalDelegationProposal = NonNullable<OperationInput<'goal.create'>['delegation']>;
export type GoalPermissionAction = GoalDelegationProposal['scope']['actions'][number];

export interface GoalAgentChoice {
  readonly id: string;
  readonly name: string;
}

export interface CoordinatorPermissionOption {
  readonly action: GoalPermissionAction;
  readonly label: string;
  readonly detail: string;
}

/** Explicit actions a responsible person can grant to the Coordinator for Workers. */
export const COORDINATOR_PERMISSION_ACTIONS: readonly CoordinatorPermissionOption[] = [
  {
    action: 'turn.run',
    label: 'Start and continue Worker runs',
    detail:
      'Lets the Coordinator assign ready cards to the chosen Workers and continue their runs.',
  },
  {
    action: 'tool.use',
    label: 'Let Workers use allowed Workspace tools',
    detail: 'Lets the chosen Workers call Workspace tools that Policy allows.',
  },
  {
    action: 'vault.use',
    label: 'Let Workers use approved saved secrets',
    detail: 'Lets the chosen Workers use Workspace secrets approved for them.',
  },
  {
    action: 'network.egress',
    label: 'Let Workers use approved outbound network access',
    detail: 'Lets the chosen Workers reach outbound network addresses allowed by Policy.',
  },
] as const;

const ACTION_LABEL = new Map<string, string>(
  COORDINATOR_PERMISSION_ACTIONS.map((option) => [option.action, option.label])
);

export function cardTitle(card: Pick<GoalCard, 'cardId' | 'description'>): string {
  const trimmed = card.description.trim();
  return trimmed && !looksLikeIdentifier(trimmed) ? trimmed : card.cardId;
}

export function formatGoalTimestamp(iso: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  return new Date(time).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

export interface ActiveCoordinatorPermission {
  readonly delegation: GoalDelegationRecord;
  readonly revision: number;
  readonly expired: boolean;
  readonly notAfter: string | null;
}

/** Reads the Goal's current active Coordinator permission from intent history, if any. */
export function activeCoordinatorPermission(
  goal: GoalRecord,
  nowMs = Date.now()
): ActiveCoordinatorPermission | null {
  if (goal.delegationRevision === null) return null;
  const entry = goal.intentHistory.find((item) => item.revision === goal.delegationRevision);
  if (!entry?.delegation || entry.delegation.state !== 'active') return null;
  const notAfter = entry.delegation.lifetime.notAfter ?? null;
  const expired = notAfter !== null && Date.parse(notAfter) <= nowMs;
  return {
    delegation: entry.delegation,
    revision: entry.revision,
    expired,
    notAfter,
  };
}

/** Short status badge for the Goal header, free of internal jargon. */
export function permissionStatusBadge(
  goal: GoalRecord,
  cards: readonly GoalCard[],
  nowMs = Date.now()
): string {
  const active = activeCoordinatorPermission(goal, nowMs);
  if (!active) return 'No active permission';
  if (active.expired) return 'Permission expired';
  const rootCardId = active.delegation.source.rootCardId;
  if (rootCardId === null) return 'Allowed: Whole Goal';
  const card = cards.find((entry) => entry.cardId === rootCardId);
  const title = card ? cardTitle(card) : rootCardId;
  return `Allowed: ${title} and sub-cards`;
}

export function permissionActionLabel(action: string): string {
  return ACTION_LABEL.get(action) ?? `Run ${action}`;
}

export function describePermissionResource(
  resource: GoalDelegationRecord['scope']['resources'][number]
): string {
  if (resource.kind === 'mcp-tool') {
    return `Workspace tool ${resource.serverId}/${resource.toolName}`;
  }
  if (resource.kind === 'container') {
    switch (resource.container.kind) {
      case 'goal':
        return 'This Goal';
      case 'workspace':
        return 'This Workspace';
      case 'thread':
        return `Conversation (${resource.container.id})`;
      case 'turn':
        return `Run (${resource.container.id})`;
    }
  }
  return resource.kind;
}

export function describeBoardApprovalRule(
  mode: GoalRecord['settings']['approvalPolicy']['boardChanges']
): string {
  switch (mode) {
    case 'always':
      return 'Every board change still needs a person to approve it.';
    case 'structural-only':
      return 'Adding, moving, replacing, or cutting cards still needs a person to approve it.';
    case 'coordinator-direct':
      return 'The Coordinator may edit cards directly inside this scope.';
  }
}

export interface PlainPermissionSummary {
  readonly scopeText: string;
  readonly scopeCardId: string | null;
  readonly workers: readonly { readonly id: string; readonly label: string }[];
  readonly allowedBySelf: readonly string[];
  readonly resources: readonly string[];
  readonly stillNeedsPerson: readonly string[];
  readonly notAfterText: string | null;
}

/** Translates an actual delegation or draft scope into plain words for a person. */
export function summarizeCoordinatorPermission(input: {
  readonly rootCardId: string | null;
  readonly agentIds: readonly string[];
  readonly actions: readonly string[];
  readonly resources?: readonly GoalDelegationRecord['scope']['resources'][number][];
  readonly notAfter?: string | null;
  readonly cards: readonly GoalCard[];
  readonly agents: readonly GoalAgentChoice[];
  readonly boardChangesMode?: GoalRecord['settings']['approvalPolicy']['boardChanges'];
}): PlainPermissionSummary {
  const cardById = new Map(input.cards.map((card) => [card.cardId, card]));
  const agentById = new Map(input.agents.map((agent) => [agent.id, agent.name]));

  const scopeCard = input.rootCardId !== null ? cardById.get(input.rootCardId) : undefined;
  const scopeText =
    input.rootCardId === null
      ? 'Covers the whole Goal.'
      : `Covers “${scopeCard ? cardTitle(scopeCard) : input.rootCardId}” and all cards below it.`;

  const workers = input.agentIds.map((id) => {
    const name = agentById.get(id)?.trim();
    return { id, label: name && name !== id ? name : id };
  });

  const allowedBySelf = input.actions.map(permissionActionLabel);
  const resources = (input.resources ?? []).map(describePermissionResource);

  const stillNeedsPerson: string[] = [
    'Accepting the final Goal result, changing or widening this permission, and effects on outside systems still need a person.',
  ];
  if (input.boardChangesMode) {
    stillNeedsPerson.push(describeBoardApprovalRule(input.boardChangesMode));
  }
  if (!input.actions.includes('vault.use')) {
    stillNeedsPerson.push('Using saved secrets is not included in this permission.');
  }
  if (!input.actions.includes('network.egress')) {
    stillNeedsPerson.push('Outbound network access is not included in this permission.');
  }

  return {
    scopeText,
    scopeCardId: input.rootCardId,
    workers,
    allowedBySelf,
    resources,
    stillNeedsPerson,
    notAfterText: input.notAfter ? formatGoalTimestamp(input.notAfter) : null,
  };
}

/** Parses an optional future ISO or datetime-local value to an ISO UTC string with offset. */
export function parseOptionalFutureTimestamp(
  raw: string,
  nowMs = Date.now()
):
  | { readonly ok: true; readonly value: string | undefined }
  | { readonly ok: false; readonly message: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    return { ok: false, message: 'Enter a valid date and time, or leave the end time blank.' };
  }
  if (parsed <= nowMs) {
    return { ok: false, message: 'The end time must be in the future.' };
  }
  return { ok: true, value: new Date(parsed).toISOString() };
}

/** Builds a schema-valid GoalDelegationProposal from explicit person choices. */
export function buildDelegationProposal(input: {
  readonly workspaceId: string;
  readonly goalId?: string;
  readonly rootCardId: string | null;
  readonly agentIds: readonly string[];
  readonly actions: readonly GoalPermissionAction[];
  readonly preservedResources?: readonly GoalDelegationRecord['scope']['resources'][number][];
  readonly notAfter?: string;
}): GoalDelegationProposal | null {
  const uniqueAgents = [...new Set(input.agentIds.map((id) => id.trim()).filter(Boolean))];
  const uniqueActions = [...new Set(input.actions)];
  if (uniqueAgents.length === 0 || uniqueActions.length === 0) return null;

  const baseResources: GoalDelegationProposal['scope']['resources'] = [
    ...(input.goalId
      ? [
          {
            kind: 'container' as const,
            container: {
              kind: 'goal' as const,
              id: input.goalId,
              owner: { kind: 'workspace' as const, workspaceId: input.workspaceId },
            },
          },
        ]
      : []),
    {
      kind: 'container' as const,
      container: {
        kind: 'workspace' as const,
        id: input.workspaceId,
        owner: { kind: 'workspace' as const, workspaceId: input.workspaceId },
      },
    },
  ];

  // Keep any extra existing same-Workspace Thread, Turn, or MCP tool resources when revising.
  const seen = new Set(baseResources.map((r) => JSON.stringify(r)));
  for (const extra of input.preservedResources ?? []) {
    if (
      (extra.kind === 'mcp-tool' && extra.workspaceId === input.workspaceId) ||
      (extra.kind === 'container' &&
        extra.container.owner.kind === 'workspace' &&
        extra.container.owner.workspaceId === input.workspaceId)
    ) {
      const key = JSON.stringify(extra);
      if (!seen.has(key)) {
        seen.add(key);
        baseResources.push(extra as GoalDelegationProposal['scope']['resources'][number]);
      }
    }
  }

  return {
    rootCardId: input.rootCardId,
    scope: {
      subjects: uniqueAgents.map((id) => ({ kind: 'agent' as const, id })),
      resources: baseResources,
      actions: uniqueActions,
    },
    ...(input.notAfter ? { notAfter: input.notAfter } : {}),
  };
}

export const GOAL_CREATED_WITHOUT_PERMISSION_NOTICE =
  'The Goal was created without Coordinator permission because saving the permission did not finish. Use Grant permission here to grant it now.';

/**
 * Adds the authoritative Goal container using the `goalId` returned by Core on `goal.create`
 * before submitting an initial permission through `goal.intent.revise`.
 */
export function withGoalContainer(
  delegation: GoalDelegationProposal,
  workspaceId: string,
  goalId: string
): GoalDelegationProposal {
  const alreadyIncluded = delegation.scope.resources.some(
    (resource) =>
      resource.kind === 'container' &&
      resource.container.kind === 'goal' &&
      resource.container.id === goalId
  );
  if (alreadyIncluded) return delegation;
  return {
    ...delegation,
    scope: {
      ...delegation.scope,
      resources: [
        {
          kind: 'container',
          container: {
            kind: 'goal',
            id: goalId,
            owner: { kind: 'workspace', workspaceId },
          },
        },
        ...delegation.scope.resources,
      ],
    },
  };
}
