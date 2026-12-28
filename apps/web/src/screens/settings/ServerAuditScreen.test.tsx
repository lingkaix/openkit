import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { SURFACE_ELEMENTS } from '../../app/routes';
import { surfaceById, surfacesInGroup } from '../../app/surfaces';

const SECRET = 'okt_FAKE_20a4';
const PRIVATE = 'private-payload-must-not-escape';
const OCCURRED_AT = '2026-09-17T04:00:00.000Z';
const CREATED_AT = '2026-01-02T00:00:00.000Z';
const DECISION_AT = '2026-08-01T18:30:00.000Z';

/** Formats a recorded instant the same way the evidence rows do. */
function formatRecordedTime(value: string) {
  return new Date(value).toLocaleString(undefined, { timeZoneName: 'short' });
}

/** Opens the loaded raw rows. The default view is the attention summary. */
async function openRecords() {
  await userEvent.click(await screen.findByRole('button', { name: 'Records' }));
}

/** Provides only the two authorized server reads; any other client call fails. */
function makeClient(app: Partial<CoreClient['operations']> = {}): CoreClient {
  return {
    operations: {
      'audit.server-list': vi.fn().mockResolvedValue({
        token: PRIVATE,
        auditEvents: [
          {
            id: 'aud_00000000-0000-70e2-abff-6e1084ebf069',
            category: 'permission',
            action: 'server.inspect',
            outcome: 'succeeded',
            summary: `Inspection ${SECRET}`,
            actor: { kind: 'user', id: 'usr_019a0000-0000-7000-8000-000000000015', name: PRIVATE },
            workspaceId: 'ws_019a0000-0000-7000-8000-000000000011',
            threadId: 'th_019a0000-0000-7000-8000-000000000012',
            payload: PRIVATE,
          },
        ],
      }),
      'permission.server-list': vi.fn().mockResolvedValue({
        secret: PRIVATE,
        permissionDecisions: [
          {
            decisionId: 'decision_1',
            action: `server.read ${SECRET}`,
            result: 'deny',
            subjectSummary: PRIVATE,
            resourceSummary: PRIVATE,
            contextSummary: PRIVATE,
            reasonCode: PRIVATE,
          },
        ],
      }),
      ...app,
    },
  } as unknown as CoreClient;
}

/** Renders the production registered screen without any selected Workspace. */
function renderScreen(
  client: CoreClient,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
) {
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter>{SURFACE_ELEMENTS['server-audit'] ?? null}</MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { ...rendered, queryClient };
}

