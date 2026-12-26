import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { DecisionScreen } from './DecisionScreen';

const DECISION = {
  decisionId: 'pd_1',
  ownerScope: 'workspace',
  workspaceId: 'ws_1',
  policyEngineVersion: 'v1',
  policySnapshotId: 'policy_1',
  subjectSummary: {
    actor: { kind: 'agent', id: 'agent_pi', responsibleUserId: 'user_1' },
    process: { workspaceId: 'ws_1', threadId: 'th_1', turnId: 'tu_1' },
    responsibleHumanId: 'user_1',
  },
  action: 'tool.use',
  resourceSummary: { serverId: 'search', toolName: 'find', input: 'unpublished-value' },
  contextSummary: { threadId: 'th_1', turnId: 'tu_1' },
  result: 'deny',
  reasonCode: 'mcp_call_denied',
  enforcementPoint: 'mcp.call-tool@decide',
  requiredApprovalKind: null,
  approvalId: null,
  auditEventId: null,
  createdAt: '2026-12-20T08:00:00.000Z',
};

const answer = (decision: object = {}, rest: object = {}) =>
  vi.fn().mockResolvedValue({
    workspaceId: 'ws_1',
    permissionDecision: { ...DECISION, ...decision },
    ...rest,
  });

function open(read: ReturnType<typeof vi.fn>) {
  document.body.replaceChildren();
  const client = {
    operations: {
      'permission.decision-read': read,
      'conversation.navigation': vi.fn().mockResolvedValue({
        items: [{ thread: { id: 'th_1', name: 'Launch notes' }, activity: 'task' }],
      }),
      'turn.read': vi.fn().mockResolvedValue({ startedAt: null }),
      'thread.dashboard': vi.fn().mockResolvedValue({
        participants: [{ kind: 'user', id: 'user_1', displayName: 'Ada' }],
        turns: [],
      }),
    },
  } as unknown as CoreClient;
  render(
    <MemoryRouter initialEntries={['/w/ws_1/decisions/pd_1']}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <CoreClientProvider client={client}>
          <DecisionScreen />
        </CoreClientProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
}

const page = () => screen.findByRole('region', { name: 'Decision' });

it('says what was decided, why and for whom, and leads back to the run', async () => {
  const read = answer();
  open(read);
  const shown = await page();
  for (const text of [
    'Refused',
    'A required check did not allow this Tool call.',
    'find (search)',
    'Agent agent_pi',
  ])
    expect(shown).toHaveTextContent(text);
  expect(await within(shown).findByText('Ada')).toBeVisible();
  expect(shown).not.toHaveTextContent(/polic(y|ies)|rule/i);
  expect(document.body).not.toHaveTextContent('unpublished');
  expect(await screen.findByRole('link', { name: 'From: Launch notes' })).toHaveAttribute(
    'href',
    '/w/ws_1/t/th_1?turn=tu_1&turnId=tu_1'
  );
  expect(read).toHaveBeenCalledWith({ workspaceId: 'ws_1', decisionId: 'pd_1' });
});

it('names a direct request only when the record names one, and the responsible person apart from it', async () => {
  const { subjectSummary } = DECISION;
  for (const [subject, onBehalfOf] of [
    [{ ...subjectSummary, onBehalfOf: 'user_1' }, 'Ada'],
    [{ ...subjectSummary, onBehalfOf: null }, 'The record names no direct request.'],
    [subjectSummary, 'Not recorded'],
  ] as const) {
    open(answer({ subjectSummary: subject }));
    const shown = await page();
    await within(shown).findAllByText('Ada');
    expect(shown).toHaveTextContent(`On behalf of${onBehalfOf}Responsible personAda`);
  }
});

it('shows a code that it has no words for as it was recorded, and names what is missing', async () => {
  open(answer({ reasonCode: 'new_code', subjectSummary: {}, contextSummary: {} }));
  const shown = await page();
  expect(shown).toHaveTextContent('new_code');
  expect(shown).toHaveTextContent('Who askedNot recorded');
  expect(shown).toHaveTextContent('On behalf ofNot recordedResponsible personNot recorded');
  expect(screen.getByRole('link', { name: 'All permission decisions' })).toHaveAttribute(
    'href',
    '/workspace/usage'
  );
});

it('tells an administrator what became of each rule, and does not hide a spent use', async () => {
  open(
    answer(
      { mediation: { invocations: [], consumedStatements: [{ id: 'grant' }] } },
      {
        rules: [
          { statementId: 'grant', role: 'decided', state: 'same' },
          { statementId: 'old', role: 'matched', state: 'not_comparable' },
          { statementId: 'later', role: 'matched', state: 'unknown' },
        ],
      }
    )
  );
  const [grant, old, later] = (await page()).querySelectorAll('li');
  expect(grant).toHaveTextContent(
    'grantThis rule decided. One of its uses was spent.The rule has the same text today.'
  );
  expect(old).toHaveTextContent('Only the name of the rule was recorded');
  expect(later).toHaveTextContent("The Policy of today can't be read now");

  open(answer({}, { rules: [] }));
  expect(await page()).toHaveTextContent('No rule of the Policy took part.');
  open(answer({}, { rules: null }));
  expect(await page()).toHaveTextContent("The record doesn't say which rule took part.");
});

it('shows which Policy document each rule came from and notes when the recorded rule list was truncated', async () => {
  open(
    answer(
      {},
      {
        rules: [
          { document: 'server', statementId: 'shared-rule', role: 'decided', state: 'same' },
          { document: 'workspace', statementId: 'shared-rule', role: 'matched', state: 'changed' },
        ],
        rulesTruncated: true,
      }
    )
  );
  const shown = await page();
  const [serverRule, workspaceRule] = shown.querySelectorAll('li');
  expect(serverRule).toHaveTextContent('shared-rule');
  expect(serverRule).toHaveTextContent('Server Policy');
  expect(workspaceRule).toHaveTextContent('shared-rule');
  expect(workspaceRule).toHaveTextContent('Workspace Policy');
  expect(shown).toHaveTextContent(
    'The recorded rule list was shortened; the rules that decided were kept first.'
  );
  expect(shown).not.toHaveTextContent(/only the first \d+ rules/i);

  open(
    answer(
      {},
      {
        rules: [{ document: 'server', statementId: 'only-rule', role: 'decided', state: 'same' }],
        rulesTruncated: false,
      }
    )
  );
  expect(await page()).not.toHaveTextContent(/list was shortened/i);
});

it('leads to the decisions of the checks that ran before', async () => {
  open(
    answer({
      mediation: { invocations: [{ kind: 'decision', id: 'pd_0' }], consumedStatements: [] },
    })
  );
  expect(await screen.findByRole('link', { name: 'Earlier decision 1' })).toHaveAttribute(
    'href',
    '/w/ws_1/decisions/pd_0'
  );
});

it('gives one same page for a decision that does not exist and one that is refused', async () => {
  for (const refusal of [
    new ApiCallError(404, 'The permission decision was not found.'),
    new ApiCallError(403, 'Workspace access denied.'),
  ]) {
    open(vi.fn().mockRejectedValue(refusal));
    expect(await screen.findByText("This decision can't be shown")).toBeInTheDocument();
  }
});

it('says that the read failed, and reads again on request', async () => {
  const read = vi
    .fn()
    .mockRejectedValueOnce(new ApiCallError(503, 'The Policy cannot be read.'))
    .mockImplementation(answer());
  open(read);
  expect(await screen.findByText("Couldn't read this decision.")).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
  expect(await page()).toHaveTextContent('Refused');
});
