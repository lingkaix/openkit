import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { AppRoutes } from '../../app/routes';
import { useWorkspaceStore } from '../workspace-store';

const TIMESTAMP = '2026-07-21T12:00:00.000Z';
const WORKSPACE_ID = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
const ACTOR_ID = 'usr_019a0000-0000-7000-8000-000000000015';
const THREAD_ID = 'th_019a0000-0000-7000-8000-000000000012';

const WORKSPACE = {
  id: WORKSPACE_ID,
  name: 'Market research',
  kind: 'general',
  status: 'active',
  counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};

const META = {
  protocolVersion: '0.4.0',
  capabilities: [],
  eventFamilies: [],
};

const DENIED_AUDIT_EVENT = {
  id: 'aud_019a0000-0000-7000-8000-000000000015',
  workspaceId: WORKSPACE_ID,
  threadId: THREAD_ID,
  actor: { kind: 'user', id: ACTOR_ID },
  category: 'command',
  action: 'export.thread',
  resource: 'Launch notes',
  outcome: 'denied',
  severity: 'warning',
  summary: 'Export denied',
  createdAt: TIMESTAMP,
  occurredAt: TIMESTAMP,
};

const TASK_THREAD = {
  id: THREAD_ID,
  owner: { kind: 'workspace', workspaceId: WORKSPACE_ID },
  name: 'Launch notes',
  preview: 'Launch notes',
  status: 'active',
  entryPath: 'conversation',
  threadSource: 'conversation',
  visibility: 'workspace',
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};

function admission() {
  return {
    membershipStatus: 'active' as const,
    accessCause: 'membership' as const,
    workspace: WORKSPACE,
    isOwner: true,
    membershipRevision: 1,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    registryRevision: 1,
  };
}

type OperationOverrides = Record<string, unknown>;

/** Build a fake CoreClient; per-test overrides replace individual operations. */
function makeClient(
  overrides: { operations?: OperationOverrides; core?: Record<string, unknown> } = {}
): CoreClient {
  return {
    core: {
      meta: vi.fn().mockResolvedValue(META),
      listKnowledge: vi.fn().mockResolvedValue({ items: [] }),
      ...overrides.core,
    },
    app: {},
    auth: { email: { signUp: vi.fn(), signIn: vi.fn(), signOut: vi.fn(), getSession: vi.fn() } },
    capabilities: {
      refresh: vi.fn(),
      snapshot: vi.fn().mockReturnValue(META),
      supports: vi.fn().mockReturnValue(true),
      require: vi.fn(),
    },
    agents: {
      list: vi.fn().mockResolvedValue({ items: [] }),
      get: vi.fn(),
      refreshHealth: vi.fn(),
    },
    repositories: {},
    operations: {
      'workspace.list': vi.fn().mockResolvedValue({ items: [admission()] }),
      'workspace.read': vi.fn().mockResolvedValue(WORKSPACE),
      'workspace.dashboard': vi.fn().mockResolvedValue({
        workspace: WORKSPACE,
        counts: WORKSPACE.counts,
        defaultContext: { agentId: null },
        agentHealth: [],
        recentThreads: [],
        activeWork: [],
        recentCompletions: [],
        attentionNeeded: [],
      }),
      'workspace.resources': vi.fn().mockResolvedValue({
        knowledge: [],
        skills: [],
        agents: [],
        models: [],
      }),
      'attention.list': vi.fn().mockResolvedValue({ items: [] }),
      'thread.list': vi.fn().mockResolvedValue({ items: [] }),
      'conversation.navigation': vi.fn().mockResolvedValue({
        items: [
          {
            thread: TASK_THREAD,
            activity: 'task',
            state: 'idle',
            lastActivityAt: TIMESTAMP,
            unreadCount: 0,
          },
        ],
      }),
      'usage.read': vi.fn().mockResolvedValue({
        workspaceId: WORKSPACE_ID,
        capabilityCalls: [],
        usageRecords: [],
      }),
      'audit.workspace-list': vi.fn().mockResolvedValue({
        workspaceId: WORKSPACE_ID,
        actionLinks: [],
        auditEvents: [DENIED_AUDIT_EVENT],
        nextCursor: null,
      }),
      'permission.workspace-list': vi.fn().mockResolvedValue({
        workspaceId: WORKSPACE_ID,
        permissionDecisions: [],
      }),
      'audit.server-list': vi.fn(),
      'permission.server-list': vi.fn(),
      ...overrides.operations,
    },
  } as unknown as CoreClient;
}

