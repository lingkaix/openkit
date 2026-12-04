import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { ItemSchema, ProductTurnSchema, workspaceIdForOwner } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testEntityId } from '../../../../nanocore/src/test-support/entity-ids.js';
import { CoreClientProvider } from '../../app/core-client';
import { AppRoutes } from '../../app/routes';
import { settingsKeys } from '../settings/data';
import { useWorkspaceStore } from '../workspace-store';

const FAILURE_MESSAGE =
  'Worker reported terminal status: failed. Last worker inference stream failed before completion.';

const THREAD = {
  id: 'th_00000000-0000-7b47-b9e3-5a516884858f',
  owner: { kind: 'workspace' as const, workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
  name: 'Failed worker task',
  preview: 'Failed worker task',
  status: 'active' as const,
  createdAt: '2026-09-16T05:20:00.000Z',
  updatedAt: '2026-09-16T05:21:24.892Z',
};

const USER_MESSAGE = ItemSchema.parse({
  id: 'it_00000000-0000-7d92-88f0-ce053bddd03c',
  owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
  threadId: 'th_00000000-0000-7b47-b9e3-5a516884858f',
  turnId: 'tu_00000000-0000-7a1a-a69e-d1682e886e7c',
  type: 'user-message',
  status: 'completed',
  actor: { kind: 'user', id: 'usr_00000000-0000-7968-a053-ad9e71464afe' },
  text: 'Start the worker task.',
  createdAt: '2026-09-16T05:20:00.000Z',
  completedAt: '2026-09-16T05:20:00.000Z',
});

const ACCEPTED_STATUS_ITEM = ItemSchema.parse({
  id: 'it_00000000-0000-76eb-a38d-371253d2bde1',
  owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
  threadId: 'th_00000000-0000-7b47-b9e3-5a516884858f',
  turnId: 'tu_00000000-0000-7a1a-a69e-d1682e886e7c',
  type: 'status',
  status: 'completed',
  level: 'info',
  title: 'Worker Turn accepted',
  summary: 'Conversation continued with agent_codex.',
  createdAt: '2026-09-16T05:20:01.000Z',
  completedAt: '2026-09-16T05:20:01.000Z',
});

const FAILED_DASHBOARD_TURN = ProductTurnSchema.parse({
  id: 'tu_00000000-0000-7a1a-a69e-d1682e886e7c',
  owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
  threadId: 'th_00000000-0000-7b47-b9e3-5a516884858f',
  triggerActor: { kind: 'user', id: 'usr_00000000-0000-7968-a053-ad9e71464afe' },
  items: [USER_MESSAGE, ACCEPTED_STATUS_ITEM],
  error: {
    code: 'worker_governance_turn_failed',
    message: FAILURE_MESSAGE,
  },
  configVersion: null,
  startedAt: '2026-09-16T05:20:00.000Z',
  completedAt: '2026-09-16T05:21:24.892Z',
  durationMs: null,
  status: 'failed',
});

const COMPLETED_DASHBOARD_TURN = ProductTurnSchema.parse({
  ...FAILED_DASHBOARD_TURN,
  status: 'completed',
  error: null,
});

const HISTORICAL_FAILURE_MESSAGE =
  'Worker reported terminal status: failed. Earlier worker inference stream failed before completion.';

const HISTORICAL_USER_MESSAGE = ItemSchema.parse({
  ...USER_MESSAGE,
  id: 'it_00000000-0000-7c02-9057-a964ac246063',
  turnId: 'tu_00000000-0000-780c-a2d1-635989a81c43',
  text: 'Start the earlier worker task.',
  createdAt: '2026-09-16T05:18:00.000Z',
  completedAt: '2026-09-16T05:18:00.000Z',
});

const HISTORICAL_ACCEPTED_STATUS_ITEM = ItemSchema.parse({
  ...ACCEPTED_STATUS_ITEM,
  id: 'it_00000000-0000-75c7-a970-cd6178bdb2bf',
  turnId: 'tu_00000000-0000-780c-a2d1-635989a81c43',
  createdAt: '2026-09-16T05:18:01.000Z',
  completedAt: '2026-09-16T05:18:01.000Z',
});

const LATER_USER_MESSAGE = ItemSchema.parse({
  ...USER_MESSAGE,
  id: 'it_00000000-0000-72f5-81b3-53ef9232c105',
  turnId: 'tu_00000000-0000-7d88-a3e7-a916baddc142',
  text: 'Continue after the failure.',
  createdAt: '2026-09-16T05:22:00.000Z',
  completedAt: '2026-09-16T05:22:00.000Z',
});

const LATER_ASSISTANT_DONE = ItemSchema.parse({
  id: 'it_00000000-0000-7de6-8bcf-1e4c1f8c9377',
  owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
  threadId: 'th_00000000-0000-7b47-b9e3-5a516884858f',
  turnId: 'tu_00000000-0000-7d88-a3e7-a916baddc142',
  type: 'assistant-message',
  status: 'completed',
  text: 'Done',
  createdAt: '2026-09-16T05:22:01.000Z',
  completedAt: '2026-09-16T05:22:01.000Z',
});

const HISTORICAL_FAILED_TURN = ProductTurnSchema.parse({
  ...FAILED_DASHBOARD_TURN,
  id: 'tu_00000000-0000-780c-a2d1-635989a81c43',
  items: [HISTORICAL_USER_MESSAGE, HISTORICAL_ACCEPTED_STATUS_ITEM],
  error: {
    code: 'worker_governance_turn_failed',
    message: HISTORICAL_FAILURE_MESSAGE,
  },
  startedAt: '2026-09-16T05:18:00.000Z',
  completedAt: '2026-09-16T05:19:24.892Z',
});

const LATER_COMPLETED_TURN = ProductTurnSchema.parse({
  ...COMPLETED_DASHBOARD_TURN,
  id: 'tu_00000000-0000-7d88-a3e7-a916baddc142',
  items: [LATER_USER_MESSAGE, LATER_ASSISTANT_DONE],
  startedAt: '2026-09-16T05:22:00.000Z',
  completedAt: '2026-09-16T05:22:01.000Z',
});

const MISSING_ERROR_FALLBACK = 'This run failed. Review the conversation before trying again.';

const EMPTY_FAILED_DASHBOARD_TURN = ProductTurnSchema.parse({
  ...FAILED_DASHBOARD_TURN,
  items: [],
});

const HISTORICAL_EMPTY_FAILED_TURN = ProductTurnSchema.parse({
  ...HISTORICAL_FAILED_TURN,
  items: [],
  error: null,
});

function makeClient(core: Record<string, unknown> = {}, app: Record<string, unknown> = {}) {
  return {
    core: {
      meta: vi.fn().mockResolvedValue({}),

      ...core,
    },
    app: {
      ...app,
    },

    operations: {
      'thread.list': vi.fn().mockResolvedValue({ items: [THREAD] }),
      // A completed, empty navigation read: the Thread route opens with its default activity.
      'conversation.navigation': vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      'turn.start': vi.fn(),
      'conversation.targets': vi.fn().mockResolvedValue({
        workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        threadId: 'th_00000000-0000-7b47-b9e3-5a516884858f',
        defaultTargetRef: 'internal-role:assistant',
        targets: [],
      }),
      'conversation.submit': vi.fn(),
      'task.start': vi.fn(),

      'thread.read': vi.fn().mockResolvedValue(THREAD),
      'thread.items': vi.fn().mockResolvedValue({
        items: [USER_MESSAGE, ACCEPTED_STATUS_ITEM],
        nextCursor: null,
      }),
      'thread.dashboard': vi
        .fn()
        .mockResolvedValue({ thread: THREAD, turns: [FAILED_DASHBOARD_TURN] }),
      ...core,
      ...app,
      'workspace.list': vi
        .fn()
        .mockResolvedValueOnce({
          items: [{ id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0', name: 'Market research' }].map(
            (workspace) => ({
              membershipStatus: 'active' as const,
              accessCause: 'membership' as const,
              workspace,
              isOwner: true,
              membershipRevision: 1,
              ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
              registryRevision: 1,
            })
          ),
        })
        .mockImplementation(
          ((core['workspace.list'] ?? app['workspace.list']) as
            | CoreClient['operations']['workspace.list']
            | undefined) ??
            vi.fn().mockResolvedValue({
              items: [
                { id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0', name: 'Market research' },
              ].map((workspace) => ({
                membershipStatus: 'active' as const,
                accessCause: 'membership' as const,
                workspace,
                isOwner: true,
                membershipRevision: 1,
                ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
                registryRevision: 1,
              })),
            })
        ),
    },
  } as unknown as CoreClient;
}

function renderTask(
  client: CoreClient,
  path = `/w/${workspaceIdForOwner(THREAD.owner)}/t/${THREAD.id}`
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = (children: ReactNode) => (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  render(wrapper(<AppRoutes />));
  return { client, queryClient };
}

beforeEach(() => {
  localStorage.clear();
  useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' });
});

describe('task runtime activity', () => {
  beforeEach(() => {
    localStorage.setItem('openkit.timeline.lens', 'full');
  });
  afterEach(() => {
    localStorage.removeItem('openkit.timeline.lens');
  });
  it.each([true, false])(
    'locates only a retained Turn from the current authorized Thread: %s',
    async (present) => {
      const prior = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
      const scroll = vi.fn();
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
        configurable: true,
        value: scroll,
      });
      try {
        const target = present ? FAILED_DASHBOARD_TURN.id : testEntityId('tu', 'tu_unavailable');
        const client = makeClient({
          'thread.items': vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
          'thread.dashboard': vi.fn().mockResolvedValue({
            thread: THREAD,
            turns: [
              { ...COMPLETED_DASHBOARD_TURN, status: 'pending', completedAt: null, items: [] },
            ],
          }),
        });
        renderTask(
          client,
          `/w/${workspaceIdForOwner(THREAD.owner)}/t/${THREAD.id}?turnId=${encodeURIComponent(target)}`
        );
        if (present) {
          expect(await screen.findByText('Selected run · Waiting to start')).toBeInTheDocument();
          await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
          expect(scroll.mock.contexts[0]).toHaveTextContent('Selected run · Waiting to start');
        } else {
          expect(
            await screen.findByText('This run is not in this conversation.')
          ).toBeInTheDocument();
          expect(scroll).not.toHaveBeenCalled();
        }
        expect(client.operations['turn.start']).not.toHaveBeenCalled();
        expect(client.operations['conversation.submit']).not.toHaveBeenCalled();
      } finally {
        if (prior) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', prior);
        else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
    }
  );

  it('shows activity once after the last interleaved group without inventing actions', async () => {
    renderTask(
      makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({
            items: [HISTORICAL_USER_MESSAGE, USER_MESSAGE, HISTORICAL_ACCEPTED_STATUS_ITEM],
            nextCursor: null,
          }),
        },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            thread: THREAD,
            turns: [HISTORICAL_FAILED_TURN, COMPLETED_DASHBOARD_TURN],
            runtimeActivity: [
              {
                turnId: 'tu_00000000-0000-780c-a2d1-635989a81c43',
                contentCapture: 'on',
                coverage: 'partial',
                entries: [
                  {
                    sequence: 4,
                    observedAt: '2026-09-16T05:20:02.000Z',
                    kind: 'failure',
                    label: 'Child activity failed',
                    text: '<button>Approve child</button> **not a gate**',
                    textTruncated: true,
                  },
                ],
                omittedEntryCount: 3,
              },
            ],
          }),
        }
      )
    );
    const activity = await screen.findByRole('region', { name: 'Runtime activity' });
    expect(screen.getAllByRole('region', { name: 'Runtime activity' })).toHaveLength(1);
    expect(activity).toHaveTextContent('Child activity failed');
    expect(activity).toHaveTextContent('<button>Approve child</button> **not a gate**');
    expect(activity.querySelector('button, strong')).toBeNull();
    expect(activity).toHaveTextContent('Activity coverage is partial.');
    expect(activity).toHaveTextContent('Full-content capture was enabled for this run.');
    expect(activity).toHaveTextContent('3 earlier activity entries not shown.');
    expect(activity).toHaveTextContent('Text shortened for this timeline.');
    expect(
      screen.getByText('Run accepted').compareDocumentPosition(activity) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(screen.getAllByText(HISTORICAL_FAILURE_MESSAGE)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Approve child' })).not.toBeInTheDocument();
  });

  it.each(['collecting', 'partial', 'unavailable'] as const)(
    'shows %s coverage for historical and latest Turns without Items',
    async (coverage) => {
      renderTask(
        makeClient(
          { 'thread.items': vi.fn().mockResolvedValue({ items: [], nextCursor: null }) },
          {
            'thread.dashboard': vi.fn().mockResolvedValue({
              thread: THREAD,
              turns: [
                { ...HISTORICAL_FAILED_TURN, items: [], status: 'completed', error: null },
                { ...COMPLETED_DASHBOARD_TURN, items: [] },
              ],
              runtimeActivity: [
                'tu_00000000-0000-780c-a2d1-635989a81c43',
                'tu_00000000-0000-7a1a-a69e-d1682e886e7c',
              ].map((turnId) => ({
                turnId,
                coverage,
                contentCapture:
                  turnId === 'tu_00000000-0000-780c-a2d1-635989a81c43' ? 'off' : 'unknown',
                entries: [],
                omittedEntryCount: 0,
              })),
            }),
          }
        )
      );
      expect(await screen.findAllByRole('region', { name: 'Runtime activity' })).toHaveLength(2);
      const message =
        coverage === 'collecting'
          ? 'Activity collection is ongoing.'
          : coverage === 'partial'
            ? 'Activity coverage is partial.'
            : 'Activity coverage is unavailable.';
      expect(screen.getAllByText(message)).toHaveLength(2);
      expect(screen.getByText('Full-content capture was off for this run.')).toBeInTheDocument();
      expect(screen.getByText('Full-content capture setting is unknown.')).toBeInTheDocument();
      expect(screen.queryByText('No messages yet')).not.toBeInTheDocument();
      expect(screen.queryByText(/no children|complete coverage/i)).not.toBeInTheDocument();
    }
  );
});

