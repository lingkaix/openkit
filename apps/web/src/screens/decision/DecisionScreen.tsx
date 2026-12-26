import { ApiCallError } from '@openkit/core-client';
import { Link } from 'react-router-dom';
import { useSurfaceParams } from '../../app/route-params';
import {
  Card,
  EmptyState,
  InlineAlert,
  Page,
  PageHeader,
  Skeleton,
  StatusLight,
  type StatusTone,
} from '../../primitives';
import { useThreadAudience } from '../chat/timeline/audience';
import { BackLink, linkClass } from '../chat/timeline/BackLink';
import { hrefOf, resolve } from '../chat/timeline/resolve';
import { Fact } from '../run';
import { type Decision, type Party, useDecision, useParticipantNames } from './data';

const NOT_RECORDED = 'Not recorded';

const RESULTS: Record<string, { label: string; tone: StatusTone }> = {
  allow: { label: 'Allowed', tone: 'positive' },
  deny: { label: 'Refused', tone: 'negative' },
  require_approval: { label: 'Needs approval', tone: 'notice' },
  require_escalation: { label: 'Passed on to somebody who may decide', tone: 'notice' },
  defer: { label: 'Not decided yet', tone: 'notice' },
  not_applicable: { label: 'No rule applied', tone: 'neutral' },
  error: { label: "Couldn't be decided", tone: 'negative' },
};

/** Recorded reason codes in words. A code that is not here is shown as it was recorded. */
const REASONS: Record<string, string> = {
  granted: 'A rule or a role allows it.',
  'association-grant': 'A rule or a role allows it.',
  gateway_allowed: 'The model gateway allows it.',
  workspace_role_allows_tool_use: 'The role of the person in the Workspace allows it.',
  not_granted: 'No rule and no role allows it.',
  'missing-privilege': 'No rule and no role allows it.',
  prohibited: 'A rule forbids it.',
  restriction: 'A rule forbids it.',
  require_approval: 'A person has to approve it first.',
  evaluation_error: "The rules couldn't be checked, so it was not allowed.",
  mcp_call_denied: 'A required check did not allow this Tool call.',
  mcp_approval_grant_reauthorized: 'A person approved it, and the approval was still valid.',
  mcp_approval_submission_refused: 'It was approved, but it was no longer allowed when it ran.',
  tool_unavailable: 'The Tool was not available.',
  gateway_disabled: 'The model gateway was turned off.',
};

type Rule = NonNullable<Decision['rules']>[number];

const RULE_DOCUMENTS: Record<NonNullable<Rule['document']>, string> = {
  server: 'Server Policy',
  workspace: 'Workspace Policy',
};

const RULE_ROLES: Record<Rule['role'], string> = {
  decided: 'This rule decided.',
  consumed: 'This rule did not decide. One of its uses was spent.',
  matched: 'This rule applied, but something else decided.',
};

const RULE_STATES: Record<Rule['state'], string> = {
  same: 'The rule has the same text today.',
  changed: 'The text of the rule has changed since then.',
  gone: 'The rule is no longer in the Policy.',
  not_comparable: "Only the name of the rule was recorded, so it can't be compared.",
  unknown: "The Policy of today can't be read now, so the rule could not be compared. Try later.",
};

/**
 * `/w/:workspaceId/decisions/:decisionId`: what was decided about one action, for whom and why.
 *
 * A decision that does not exist and one that this person may not see give the same page, because
 * Core gives the same answer for them.
 */
export function DecisionScreen() {
  const { workspaceId = '', decisionId = '' } = useSurfaceParams('permission-decision');
  const decision = useDecision(workspaceId, decisionId);
  const shown = decision.kind === 'observed' && !decision.retained ? decision.data : null;
  const hidden =
    decision.kind === 'denied' ||
    (decision.kind === 'failed' &&
      decision.error instanceof ApiCallError &&
      decision.error.status === 404);

  return (
    <Page>
      <div className="flex flex-col gap-2">
        <Back workspaceId={workspaceId} decision={shown} />
        <PageHeader
          title="Permission decision"
          subtitle="Recorded when it was decided. The rules of today can be different."
        />
      </div>
      {shown ? (
        <Facts workspaceId={workspaceId} decision={shown} />
      ) : decision.kind === 'loading' ? (
        <Skeleton lines={6} />
      ) : hidden ? (
        <EmptyState
          icon="search"
          title="This decision can't be shown"
          hint="It doesn't exist, its record can't be read, or it belongs to a conversation that you may not open."
        />
      ) : (
        <InlineAlert
          message="Couldn't read this decision."
          onRetry={() => void decision.refetch()}
        />
      )}
    </Page>
  );
}

