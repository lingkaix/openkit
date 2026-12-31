import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { ItemSchema, ProductTurnSchema, workspaceIdForOwner } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testEntityId } from '../../../../nanocore/src/test-support/entity-ids.js';
import { CoreClientProvider } from '../../app/core-client';
import { AppRoutes } from '../../app/routes';
import { runStartsKey } from '../run/data';
import { useWorkspaceStore } from '../workspace-store';
import { timelineCopy } from './timeline/copy';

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

const headerOfThread = () =>
  screen.getByRole('heading', { level: 1, name: THREAD.name }).closest('header')!;

/** What the page says outside the Timeline. */
const besideTheTimeline = (text: RegExp | string) =>
  screen.queryAllByText(text).filter((node) => !node.closest('[data-timeline-scroll]'));

describe('task runtime activity', () => {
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
});

describe('inspected Turn Skill supply', () => {
  const workspaceId = workspaceIdForOwner(THREAD.owner);
  const skillDigest = `sha256:${'b'.repeat(64)}`;
  const otherDigest = `sha256:${'c'.repeat(64)}`;
  const baseSnapshot = {
    workspaceId,
    threadId: THREAD.id,
    launchId: 'launch_00000000-0000-7860-9e37-d1a60b30c856',
    agentId: 'agent_codex',
    packageId: 'aepkg_test',
    runtimeKind: 'opencode',
    backendKind: 'openshell',
    contentDigest: `sha256:${'d'.repeat(64)}`,
    createdAt: '2026-09-16T05:20:00.000Z',
  };
  const earlierStart = {
    ...baseSnapshot,
    snapshotId: 'aepsnap_earlier_start',
    turnId: FAILED_DASHBOARD_TURN.id,
    snapshot: {
      supply: {
        skills: [
          {
            id: 'earlier-start-skill',
            integrity: { sha256: otherDigest },
            selectionSource: 'current',
          },
        ],
      },
    },
  };
  const latestStart = {
    ...baseSnapshot,
    snapshotId: 'aepsnap_latest_start',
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

  it('shows the Skills that the last start of the inspected Turn was given', async () => {
    const user = userEvent.setup();
    const list = vi.fn().mockResolvedValue({ items: [earlierStart, latestStart] });
    const catalogRead = vi.fn();
    renderTask(
      makeClient({
        'environment.snapshot-list': list,
        'catalog.read': catalogRead,
      })
    );

    await user.click(await screen.findByRole('button', { name: 'See details' }));
    const inspector = await screen.findByRole('complementary', { name: 'Run details' });
    const supply = await within(inspector).findByRole('region', { name: 'Skills supplied' });

    expect(within(supply).getByText('openkit-ops')).toBeInTheDocument();
    expect(within(supply).getByText(skillDigest)).toBeInTheDocument();
    expect(within(supply).getByText('Selection source: pin')).toBeInTheDocument();
    expect(within(supply).queryByText('earlier-start-skill')).not.toBeInTheDocument();
    expect(within(supply).queryByText(/rules/i)).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('/private/worker/path');
    expect(list).toHaveBeenCalledWith({ workspaceId, turnId: FAILED_DASHBOARD_TURN.id });
    expect(catalogRead).not.toHaveBeenCalled();
  });

  it('keeps supplied Skills hidden after a denial until a fresh authorized read', async () => {
    const user = userEvent.setup();
    const queryKey = runStartsKey(workspaceId, FAILED_DASHBOARD_TURN.id);
    const list = vi.fn().mockResolvedValue({ items: [latestStart] });
    const { queryClient } = renderTask(makeClient({ 'environment.snapshot-list': list }));

    await user.click(await screen.findByRole('button', { name: 'See details' }));
    const inspector = await screen.findByRole('complementary', { name: 'Run details' });
    expect(await within(inspector).findByText('openkit-ops')).toBeInTheDocument();

    list.mockRejectedValueOnce(
      new ApiCallError(403, 'Snapshot access denied.', { code: 'workspace_access_denied' })
    );
    await act(() => queryClient.refetchQueries({ queryKey }));
    await waitFor(() =>
      expect(within(inspector).queryByRole('region', { name: 'Skills supplied' })).toBeNull()
    );

    list.mockRejectedValueOnce(new ApiCallError(503, 'Snapshot read unavailable.'));
    await act(() => queryClient.refetchQueries({ queryKey }));
    expect(queryClient.getQueryState(queryKey)?.error).toMatchObject({ status: 503 });
    // Let the settled 503 observer update render before asserting continued absence.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(within(inspector).queryByRole('region', { name: 'Skills supplied' })).toBeNull();

    await act(() => queryClient.refetchQueries({ queryKey }));
    expect(await within(inspector).findByText('openkit-ops')).toBeInTheDocument();
  });

  it('shows no Skill supply section when no start of the inspected Turn is recorded', async () => {
    const user = userEvent.setup();
    const list = vi.fn().mockResolvedValue({ items: [] });
    renderTask(makeClient({ 'environment.snapshot-list': list }));

    await user.click(await screen.findByRole('button', { name: 'See details' }));
    const inspector = await screen.findByRole('complementary', { name: 'Run details' });
    await waitFor(() => expect(list).toHaveBeenCalled());

    expect(within(inspector).queryByRole('region', { name: 'Skills supplied' })).toBeNull();
    expect(within(inspector).getByRole('link', { name: 'How this run started' })).toHaveAttribute(
      'href',
      `/w/${workspaceId}/t/${THREAD.id}/runs/${FAILED_DASHBOARD_TURN.id}/environment`
    );
  });
});

describe('the header of a Thread', () => {
  it('keeps its commands and the details of the run in one menu', async () => {
    const user = userEvent.setup();
    renderTask(makeClient());
    const more = await screen.findByRole('button', { name: 'More' });
    expect(headerOfThread()).toContainElement(more);
    await user.click(more);
    const items = await screen.findAllByRole('menuitem');
    const names = ['Rename thread', 'Archive thread', 'Details of the run', 'Keyboard help'];
    expect(items).toHaveLength(names.length);
    names.forEach((name, index) => {
      expect(items[index]).toHaveAccessibleName(name);
    });
    await user.click(items[2]!);
    expect(await screen.findByRole('complementary', { name: 'Run details' })).toBeVisible();

    await user.click(more);
    await user.click(await screen.findByRole('menuitem', { name: 'Keyboard help' }));
    expect(
      await screen.findByRole('dialog', { name: timelineCopy.shortcutHelpTitle })
    ).toBeVisible();
  });

  it('says nothing about a run that ended well', async () => {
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
    await screen.findByText('Start the worker task.');
    expect(besideTheTimeline(/Finished|Idle|^Failed$/)).toEqual([]);
  });
});

describe('task turn failure (dashboard reload)', () => {
  it('says once, at the run that failed, that it failed, keeps the raw error in the run details, and does not retry', async () => {
    const user = userEvent.setup();
    const { client } = renderTask(makeClient());

    expect(await screen.findByRole('alert')).toHaveTextContent(MISSING_ERROR_FALLBACK);
    expect(screen.getAllByText(MISSING_ERROR_FALLBACK)).toHaveLength(1);
    expect(besideTheTimeline(MISSING_ERROR_FALLBACK)).toEqual([]);
    expect(within(headerOfThread()).queryByText('Failed')).not.toBeInTheDocument();
    expect(screen.queryByText(FAILURE_MESSAGE)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'See details' }));
    const details = await screen.findByRole('complementary', { name: 'Run details' });
    expect(within(details).getByText(FAILURE_MESSAGE)).toBeVisible();
    expect(client.operations['turn.start']).not.toHaveBeenCalled();
    expect(client.operations['conversation.submit']).not.toHaveBeenCalled();
    expect(client.operations['task.start']).not.toHaveBeenCalled();
  });

  it('shows the server owner error once, and its inspect action only in the run details', async () => {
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

    expect(await screen.findByRole('alert')).toHaveTextContent(summary);
    expect(screen.getAllByText(summary)).toHaveLength(1);
    expect(screen.queryByRole('link', { name: 'Inspect this run' })).not.toBeInTheDocument();
    expect(besideTheTimeline(summary)).toEqual([]);
    expect(screen.queryByText(FAILURE_MESSAGE)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'See details' }));
    const inspector = await screen.findByRole('complementary', { name: 'Run details' });
    expect(within(inspector).getByText(summary)).toBeInTheDocument();
    expect(within(inspector).getByRole('link', { name: 'Inspect this run' })).toHaveAttribute(
      'href',
      expect.stringContaining(`turn=${FAILED_DASHBOARD_TURN.id}`)
    );
  });

  it.each([
    ['failed', 'worker_governance_turn_failed'],
    ['interrupted', 'worker_outcome_unknown'],
  ] as const)('shows one unknown result for a run reported as %s', async (status, code) => {
    const summary = 'OpenKit lost the connection to the outside system.';
    const turn = ProductTurnSchema.parse({
      ...FAILED_DASHBOARD_TURN,
      status,
      error: {
        code,
        message: FAILURE_MESSAGE,
        presentation: { class: 'unknown-outcome', summary, actions: [] },
      },
    });
    renderTask(
      makeClient(
        {},
        { 'thread.dashboard': vi.fn().mockResolvedValue({ thread: THREAD, turns: [turn] }) }
      )
    );
    const message = "This did not finish. We can't tell whether it changed anything.";
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getAllByText(message)).toHaveLength(1);
    expect(screen.queryByText(summary)).not.toBeInTheDocument();
    const run = document.querySelector<HTMLElement>('[data-timeline-entry]');
    expect(run).toContainElement(screen.getByRole('alert'));
    expect(run).not.toHaveTextContent(/stopped|failed/i);
    expect(screen.queryByText('Failed')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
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

    expect(await screen.findByRole('alert')).toHaveTextContent(summary);
    expect(screen.queryByRole('link', { name: 'Inspect this run' })).not.toBeInTheDocument();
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

    const failure = await screen.findByRole('alert');
    expect(failure).toHaveTextContent(MISSING_ERROR_FALLBACK);
    expect(screen.queryByText(HISTORICAL_FAILURE_MESSAGE)).not.toBeInTheDocument();
    expect(screen.queryByText('Failed')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(screen.getByText('Start the earlier worker task.')).toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(
      screen.getByText('Start the earlier worker task.').compareDocumentPosition(failure) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      failure.compareDocumentPosition(screen.getByText('Continue after the failure.')) &
        Node.DOCUMENT_POSITION_FOLLOWING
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
      screen
        .getAllByRole('alert')
        .map((alert) => alert.closest('[data-timeline-entry]')?.getAttribute('data-timeline-entry'))
        .sort()
    ).toEqual([HISTORICAL_FAILED_TURN.id, FAILED_DASHBOARD_TURN.id].sort());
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

    expect(await screen.findByRole('alert')).toHaveTextContent(MISSING_ERROR_FALLBACK);
    expect(besideTheTimeline(MISSING_ERROR_FALLBACK)).toEqual([]);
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
      failure.compareDocumentPosition(screen.getByText('Continue after the failure.')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });
});
