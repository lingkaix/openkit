import type { CoreClient } from '@openkit/core-client';
import { useCoreClient } from '../../app/core-client';
import { useObservedQuery } from '../../primitives';
import { useThreadDashboard } from '../chat/data';
import { projectSafeValue } from '../settings/secret-safe';

type DecisionResponse = Awaited<ReturnType<CoreClient['operations']['permission.decision-read']>>;
type Rule = NonNullable<DecisionResponse['rules']>[number];

/** Who a record names, by the kind and id that it holds. */
export interface Party {
  kind: string;
  id: string;
}

/** What Core recorded when it decided about one action. A field is null when the record does not hold it. */
export interface Decision {
  result: string;
  reasonCode: string;
  action: string;
  decidedAt: string;
  tool: { server: string; name: string } | null;
  threadId: string | null;
  turnId: string | null;
  actor: Party | null;
  /** The person who directly asked for the action. Null when the record names nobody, absent when it does not hold the field. */
  onBehalfOfUserId?: string | null;
  /** The person who answers for an Agent or a service. */
  responsibleUserId: string | null;
  /** Decisions of the checks that ran before this one. */
  earlierDecisionIds: readonly string[];
  /** Absent for a reader who may not administer Policy, null when the record cannot name its rules. */
  rules?:
    | readonly (Pick<Rule, 'document' | 'statementId' | 'role' | 'state'> & {
        spentUse: boolean;
      })[]
    | null;
  /** Whether the recorded rule list hit the storage cap; absent on legacy records and for non-administrators. */
  rulesTruncated?: boolean;
}

function objectOf(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

const textOf = (value: unknown): string | null =>
  typeof value === 'string' && value ? (projectSafeValue(value) as string) : null;

function partyOf(value: unknown): Party | null {
  const { kind, id } = objectOf(value);
  const known = { kind: textOf(kind), id: textOf(id) };
  return known.kind && known.id ? { kind: known.kind, id: known.id } : null;
}

/** Takes the fields that a person may see from a record. The rest of the record is never copied. */
export function projectDecision({
  permissionDecision,
  rules,
  rulesTruncated,
}: DecisionResponse): Decision {
  const subject = objectOf(permissionDecision.subjectSummary);
  const context = objectOf(permissionDecision.contextSummary);
  const process = { ...objectOf(context.process), ...objectOf(subject.process) };
  const { serverId, toolName } = objectOf(permissionDecision.resourceSummary);
  const server = textOf(serverId);
  const name = textOf(toolName);
  const userId = textOf(subject.userId);
  const { invocations = [], consumedStatements = [] } = permissionDecision.mediation ?? {};
  const spent = new Set(consumedStatements.map(({ id }) => id));
  return {
    result: permissionDecision.result,
    reasonCode: projectSafeValue(permissionDecision.reasonCode) as string,
    action: projectSafeValue(permissionDecision.action) as string,
    decidedAt: permissionDecision.createdAt,
    tool: server && name ? { server, name } : null,
    threadId: textOf(context.threadId) ?? textOf(process.threadId),
    turnId: textOf(context.turnId) ?? textOf(process.turnId),
    actor:
      partyOf(subject.actor) ??
      partyOf(subject.principal) ??
      partyOf(subject) ??
      (userId ? { kind: 'user', id: userId } : null),
    ...(subject.onBehalfOf === undefined ? {} : { onBehalfOfUserId: textOf(subject.onBehalfOf) }),
    responsibleUserId: textOf(subject.responsibleHumanId) ?? textOf(subject.responsibleUserId),
    earlierDecisionIds: invocations.flatMap(({ kind, id }) => (kind === 'decision' ? [id] : [])),
    ...(rules === undefined
      ? {}
      : {
          rules:
            rules?.map(({ document, statementId, role, state }) => ({
              ...(document === undefined ? {} : { document }),
              statementId: projectSafeValue(statementId) as string,
              role,
              state,
              spentUse: spent.has(statementId),
            })) ?? null,
        }),
    ...(rulesTruncated === undefined ? {} : { rulesTruncated }),
  };
}

/** One decision that this person may see. */
export function useDecision(workspaceId: string, decisionId: string) {
  const client = useCoreClient();
  return useObservedQuery(
    {
      queryKey: ['permission-decision', workspaceId, decisionId] as const,
      queryFn: async () =>
        projectDecision(
          await client.operations['permission.decision-read']({ workspaceId, decisionId })
        ),
      enabled: Boolean(workspaceId && decisionId),
    },
    { staleAfterMs: 60_000, scope: { kind: 'workspace', workspaceId } }
  );
}

/** The names of the people and Agents of the Thread. Without one, the page shows the recorded id. */
export function useParticipantNames(
  workspaceId: string,
  threadId: string | null
): ReadonlyMap<string, string> {
  const dashboard = useThreadDashboard(workspaceId, threadId ?? '', threadId !== null);
  return new Map(
    (dashboard.data?.participants ?? []).map(({ kind, id, displayName }) => [
      `${kind}:${id}`,
      displayName,
    ])
  );
}