function renderApp(path: string, client: CoreClient, content: ReactNode = <AppRoutes />) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = (children: ReactNode) => (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  render(wrapper(content));
  return client;
}

beforeEach(() => {
  localStorage.clear();
  useWorkspaceStore.setState({ currentWorkspaceId: null });
});

describe('Usage & audit summaries and long lists (P8)', () => {
  it('shows a failed or denied summary by default without the raw actor id', async () => {
    renderApp('/workspace/usage', makeClient());

    await screen.findByRole('heading', { level: 1, name: 'Usage & audit' });
    const main = screen.getByRole('main');
    expect(await within(main).findByText(/Export denied/i)).toBeVisible();
    expect(main).not.toHaveTextContent(ACTOR_ID);
  });

  it('shows the raw actor id only after Records is opened', async () => {
    const user = userEvent.setup();
    renderApp('/workspace/usage', makeClient());

    await screen.findByRole('heading', { level: 1, name: 'Usage & audit' });
    const main = screen.getByRole('main');
    expect(main).not.toHaveTextContent(ACTOR_ID);

    await user.click(await within(main).findByRole('button', { name: /^Records$/i }));
    expect(await within(main).findByText(ACTOR_ID, { exact: false })).toBeVisible();
  });

  it('uses the task route for a thread whose conversation.navigation activity is task', async () => {
    renderApp('/workspace/usage', makeClient());

    await screen.findByRole('heading', { level: 1, name: 'Usage & audit' });
    const main = screen.getByRole('main');
    const threadLinks = within(main)
      .getAllByRole('link')
      .filter((link) => link.getAttribute('href')?.includes(THREAD_ID));

    expect(threadLinks.length).toBeGreaterThan(0);
    for (const link of threadLinks) {
      expect(link).toHaveAttribute('href', `/w/${WORKSPACE_ID}/t/${THREAD_ID}`);
    }
  });

  it('offers no next-page or load-more control when the reads have no next cursor, and the first read is one bounded page with no cursor', async () => {
    const client = makeClient();
    renderApp('/workspace/usage', client);

    await screen.findByRole('heading', { level: 1, name: 'Usage & audit' });
    const main = screen.getByRole('main');
    for (const role of ['button', 'link'] as const) {
      expect(
        within(main).queryByRole(role, {
          name: /next page|previous page|load more|show more|more records/i,
        })
      ).not.toBeInTheDocument();
    }

    for (const operation of [
      'usage.read',
      'audit.workspace-list',
      'permission.workspace-list',
    ] as const) {
      expect(client.operations[operation]).toHaveBeenCalledExactlyOnceWith({
        workspaceId: WORKSPACE_ID,
        limit: 50,
      });
    }
  });

  it('says a text filter covers only loaded records', async () => {
    const user = userEvent.setup();
    renderApp('/workspace/usage', makeClient());

    await screen.findByRole('heading', { level: 1, name: 'Usage & audit' });
    const main = screen.getByRole('main');
    const search =
      within(main).queryByRole('searchbox', { name: /search|filter/i }) ??
      within(main).getByRole('textbox', { name: /search|filter/i });

    await user.type(search, 'launch');
    expect(await within(main).findByText(/loaded records/i)).toBeVisible();
  });

  it('projects whitelisted Workspace actionLinks with separate decision and outside outcomes while stripping extra private fields', async () => {
    const user = userEvent.setup();
    const actionEventId = 'aud_019a0000-0000-7000-8000-000000000041';
    const malformedEventId = 'aud_019a0000-0000-7000-8000-000000000042';
    const absentObsEventId = 'aud_019a0000-0000-7000-8000-000000000043';
    const client = makeClient({
      operations: {
        'audit.workspace-list': vi.fn().mockResolvedValue({
          workspaceId: WORKSPACE_ID,
          nextCursor: null,
          auditEvents: [
            {
              ...DENIED_AUDIT_EVENT,
              id: actionEventId,
              action: 'capability.finish',
              outcome: 'succeeded',
              summary: 'Action finished',
              requestId: 'req_action_202',
              capabilityCallId: 'cc_action_202',
            },
            {
              ...DENIED_AUDIT_EVENT,
              id: malformedEventId,
              action: 'capability.finish',
              outcome: 'succeeded',
              summary: 'Second action finished',
              requestId: 'req_action_bad_obs',
              capabilityCallId: 'cc_action_bad_obs',
            },
            {
              ...DENIED_AUDIT_EVENT,
              id: absentObsEventId,
              action: 'capability.finish',
              outcome: 'succeeded',
              summary: 'Third action finished',
              requestId: 'req_action_no_obs',
              capabilityCallId: 'cc_action_no_obs',
            },
          ],
          actionLinks: [
            {
              eventId: actionEventId,
              requestId: 'req_action_202',
              operation: 'action.call',
              threadId: THREAD_ID,
              turnId: 'tu_action_1',
              actor: { kind: 'agent', id: 'worker_ops', responsibleUserId: 'usr_alex' },
              representedPerson: 'usr_alex',
              pin: {
                key: {
                  origin: 'connector',
                  scope: { kind: 'server' },
                  entryId: 'tracker',
                  actionId: 'submit_ticket',
                },
                version: 'sha256:abc',
                bindingRevision: 2,
              },
              targetKeys: ['projectId', 'title'],
              gate: {
                approvalRequestId: 'apr_1',
                state: 'resolved',
                resolution: 'granted',
                ending: null,
                disposition: 'approved-executed',
                answer: {
                  eventId: 'aud_answer_1',
                  actor: { kind: 'user', id: 'usr_approver' },
                },
              },
              call: {
                capabilityCallId: 'cc_action_202',
                admitEventId: 'aud_admit_1',
                finishEventId: actionEventId,
                status: 'succeeded',
                errorCode: null,
                resultOmittedReason: 'result_too_large',
                destinationObservation: 'http-202-accepted',
                rawPayload: 'PRIVATE_PAYLOAD_DO_NOT_SHOW',
              },
              endpoint: 'https://private-endpoint.example.test',
              extraPrivateField: 'PRIVATE_EXTRA_DO_NOT_SHOW',
            },
            {
              eventId: malformedEventId,
              requestId: 'req_action_bad_obs',
              operation: 'action.call',
              threadId: THREAD_ID,
              turnId: 'tu_action_2',
              actor: { kind: 'user', id: 'usr_alex' },
              representedPerson: 'usr_alex',
              call: {
                capabilityCallId: 'cc_action_bad_obs',
                admitEventId: 'aud_admit_2',
                status: 'succeeded',
                errorCode: null,
                destinationObservation: 'fabricated-completed',
              },
            },
            {
              eventId: absentObsEventId,
              requestId: 'req_action_no_obs',
              operation: 'action.call',
              threadId: THREAD_ID,
              turnId: 'tu_action_3',
              actor: { kind: 'user', id: 'usr_alex' },
              representedPerson: 'usr_alex',
              pin: {
                key: {
                  origin: 'connector',
                  scope: { kind: 'server' },
                  entryId: 'dispatch',
                  actionId: 'send_notice',
                },
                version: 'sha256:def456',
                bindingRevision: 3,
              },
              call: {
                capabilityCallId: 'cc_action_no_obs',
                admitEventId: 'aud_admit_3',
                status: 'succeeded',
                errorCode: null,
              },
            },
            {
              eventId: 'aud_not_in_page',
              requestId: 'req_orphan',
              operation: 'action.read',
              threadId: null,
              turnId: null,
              actor: { kind: 'user', id: 'usr_hidden' },
              representedPerson: 'usr_hidden',
            },
          ],
        }),
      },
    });
    renderApp('/workspace/usage', client);

    await screen.findByRole('heading', { level: 1, name: 'Usage & audit' });
    const main = screen.getByRole('main');
    await user.click(await within(main).findByRole('button', { name: /^Records$/i }));

    expect(
      await within(main).findByText(
        'Action: tracker · submit_ticket (version sha256:abc, revision 2)'
      )
    ).toBeVisible();
    expect(
      within(main).getByText('Action: dispatch · send_notice (version sha256:def456, revision 3)')
    ).toBeVisible();
    expect(within(main).getByText(/Target fields: projectId, title/i)).toBeVisible();
    expect(within(main).getByText(/Decision: Approved by user · usr_approver\./i)).toBeVisible();
    expect(
      within(main).getByText(
        /Outcome: Accepted by the outside system\. Completion hasn’t been confirmed\./i
      )
    ).toBeVisible();
    expect(within(main).getByText('The result was too large to keep.')).toBeVisible();
    expect(within(main).getByText(/Call: cc_action_202/i)).toBeVisible();
    expect(
      within(main).getByText(
        /Outcome: Finished in OpenKit\. Outside system observation is unavailable\./i
      )
    ).toBeVisible();
    expect(
      within(main).getByText(/Outcome: Finished in OpenKit\. Outside completion isn’t confirmed\./i)
    ).toBeVisible();
    expect(within(main).queryByText('Outcome: Completed.')).not.toBeInTheDocument();

    // Extra private fields and orphan links must never appear in the rendered output.
    expect(main).not.toHaveTextContent('PRIVATE_PAYLOAD_DO_NOT_SHOW');
    expect(main).not.toHaveTextContent('PRIVATE_EXTRA_DO_NOT_SHOW');
    expect(main).not.toHaveTextContent('private-endpoint.example.test');
    expect(main).not.toHaveTextContent('req_orphan');
  });

  it('opens the requested authorized Workspace and filters to the requested requestId even when another Workspace is active', async () => {
    const secondWorkspaceId = 'ws_00000000-0000-7b10-9af8-12fd37a880e2';
    const secondWorkspace = { ...WORKSPACE, id: secondWorkspaceId, name: 'Finance audit' };
    useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_ID });
    const auditList = vi
      .fn()
      .mockImplementation(async ({ workspaceId }: { workspaceId: string }) => {
        if (workspaceId === secondWorkspaceId) {
          return {
            workspaceId: secondWorkspaceId,
            nextCursor: null,
            auditEvents: [
              {
                ...DENIED_AUDIT_EVENT,
                id: 'aud_lost_read_1',
                workspaceId: secondWorkspaceId,
                action: 'capability.finish',
                outcome: 'succeeded',
                summary: 'Lost read recorded',
                requestId: 'req_lost_read_99',
                capabilityCallId: 'cc_lost_read_99',
              },
            ],
            actionLinks: [
              {
                eventId: 'aud_lost_read_1',
                requestId: 'req_lost_read_99',
                operation: 'action.read',
                threadId: null,
                turnId: null,
                actor: { kind: 'user', id: ACTOR_ID },
                representedPerson: ACTOR_ID,
                call: {
                  capabilityCallId: 'cc_lost_read_99',
                  admitEventId: 'aud_admit_99',
                  status: 'succeeded',
                  errorCode: null,
                },
              },
            ],
          };
        }
        return {
          workspaceId,
          nextCursor: null,
          auditEvents: [DENIED_AUDIT_EVENT],
          actionLinks: [],
        };
      });
    const client = makeClient({
      operations: {
        'workspace.list': vi.fn().mockResolvedValue({
          items: [admission(), { ...admission(), workspace: secondWorkspace }],
        }),
        'audit.workspace-list': auditList,
      },
    });

    renderApp(
      `/workspace/usage?workspaceId=${secondWorkspaceId}&requestId=req_lost_read_99`,
      client
    );

    await screen.findByRole('heading', { level: 1, name: 'Usage & audit' });
    const main = screen.getByRole('main');
    expect(await within(main).findByText('Finance audit')).toBeVisible();
    expect(await within(main).findByText(/Action request: req_lost_read_99/i)).toBeVisible();
    expect(auditList).toHaveBeenCalledWith({ workspaceId: secondWorkspaceId, limit: 50 });
    expect(auditList).not.toHaveBeenCalledWith({ workspaceId: WORKSPACE_ID, limit: 50 });
  });

  it('fails closed without showing another Workspace when ?workspaceId= is unauthorized', async () => {
    useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_ID });
    const auditList = vi.fn().mockResolvedValue({
      workspaceId: WORKSPACE_ID,
      nextCursor: null,
      auditEvents: [DENIED_AUDIT_EVENT],
      actionLinks: [],
    });
    const client = makeClient({ operations: { 'audit.workspace-list': auditList } });

    renderApp('/workspace/usage?workspaceId=ws_unauthorized&requestId=req_secret', client);

    await screen.findByRole('heading', { level: 1, name: 'Usage & audit' });
    expect(await screen.findByText(/Workspace unavailable/i)).toBeVisible();
    expect(auditList).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'failed',
      outcome: 'failed',
      callStatus: 'failed',
      summary: 'Read failed',
      requestId: 'req_lost_failed_1',
      expectedSummary: /A request failed for Read failed/i,
      expectedOutcome: /Outcome: The read failed\./i,
    },
    {
      label: 'denied',
      outcome: 'denied',
      callStatus: 'denied',
      summary: 'Read denied',
      requestId: 'req_lost_denied_1',
      expectedSummary: /A request was denied for Read denied/i,
      expectedOutcome: /Outcome: Not sent\./i,
    },
  ])(
    'matches a $label lost read by requestId in both Summary and Records and updates the request notice when Search is cleared',
    async ({ outcome, callStatus, summary, requestId, expectedSummary, expectedOutcome }) => {
      const user = userEvent.setup();
      const secondWorkspaceId = 'ws_00000000-0000-7b10-9af8-12fd37a880e2';
      const secondWorkspace = { ...WORKSPACE, id: secondWorkspaceId, name: 'Finance audit' };
      useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_ID });
      const auditList = vi.fn().mockResolvedValue({
        workspaceId: secondWorkspaceId,
        nextCursor: null,
        auditEvents: [
          {
            ...DENIED_AUDIT_EVENT,
            id: `aud_${requestId}`,
            workspaceId: secondWorkspaceId,
            action: 'capability.finish',
            outcome,
            summary,
            requestId,
            capabilityCallId: `cc_${requestId}`,
          },
          {
            ...DENIED_AUDIT_EVENT,
            id: 'aud_unrelated_ok',
            workspaceId: secondWorkspaceId,
            action: 'capability.finish',
            outcome: 'succeeded',
            summary: 'Other unrelated action',
            requestId: 'req_other_ok',
          },
        ],
        actionLinks: [
          {
            eventId: `aud_${requestId}`,
            requestId,
            operation: 'action.read',
            threadId: null,
            turnId: null,
            actor: { kind: 'user', id: ACTOR_ID },
            representedPerson: ACTOR_ID,
            call: {
              capabilityCallId: `cc_${requestId}`,
              admitEventId: `aud_admit_${requestId}`,
              status: callStatus,
              errorCode: null,
            },
          },
        ],
      });
      const client = makeClient({
        operations: {
          'workspace.list': vi.fn().mockResolvedValue({
            items: [admission(), { ...admission(), workspace: secondWorkspace }],
          }),
          'audit.workspace-list': auditList,
        },
      });

      renderApp(`/workspace/usage?workspaceId=${secondWorkspaceId}&requestId=${requestId}`, client);

      await screen.findByRole('heading', { level: 1, name: 'Usage & audit' });
      const main = screen.getByRole('main');
      expect(await within(main).findByText(expectedSummary)).toBeVisible();
      expect(
        within(main).queryByText('Nothing failed, was denied, or needs a decision.')
      ).not.toBeInTheDocument();
      expect(within(main).getByText(`Action request: ${requestId}`)).toBeVisible();
      expect(within(main).getByText(expectedOutcome)).toBeVisible();
      expect(within(main).getByText(`Filtering for request ${requestId}.`)).toBeVisible();

      const search = within(main).getByRole('textbox', { name: /search/i });
      await user.clear(search);
      expect(within(main).queryByText(/Filtering for request/i)).not.toBeInTheDocument();
      expect(within(main).getByText(`Opened for request ${requestId}.`)).toBeVisible();
      expect(within(main).getByText('Other unrelated action')).toBeVisible();
    }
  );

  it('does not claim nothing failed when a request filter matches no loaded records', async () => {
    const client = makeClient();
    renderApp(`/workspace/usage?workspaceId=${WORKSPACE_ID}&requestId=req_unloaded_404`, client);

    await screen.findByRole('heading', { level: 1, name: 'Usage & audit' });
    const main = screen.getByRole('main');
    expect(await within(main).findByText('No matching records found.')).toBeVisible();
    expect(within(main).queryByText(/Nothing failed/i)).not.toBeInTheDocument();
  });

  it('lists a lost approval-required read as needing a decision in Summary while preserving its gate.create outcome in Records', async () => {
    const user = userEvent.setup();
    const secondWorkspaceId = 'ws_00000000-0000-7b10-9af8-12fd37a880e2';
    const secondWorkspace = { ...WORKSPACE, id: secondWorkspaceId, name: 'Finance audit' };
    const gateId = 'apr_pending_read_1';
    const requestId = 'req_lost_pending_read_1';
    useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_ID });
    const client = makeClient({
      operations: {
        'workspace.list': vi.fn().mockResolvedValue({
          items: [admission(), { ...admission(), workspace: secondWorkspace }],
        }),
        'audit.workspace-list': vi.fn().mockResolvedValue({
          workspaceId: secondWorkspaceId,
          nextCursor: null,
          auditEvents: [
            {
              ...DENIED_AUDIT_EVENT,
              id: 'aud_gate_create_pending_1',
              workspaceId: secondWorkspaceId,
              category: 'approval',
              action: 'gate.create',
              resource: `gate:${gateId}`,
              outcome: 'succeeded',
              summary: `Created approval gate ${gateId}.`,
              requestId: gateId,
            },
          ],
          actionLinks: [
            {
              eventId: 'aud_gate_create_pending_1',
              requestId,
              operation: 'action.read',
              threadId: THREAD_ID,
              turnId: 'tu_pending_1',
              actor: { kind: 'user', id: ACTOR_ID },
              representedPerson: ACTOR_ID,
              pin: {
                key: {
                  origin: 'connector',
                  scope: { kind: 'server' },
                  entryId: 'tracker',
                  actionId: 'lookup',
                },
                version: 'sha256:pin1',
                bindingRevision: 2,
              },
              gate: {
                approvalRequestId: gateId,
                state: 'pending',
                resolution: null,
                ending: null,
                disposition: null,
              },
            },
          ],
        }),
      },
    });

    renderApp(`/workspace/usage?workspaceId=${secondWorkspaceId}&requestId=${requestId}`, client);

    await screen.findByRole('heading', { level: 1, name: 'Usage & audit' });
    const main = screen.getByRole('main');
    expect(
      await within(main).findByText(
        new RegExp(`A request needs a decision for Created approval gate ${gateId}\\.`, 'i')
      )
    ).toBeVisible();
    expect(within(main).queryByText(/Nothing failed/i)).not.toBeInTheDocument();
    expect(within(main).getByText(`Action request: ${requestId}`)).toBeVisible();
    expect(
      within(main).getByText('Action: tracker · lookup (version sha256:pin1, revision 2)')
    ).toBeVisible();
    expect(within(main).getByText('Decision: Waiting for approval.')).toBeVisible();
    expect(within(main).getByText('Done')).toBeVisible();

    await user.click(within(main).getByRole('button', { name: /Outcome/i }));
    await user.click(await screen.findByRole('option', { name: 'Ok' }));
    expect(await within(main).findByText('No matching records found.')).toBeVisible();
    expect(within(main).queryByText(/Nothing failed/i)).not.toBeInTheDocument();
  });

  it('shows loaded match count and points to Records instead of an all-clear claim when no record needs attention', async () => {
    const user = userEvent.setup();
    const client = makeClient({
      operations: {
        'usage.read': vi.fn().mockResolvedValue({
          workspaceId: WORKSPACE_ID,
          capabilityCalls: [],
          usageRecords: [
            {
              id: 'ur_ok_1',
              category: 'llm',
              unit: 'tokens',
              quantity: 120,
              source: 'llm-gateway-adapter-reported:input',
              modelId: 'default',
              recordedAt: TIMESTAMP,
              workspaceId: WORKSPACE_ID,
              threadId: null,
              turnId: null,
            },
          ],
        }),
        'audit.workspace-list': vi.fn().mockResolvedValue({
          workspaceId: WORKSPACE_ID,
          nextCursor: null,
          auditEvents: [
            {
              ...DENIED_AUDIT_EVENT,
              id: 'aud_ok_1',
              action: 'capability.finish',
              outcome: 'succeeded',
              summary: 'Completed read',
              requestId: 'req_ok_1',
            },
          ],
          actionLinks: [],
        }),
      },
    });

    renderApp('/workspace/usage', client);

    await screen.findByRole('heading', { level: 1, name: 'Usage & audit' });
    const main = screen.getByRole('main');
    expect(
      await within(main).findByText('2 loaded records match. Each outcome is in Records.')
    ).toBeVisible();
    expect(within(main).queryByText(/Nothing failed/i)).not.toBeInTheDocument();

    const search = within(main).getByRole('textbox', { name: /search/i });
    await user.type(search, 'Completed read');
    expect(
      await within(main).findByText('1 loaded record matches. Each outcome is in Records.')
    ).toBeVisible();
    expect(within(main).queryByText(/Nothing failed/i)).not.toBeInTheDocument();

    await user.clear(search);
    await user.type(search, 'missing-record');
    expect(await within(main).findByText('No matching records found.')).toBeVisible();
    expect(within(main).queryByText(/Nothing failed/i)).not.toBeInTheDocument();
  });
});