/** Leads to the run that the record names, and otherwise to the list of decisions. */
function Back({ workspaceId, decision }: { workspaceId: string; decision: Decision | null }) {
  const audience = useThreadAudience([workspaceId]);
  if (decision?.threadId)
    return (
      <BackLink
        workspaceId={workspaceId}
        threadId={decision.threadId}
        turnId={decision.turnId}
        audience={audience.sourceFor(decision.threadId)}
      />
    );
  return (
    <Link to="/workspace/usage" className={linkClass}>
      All permission decisions
    </Link>
  );
}

function Facts({ workspaceId, decision }: { workspaceId: string; decision: Decision }) {
  const names = useParticipantNames(workspaceId, decision.threadId);
  const { actor, onBehalfOfUserId, responsibleUserId, tool, rules, earlierDecisionIds } = decision;
  const person = (id: string) => partyName({ kind: 'user', id }, names);
  const result = RESULTS[decision.result] ?? { label: decision.result, tone: 'neutral' as const };
  const isPerson = actor?.kind === 'user' || actor?.kind === 'human';
  return (
    <Card>
      <section aria-label="Decision" className="flex flex-col gap-4">
        <StatusLight tone={result.tone}>{result.label}</StatusLight>
        <dl className="flex flex-col gap-3">
          <Fact name="Why">{REASONS[decision.reasonCode] ?? decision.reasonCode}</Fact>
          <Fact name="Action">{decision.action}</Fact>
          {tool ? <Fact name="Tool">{`${tool.name} (${tool.server})`}</Fact> : null}
          <Fact name="Time">
            <time dateTime={decision.decidedAt}>
              {new Date(decision.decidedAt).toLocaleString(undefined, { timeZoneName: 'short' })}
            </time>
          </Fact>
          <Fact name="Who asked">{actor ? partyName(actor, names) : NOT_RECORDED}</Fact>
          {isPerson ? null : (
            <>
              <Fact name="On behalf of">
                {onBehalfOfUserId
                  ? person(onBehalfOfUserId)
                  : onBehalfOfUserId === null
                    ? 'The record names no direct request.'
                    : NOT_RECORDED}
              </Fact>
              <Fact name="Responsible person">
                {responsibleUserId ? person(responsibleUserId) : NOT_RECORDED}
              </Fact>
            </>
          )}
          {earlierDecisionIds.length > 0 ? (
            <Fact name="Checked before">
              <ul className="flex flex-col gap-1">
                {earlierDecisionIds.map((id, index) => (
                  <li key={id}>
                    <Link
                      to={hrefOf(resolve({ kind: 'decision', workspaceId, decisionId: id })) ?? ''}
                      className={linkClass}
                    >
                      {`Earlier decision ${index + 1}`}
                    </Link>
                  </li>
                ))}
              </ul>
            </Fact>
          ) : null}
          {rules === undefined ? null : (
            <Fact name="Policy rules">
              {rules === null ? (
                "The record doesn't say which rule took part."
              ) : rules.length === 0 ? (
                'No rule of the Policy took part.'
              ) : (
                <div className="flex flex-col gap-3">
                  {decision.rulesTruncated ? (
                    <p className="text-xs text-fg-muted">
                      The recorded rule list was shortened; the rules that decided were kept first.
                    </p>
                  ) : null}
                  <ul className="flex flex-col gap-3">
                    {rules.map((rule) => (
                      <li key={`${rule.document ?? 'legacy'}:${rule.statementId}`}>
                        <p>
                          {rule.statementId}
                          {rule.document ? (
                            <span className="ml-2 text-xs text-fg-muted">
                              {RULE_DOCUMENTS[rule.document]}
                            </span>
                          ) : null}
                        </p>
                        <p className="text-xs text-fg-muted">
                          {RULE_ROLES[rule.role]}
                          {rule.role === 'decided' && rule.spentUse
                            ? ' One of its uses was spent.'
                            : ''}
                        </p>
                        <p className="text-xs text-fg-muted">{RULE_STATES[rule.state]}</p>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </Fact>
          )}
        </dl>
      </section>
    </Card>
  );
}

const PARTY_KINDS: Record<string, string> = {
  agent: 'Agent',
  integration: 'Service',
  system: 'OpenKit',
  process: 'OpenKit',
};

function partyName({ kind, id }: Party, names: ReadonlyMap<string, string>): string {
  const isPerson = kind === 'user' || kind === 'human';
  const name = names.get(`${isPerson ? 'user' : kind}:${id}`);
  if (name || isPerson) return name ?? id;
  return `${PARTY_KINDS[kind] ?? kind} ${id}`;
}