describe('Server audit administration', () => {
  it('shares recorded actor and exact Thread navigation without inventing missing lineage', async () => {
    renderScreen(
      makeClient({
        'audit.server-list': vi.fn().mockResolvedValue({
          auditEvents: [
            {
              id: 'aud_019a0000-0000-7000-8000-000000000017',
              category: 'command',
              action: 'turn.interrupt',
              outcome: 'succeeded',
              summary: 'Stop accepted',
              actor: {
                kind: 'agent',
                id: 'agent_recorded',
                responsibleUserId: 'usr_019a0000-0000-7000-8000-000000000020',
              },
              workspaceId: 'ws_019a0000-0000-7000-8000-000000000011',
              threadId: 'th_019a0000-0000-7000-8000-000000000012',
              turnId: 'tu_019a0000-0000-7000-8000-000000000013',
              requestId: '019a0000-0000-7000-8000-000000000014',
            },
            {
              id: 'aud_019a0000-0000-7000-8000-000000000018',
              category: 'command',
              action: 'legacy.action',
              outcome: 'succeeded',
              summary: 'Historical event',
              actor: null,
              workspaceId: null,
              threadId: 'th_019a0000-0000-7000-8000-000000000019',
            },
          ],
        }),
      })
    );
    await openRecords();
    expect(screen.getByText('Actor: agent · agent_recorded')).toBeVisible();
    expect(screen.getByText('Actor not recorded')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open the Assistant' })).toHaveAttribute(
      'href',
      '/w/ws_019a0000-0000-7000-8000-000000000011/t/th_019a0000-0000-7000-8000-000000000012'
    );
    expect(screen.getAllByRole('link', { name: 'Open the Assistant' })).toHaveLength(1);
    expect(screen.getByText('Turn: tu_019a0000-0000-7000-8000-000000000013')).toBeVisible();
    expect(screen.getByText('Request: 019a0000-0000-7000-8000-000000000014')).toBeVisible();
    expect(document.body.textContent).not.toContain('th_019a0000-0000-7000-8000-000000000019');
    expect(document.body.textContent).not.toContain('usr_019a0000-0000-7000-8000-000000000020');
    expect(document.body.textContent).not.toContain('Delegated by:');
    expect(document.body.textContent).not.toContain(PRIVATE);
  });

  it('displays the recorded delegation path in order and redacts unsafe values', async () => {
    const { container, queryClient } = renderScreen(
      makeClient({
        'audit.server-list': vi.fn().mockResolvedValue({
          auditEvents: [
            {
              id: 'aud_019a0000-0000-7000-8000-000000000021',
              category: 'capability',
              action: 'capability.admit',
              outcome: 'succeeded',
              summary: 'Delegated Worker call',
              actor: {
                kind: 'agent',
                id: 'worker_agent',
                responsibleUserId: 'usr_019a0000-0000-7000-8000-000000000022',
              },
              delegatedBy: [
                {
                  kind: 'integration',
                  id: `desktop-agent ${SECRET}`,
                  responsibleUserId: 'usr_019a0000-0000-7000-8000-000000000022',
                  displayName: PRIVATE,
                },
                {
                  kind: 'user',
                  id: 'usr_019a0000-0000-7000-8000-000000000022',
                },
              ],
              workspaceId: 'ws_019a0000-0000-7000-8000-000000000011',
            },
          ],
        }),
      })
    );
    await openRecords();
    expect(screen.getByText('Actor: agent · worker_agent')).toBeVisible();
    expect(
      screen.getByText(
        'Delegated by: integration · desktop-agent [redacted] -> user · usr_019a0000-0000-7000-8000-000000000022'
      )
    ).toBeVisible();
    const cached = JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => query.state.data)
    );
    expect(container.innerHTML).not.toContain(SECRET);
    expect(container.innerHTML).not.toContain(PRIVATE);
    expect(cached).not.toContain(SECRET);
    expect(cached).not.toContain(PRIVATE);
  });

  it('publishes a distinct Settings admin destination and loads both server APIs without Workspace arguments', async () => {
    expect(surfaceById('server-audit')).toMatchObject({
      path: '/settings/server-audit',
      tier: 'A',
      nav: 'settings-admin',
    });
    expect(surfacesInGroup('settings-admin').map(({ id }) => id)).toContain('server-audit');
    const client = makeClient();
    renderScreen(client);
    await openRecords();
    expect(screen.getByText('server.inspect')).toBeInTheDocument();
    expect(screen.getAllByText('server.read [redacted]').length).toBeGreaterThan(0);
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(screen.getByText('Rejected')).toBeInTheDocument();
    expect(client.operations['audit.server-list']).toHaveBeenCalledExactlyOnceWith({ limit: 50 });
    expect(client.operations['permission.server-list']).toHaveBeenCalledExactlyOnceWith({
      limit: 50,
    });
  });

  it('whitelists and redacts records before rendering or caching', async () => {
    const { container, queryClient } = renderScreen(makeClient());
    await openRecords();
    expect(screen.getByText('Inspection [redacted]')).toBeInTheDocument();
    const cached = JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => query.state.data)
    );
    for (const poison of [SECRET, PRIVATE]) {
      expect(container.innerHTML).not.toContain(poison);
      expect(cached).not.toContain(poison);
    }
  });

  it('shows separate empty states', async () => {
    renderScreen(
      makeClient({
        'audit.server-list': vi.fn().mockResolvedValue({ auditEvents: [] }),
        'permission.server-list': vi.fn().mockResolvedValue({ permissionDecisions: [] }),
      })
    );
    expect(await screen.findByText('No server audit events')).toBeInTheDocument();
    expect(screen.getByText('No server permission decisions')).toBeInTheDocument();
  });

  it.each(['audit.server-list', 'permission.server-list'] as const)(
    'denies access when %s returns 403, hides records, and retries without credentials',
    async (method) => {
      const client = makeClient();
      vi.mocked(client.operations[method]).mockRejectedValueOnce(
        new ApiCallError(403, PRIVATE, { code: 'forbidden' })
      );
      const { container, queryClient } = renderScreen(client);
      expect(await screen.findByText('Access denied')).toBeInTheDocument();
      expect(screen.queryByText('server.inspect')).not.toBeInTheDocument();
      expect(container.querySelector('input')).toBeNull();
      expect(container.innerHTML).not.toContain(PRIVATE);
      expect(queryClient.getQueryState(['settings', 'server-audit'])?.error?.message).not.toContain(
        PRIVATE
      );
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await openRecords();
      expect(screen.getByText('server.inspect')).toBeInTheDocument();
      expect(client.operations[method]).toHaveBeenCalledTimes(2);
    }
  );

  it('hides previously loaded records when a refetch loses session authority', async () => {
    const client = makeClient();
    const { queryClient, container } = renderScreen(client);
    await openRecords();
    expect(screen.getByText('server.inspect')).toBeInTheDocument();
    vi.mocked(client.operations['permission.server-list']).mockRejectedValue(
      new ApiCallError(401, PRIVATE, { code: 'core.auth.unauthenticated' })
    );
    await queryClient.invalidateQueries({ queryKey: ['settings', 'server-audit'] });
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByText('server.inspect')).not.toBeInTheDocument();
    expect(screen.queryByText('server.read [redacted]')).not.toBeInTheDocument();
    expect(container.querySelector('input')).toBeNull();
  });

  it.each([401, 403])(
    'hides cached rows on remount until current authority is checked, including %s denial',
    async (status) => {
      const client = makeClient();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      });
      const first = renderScreen(client, queryClient);
      await openRecords();
      expect(screen.getByText('server.inspect')).toBeInTheDocument();
      first.unmount();

      let deny!: () => void;
      vi.mocked(client.operations['permission.server-list']).mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            deny = () => reject(new ApiCallError(status, PRIVATE, { code: 'forbidden' }));
          })
      );
      const { container } = renderScreen(client, queryClient);
      expect(screen.queryByText('server.inspect')).not.toBeInTheDocument();
      expect(screen.queryByText('server.read [redacted]')).not.toBeInTheDocument();
      await waitFor(() =>
        expect(client.operations['permission.server-list']).toHaveBeenCalledTimes(2)
      );
      deny();
      expect(await screen.findByText('Access denied')).toBeInTheDocument();
      expect(screen.queryByText('server.inspect')).not.toBeInTheDocument();
      expect(container.innerHTML).not.toContain(PRIVATE);
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await openRecords();
      expect(screen.getByText('server.inspect')).toBeInTheDocument();
      for (const method of ['audit.server-list', 'permission.server-list'] as const) {
        expect(vi.mocked(client.operations[method]).mock.calls).toEqual([
          [{ limit: 50 }],
          [{ limit: 50 }],
          [{ limit: 50 }],
        ]);
      }
    }
  );

  it('discards a previous mount pending read and checks the new session client', async () => {
    const previousClient = makeClient();
    let finishPrevious!: () => void;
    vi.mocked(previousClient.operations['audit.server-list']).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishPrevious = () => resolve({ auditEvents: [] });
        })
    );
    const first = renderScreen(previousClient);
    await waitFor(() =>
      expect(previousClient.operations['audit.server-list']).toHaveBeenCalledTimes(1)
    );
    first.unmount();

    const currentClient = makeClient();
    renderScreen(currentClient, first.queryClient);
    await waitFor(() =>
      expect(currentClient.operations['audit.server-list']).toHaveBeenCalledExactlyOnceWith({
        limit: 50,
      })
    );
    await openRecords();
    expect(screen.getByText('server.inspect')).toBeInTheDocument();
    await act(async () => finishPrevious());
    expect(first.queryClient.isFetching()).toBe(0);
    expect(screen.getByText('server.inspect')).toBeInTheDocument();
    expect(screen.queryByText('No server audit events')).not.toBeInTheDocument();
    expect(currentClient.operations['permission.server-list']).toHaveBeenCalledExactlyOnceWith({
      limit: 50,
    });
  });

  it('refreshes both read-only lists and prevents repeat refresh while pending', async () => {
    const client = makeClient();
    renderScreen(client);
    await openRecords();
    expect(screen.getByText('server.inspect')).toBeInTheDocument();
    let finish!: () => void;
    vi.mocked(client.operations['audit.server-list']).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ auditEvents: [] });
        })
    );
    vi.mocked(client.operations['permission.server-list']).mockResolvedValueOnce({
      permissionDecisions: [],
    });
    const refresh = screen.getByRole('button', { name: 'Refresh audit' });
    await userEvent.click(refresh);
    expect(refresh).toBeDisabled();
    expect(screen.queryByText('server.inspect')).not.toBeInTheDocument();
    expect(screen.queryByText('server.read [redacted]')).not.toBeInTheDocument();
    await userEvent.click(refresh);
    expect(client.operations['audit.server-list']).toHaveBeenCalledTimes(2);
    finish();
    expect(await screen.findByText('No server audit events')).toBeInTheDocument();
    expect(screen.getByText('No server permission decisions')).toBeInTheDocument();
    expect(refresh).toBeEnabled();
    for (const method of ['audit.server-list', 'permission.server-list'] as const) {
      expect(vi.mocked(client.operations[method]).mock.calls).toEqual([
        [{ limit: 50 }],
        [{ limit: 50 }],
      ]);
    }
  });

  it.each([401, 403, 500])(
    'hides prior rows after a failed refresh (%s), then retries only the two safe reads',
    async (status) => {
      const client = makeClient();
      const { container, queryClient } = renderScreen(client);
      await openRecords();
      expect(screen.getByText('server.inspect')).toBeInTheDocument();
      expect(
        screen.getByText('Actor: user · usr_019a0000-0000-7000-8000-000000000015')
      ).toBeVisible();
      expect(
        screen.getByRole('link', {
          name: 'Open the Assistant',
        })
      ).toBeVisible();
      vi.mocked(client.operations['audit.server-list']).mockRejectedValueOnce(
        new ApiCallError(status, PRIVATE, {
          code: PRIVATE,
          details: PRIVATE,
          cause: new Error(PRIVATE),
        })
      );
      await userEvent.click(screen.getByRole('button', { name: 'Refresh audit' }));
      if (status === 500) {
        expect(await screen.findByRole('alert')).toHaveTextContent(
          "Couldn't load server audit records."
        );
      } else {
        expect(await screen.findByText('Access denied')).toBeInTheDocument();
      }
      expect(screen.queryByText('server.inspect')).not.toBeInTheDocument();
      expect(
        screen.queryByText('Actor: user · usr_019a0000-0000-7000-8000-000000000015')
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole('link', {
          name: 'Open the Assistant',
        })
      ).not.toBeInTheDocument();
      expect(screen.queryByText('server.read [redacted]')).not.toBeInTheDocument();
      expect(container.innerHTML).not.toContain(PRIVATE);
      expect(container.querySelector('input')).toBeNull();
      const cached = queryClient.getQueryState(['settings', 'server-audit']);
      expect(cached?.error?.message).not.toContain(PRIVATE);
      expect(JSON.stringify(cached)).not.toContain(PRIVATE);
      await userEvent.click(
        screen.getByRole('button', { name: status === 500 ? 'Try again' : 'Retry' })
      );
      await openRecords();
      expect(screen.getByText('server.inspect')).toBeInTheDocument();
      for (const method of ['audit.server-list', 'permission.server-list'] as const) {
        expect(vi.mocked(client.operations[method]).mock.calls).toEqual([
          [{ limit: 50 }],
          [{ limit: 50 }],
          [{ limit: 50 }],
        ]);
      }
    }
  );

  it('prefers occurredAt, falls back to createdAt, and marks missing time as not recorded', async () => {
    const client = makeClient({
      'audit.server-list': vi.fn().mockResolvedValue({
        token: PRIVATE,
        auditEvents: [
          {
            id: 'aud_00000000-0000-71dc-ab7e-94febcb1458c',
            category: 'system',
            action: 'boot.start',
            outcome: 'succeeded',
            summary: `Inspection ${SECRET}`,
            occurredAt: OCCURRED_AT,
            createdAt: CREATED_AT,
            payload: PRIVATE,
          },
          {
            id: 'aud_00000000-0000-7472-b026-b4219689ff97',
            category: 'system',
            action: 'boot.outcome',
            outcome: 'succeeded',
            summary: 'NanoCore boot finished.',
            createdAt: CREATED_AT,
          },
          {
            id: 'aud_00000000-0000-73c2-a4c1-e2c793ae9eb6',
            category: 'system',
            action: 'server.inspect',
            outcome: 'succeeded',
            summary: 'Inspection without a recorded time.',
          },
        ],
      }),
      'permission.server-list': vi.fn().mockResolvedValue({
        secret: PRIVATE,
        permissionDecisions: [
          {
            decisionId: 'decision_timed',
            action: `server.read ${SECRET}`,
            result: 'deny',
            createdAt: DECISION_AT,
            reasonCode: PRIVATE,
          },
        ],
      }),
    });
    const { container, queryClient } = renderScreen(client);

    await openRecords();
    const preferred = screen.getByText('boot.start').parentElement!;
    const preferredTime = within(preferred).getByText(formatRecordedTime(OCCURRED_AT));
    expect(preferredTime.tagName).toBe('TIME');
    expect(preferredTime).toHaveAttribute('datetime', OCCURRED_AT);
    expect(preferredTime).toHaveAttribute('title', OCCURRED_AT);
    expect(within(preferred).queryByText(formatRecordedTime(CREATED_AT))).toBeNull();

    const fallback = screen.getByText('boot.outcome').parentElement!;
    const fallbackTime = within(fallback).getByText(formatRecordedTime(CREATED_AT));
    expect(fallbackTime).toHaveAttribute('datetime', CREATED_AT);
    expect(fallbackTime).toHaveAttribute('title', CREATED_AT);

    const missing = screen.getByText('server.inspect').parentElement!;
    expect(within(missing).getByText('Not recorded')).toBeInTheDocument();
    expect(missing.querySelector('time')).toBeNull();

    const decision = screen
      .getAllByText('server.read [redacted]')
      .map((node) => node.parentElement)
      .find((node) => node?.querySelector('time'))!;
    const decisionTime = within(decision).getByText(formatRecordedTime(DECISION_AT));
    expect(decisionTime.tagName).toBe('TIME');
    expect(decisionTime).toHaveAttribute('datetime', DECISION_AT);
    expect(decisionTime).toHaveAttribute('title', DECISION_AT);

    const cached = JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => query.state.data)
    );
    expect(cached).toContain(OCCURRED_AT);
    expect(cached).toContain(CREATED_AT);
    expect(cached).toContain(DECISION_AT);
    for (const poison of [SECRET, PRIVATE]) {
      expect(container.innerHTML).not.toContain(poison);
      expect(cached).not.toContain(poison);
    }
  });

  it('shows a safe load error and recovers on retry', async () => {
    const client = makeClient();
    vi.mocked(client.operations['audit.server-list']).mockRejectedValueOnce(new Error(PRIVATE));
    const { queryClient } = renderScreen(client);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load server audit records."
    );
    expect(screen.queryByText(PRIVATE)).not.toBeInTheDocument();
    expect(queryClient.getQueryState(['settings', 'server-audit'])?.error?.message).not.toContain(
      PRIVATE
    );
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await openRecords();
    expect(screen.getByText('server.inspect')).toBeInTheDocument();
  });

  it('shows loaded match count and points to Records instead of an all-clear claim', async () => {
    const user = userEvent.setup();
    renderScreen(
      makeClient({
        'permission.server-list': vi.fn().mockResolvedValue({
          permissionDecisions: [
            {
              decisionId: 'decision_allow_1',
              action: 'server.inspect',
              result: 'allow',
              createdAt: DECISION_AT,
            },
          ],
        }),
      })
    );

    expect(
      await screen.findByText('2 loaded records match. Each outcome is in Records.')
    ).toBeVisible();
    expect(screen.queryByText(/Nothing failed/i)).not.toBeInTheDocument();

    const search = screen.getByRole('textbox', { name: /search/i });
    await user.type(search, 'Inspection');
    expect(
      await screen.findByText('1 loaded record matches. Each outcome is in Records.')
    ).toBeVisible();
    expect(screen.queryByText(/Nothing failed/i)).not.toBeInTheDocument();

    await user.clear(search);
    await user.type(search, 'no-such-server-event');
    expect(await screen.findByText('No matching records found.')).toBeVisible();
    expect(screen.queryByText(/Nothing failed/i)).not.toBeInTheDocument();
  });
});