describe('inspected Turn Skill supply', () => {
  const workspaceId = workspaceIdForOwner(THREAD.owner);
  const skillDigest = `sha256:${'b'.repeat(64)}`;
  const otherDigest = `sha256:${'c'.repeat(64)}`;
  const baseSnapshot = {
    workspaceId,
    threadId: THREAD.id,
    agentSessionId: 'as_00000000-0000-7860-9e37-d1a60b30c856',
    agentId: 'agent_codex',
    packageId: 'aepkg_test',
    runtimeKind: 'opencode',
    backendKind: 'openshell',
    contentDigest: `sha256:${'d'.repeat(64)}`,
    createdAt: '2026-09-16T05:20:00.000Z',
  };
  const otherSnapshot = {
    ...baseSnapshot,
    snapshotId: 'aepsnap_other_turn',
    turnId: 'tu_00000000-0000-780c-a2d1-635989a81c43',
    snapshot: {
      supply: {
        skills: [
          {
            id: 'other-turn-skill',
            integrity: { sha256: otherDigest },
            selectionSource: 'current',
          },
        ],
      },
    },
  };
  const matchingSnapshot = {
    ...baseSnapshot,
    snapshotId: 'aepsnap_matching_turn',
    turnId: FAILED_DASHBOARD_TURN.id,
    snapshot: {
      supply: {
        skills: [
          {
            id: 'openkit-ops',
            integrity: { sha256: skillDigest },
            selectionSource: 'pin',
            target: '/private/worker/path',
          },
        ],
      },
    },
  };

  it('shows the Skills supplied by the exact inspected Turn environment snapshot', async () => {
    const user = userEvent.setup();
    const list = vi.fn().mockResolvedValue({ items: [otherSnapshot, matchingSnapshot] });
    const read = vi.fn().mockResolvedValue(matchingSnapshot);
    const catalogRead = vi.fn();
    renderTask(
      makeClient({
        'environment.snapshot-list': list,
        'environment.snapshot-read': read,
        'catalog.read': catalogRead,
      })
    );

    await user.click(await screen.findByRole('button', { name: 'Inspect' }));
    const inspector = await screen.findByRole('complementary', { name: 'Inspector' });
    const supply = await within(inspector).findByRole('region', { name: 'Skills supplied' });

    expect(within(supply).getByText('openkit-ops')).toBeInTheDocument();
    expect(within(supply).getByText(skillDigest)).toBeInTheDocument();
    expect(within(supply).getByText('Selection source: pin')).toBeInTheDocument();
    expect(within(supply).queryByText('other-turn-skill')).not.toBeInTheDocument();
    expect(within(supply).queryByText(/rules/i)).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('/private/worker/path');
    expect(list).toHaveBeenCalledWith({ workspaceId });
    expect(read).toHaveBeenCalledWith({ workspaceId, snapshotId: 'aepsnap_matching_turn' });
    expect(catalogRead).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'snapshot list',
      operation: 'environment.snapshot-list' as const,
      queryKey: () => settingsKeys.aepSnapshots(workspaceId),
    },
    {
      name: 'exact snapshot detail',
      operation: 'environment.snapshot-read' as const,
      queryKey: () => settingsKeys.aepSnapshot(workspaceId, 'aepsnap_matching_turn'),
    },
  ])(
    'keeps supplied Skills hidden after $name denial until a fresh authorized read',
    async ({ operation, queryKey }) => {
      const user = userEvent.setup();
      let phase: 'authorized' | 'denied' | 'unavailable' = 'authorized';
      const respond = <T,>(value: T): Promise<T> => {
        if (phase === 'denied') {
          return Promise.reject(
            new ApiCallError(403, 'Snapshot access denied.', { code: 'workspace_access_denied' })
          );
        }
        if (phase === 'unavailable') {
          return Promise.reject(new ApiCallError(503, 'Snapshot read unavailable.'));
        }
        return Promise.resolve(value);
      };
      const list = vi.fn(() =>
        operation === 'environment.snapshot-list'
          ? respond({ items: [matchingSnapshot] })
          : Promise.resolve({ items: [matchingSnapshot] })
      );
      const read = vi.fn(() =>
        operation === 'environment.snapshot-read'
          ? respond(matchingSnapshot)
          : Promise.resolve(matchingSnapshot)
      );
      const target = operation === 'environment.snapshot-list' ? list : read;
      const { queryClient } = renderTask(
        makeClient({
          'environment.snapshot-list': list,
          'environment.snapshot-read': read,
        })
      );

      await user.click(await screen.findByRole('button', { name: 'Inspect' }));
      const inspector = await screen.findByRole('complementary', { name: 'Inspector' });
      expect(
        await within(inspector).findByRole('region', { name: 'Skills supplied' })
      ).toBeInTheDocument();

      phase = 'denied';
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: queryKey() });
      });
      expect(target).toHaveBeenCalledTimes(2);
      await waitFor(() =>
        expect(within(inspector).queryByRole('region', { name: 'Skills supplied' })).toBeNull()
      );
      expect(within(inspector).queryByText('openkit-ops')).not.toBeInTheDocument();

      phase = 'unavailable';
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: queryKey() });
      });
      expect(target).toHaveBeenCalledTimes(3);
      expect(queryClient.getQueryState(queryKey())?.error).toMatchObject({ status: 503 });
      // Let the settled 503 observer update render before asserting continued absence.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(within(inspector).queryByRole('region', { name: 'Skills supplied' })).toBeNull();
      expect(within(inspector).queryByText('openkit-ops')).not.toBeInTheDocument();

      phase = 'authorized';
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: queryKey() });
      });
      expect(target).toHaveBeenCalledTimes(4);
      expect(await within(inspector).findByText('openkit-ops')).toBeInTheDocument();
    }
  );

  it('shows no Skill supply section when the inspected Turn has no snapshot', async () => {
    const user = userEvent.setup();
    const list = vi.fn().mockResolvedValue({ items: [otherSnapshot] });
    const read = vi.fn();
    renderTask(
      makeClient({
        'environment.snapshot-list': list,
        'environment.snapshot-read': read,
      })
    );

    await user.click(await screen.findByRole('button', { name: 'Inspect' }));
    const inspector = await screen.findByRole('complementary', { name: 'Inspector' });
    await waitFor(() => expect(list).toHaveBeenCalledWith({ workspaceId }));

    expect(within(inspector).queryByRole('region', { name: 'Skills supplied' })).toBeNull();
    expect(within(inspector).queryByText('other-turn-skill')).not.toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
  });
});

describe('task turn failure (dashboard reload)', () => {
  it('shows the dashboard failed Turn error on a fresh Task route without retrying', async () => {
    const { client } = renderTask(makeClient());

    expect(await screen.findByText(FAILURE_MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(FAILURE_MESSAGE);
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByText('Run accepted')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    await waitFor(() => expect(client.operations['turn.start']).not.toHaveBeenCalled());
    expect(client.operations['conversation.submit']).not.toHaveBeenCalled();
    expect(client.operations['task.start']).not.toHaveBeenCalled();
  });

  it('shows the server owner error and only its inspect action', async () => {
    const user = userEvent.setup();
    const summary = 'OpenKit could not finish this run because a system operation failed.';
    const turn = ProductTurnSchema.parse({
      ...FAILED_DASHBOARD_TURN,
      error: {
        code: 'worker_governance_turn_failed',
        message: FAILURE_MESSAGE,
        presentation: {
          class: 'system',
          summary,
          actions: [
            {
              kind: 'inspect',
              owner: 'turn',
              operation: 'turn.read',
              input: {
                workspaceId: workspaceIdForOwner(THREAD.owner),
                threadId: THREAD.id,
                turnId: FAILED_DASHBOARD_TURN.id,
              },
            },
          ],
        },
      },
    });
    renderTask(
      makeClient(
        {},
        { 'thread.dashboard': vi.fn().mockResolvedValue({ thread: THREAD, turns: [turn] }) }
      )
    );

    const links = await screen.findAllByRole('link', { name: 'Inspect this run' });
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toHaveAttribute(
        'href',
        expect.stringContaining(`turn=${FAILED_DASHBOARD_TURN.id}`)
      );
    }
    expect(screen.getAllByText(summary).length).toBeGreaterThan(0);
    expect(screen.queryByText(FAILURE_MESSAGE)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: 'Inspect' })[0]!);
    const inspector = await screen.findByRole('complementary', { name: 'Inspector' });
    expect(within(inspector).getByText(summary)).toBeInTheDocument();
    expect(within(inspector).getByRole('link', { name: 'Inspect this run' })).toBeInTheDocument();
  });

  it('keeps an unclassified owner error neutral and invents no action', async () => {
    const summary = 'This run ended with an error.';
    const turn = ProductTurnSchema.parse({
      ...FAILED_DASHBOARD_TURN,
      error: {
        code: 'not-a-known-code',
        message: FAILURE_MESSAGE,
        presentation: { class: 'unclassified', summary, actions: [] },
      },
    });
    renderTask(
      makeClient(
        {},
        { 'thread.dashboard': vi.fn().mockResolvedValue({ thread: THREAD, turns: [turn] }) }
      )
    );

    const owner = await screen.findByText(summary);
    expect(owner.closest('[data-owner-error="unclassified"]')).not.toBeNull();
    expect(screen.queryByRole('link', { name: 'Inspect this run' })).not.toBeInTheDocument();
    expect(screen.queryByText(FAILURE_MESSAGE)).not.toBeInTheDocument();
  });

  it('does not treat a completed dashboard Turn with an accepted status item as failed', async () => {
    renderTask(
      makeClient(
        {},
        {
          'thread.dashboard': vi
            .fn()
            .mockResolvedValue({ thread: THREAD, turns: [COMPLETED_DASHBOARD_TURN] }),
        }
      )
    );

    expect(await screen.findByText('Run accepted')).toBeInTheDocument();
    expect(screen.queryByText('Failed')).not.toBeInTheDocument();
    expect(screen.queryByText(FAILURE_MESSAGE)).not.toBeInTheDocument();
  });

  it('keeps an earlier failed Turn error beside that Turn after a later Turn completes', async () => {
    renderTask(
      makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({
            items: [
              HISTORICAL_USER_MESSAGE,
              HISTORICAL_ACCEPTED_STATUS_ITEM,
              LATER_USER_MESSAGE,
              LATER_ASSISTANT_DONE,
            ],
            nextCursor: null,
          }),
        },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            thread: THREAD,
            turns: [HISTORICAL_FAILED_TURN, LATER_COMPLETED_TURN],
          }),
        }
      )
    );

    const failure = await screen.findByText(HISTORICAL_FAILURE_MESSAGE);
    expect(screen.getByRole('alert')).toHaveTextContent(HISTORICAL_FAILURE_MESSAGE);
    expect(screen.queryByText('Failed')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(screen.getByText('Start the earlier worker task.')).toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(
      screen.getByText('Start the earlier worker task.').compareDocumentPosition(failure) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      failure.compareDocumentPosition(screen.getByText('Run 2')) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('preserves interleaved Items and shows each historical failure once', async () => {
    renderTask(
      makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({
            items: [
              HISTORICAL_USER_MESSAGE,
              USER_MESSAGE,
              {
                ...HISTORICAL_ACCEPTED_STATUS_ITEM,
                createdAt: '2026-09-16T05:20:01.000Z',
                completedAt: '2026-09-16T05:20:01.000Z',
              },
              LATER_USER_MESSAGE,
            ],
            nextCursor: null,
          }),
        },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            thread: THREAD,
            turns: [
              { ...HISTORICAL_FAILED_TURN, completedAt: '2026-09-16T05:21:30.000Z' },
              FAILED_DASHBOARD_TURN,
              LATER_COMPLETED_TURN,
            ],
          }),
        }
      )
    );
    const first = await screen.findByText('Start the earlier worker task.');
    const second = screen.getByText('Start the worker task.');
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      second.compareDocumentPosition(screen.getByText('Run accepted')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(screen.getAllByText(HISTORICAL_FAILURE_MESSAGE)).toHaveLength(1);
    expect(screen.getAllByText(FAILURE_MESSAGE)).toHaveLength(1);
    expect(screen.queryByText('Failed')).not.toBeInTheDocument();
  });

  it('still shows the latest failed Turn error when that Turn has no Items', async () => {
    renderTask(
      makeClient(
        { 'thread.items': vi.fn().mockResolvedValue({ items: [], nextCursor: null }) },
        {
          'thread.dashboard': vi
            .fn()
            .mockResolvedValue({ thread: THREAD, turns: [EMPTY_FAILED_DASHBOARD_TURN] }),
        }
      )
    );

    expect(await screen.findByText(FAILURE_MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(FAILURE_MESSAGE);
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(screen.queryByText('Done')).not.toBeInTheDocument();
  });

  it('keeps a no-Item failed Turn fallback error before a later completed Turn', async () => {
    renderTask(
      makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({
            items: [LATER_USER_MESSAGE, LATER_ASSISTANT_DONE],
            nextCursor: null,
          }),
        },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            thread: THREAD,
            turns: [HISTORICAL_EMPTY_FAILED_TURN, LATER_COMPLETED_TURN],
          }),
        }
      )
    );

    const failure = await screen.findByText(MISSING_ERROR_FALLBACK);
    expect(screen.getByRole('alert')).toHaveTextContent(MISSING_ERROR_FALLBACK);
    expect(screen.getByRole('alert')).not.toHaveTextContent('Done');
    expect(screen.queryByText('Failed')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(
      failure.compareDocumentPosition(screen.getByText('Run 2')) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });
});
