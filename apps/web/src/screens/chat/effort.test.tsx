import type { ConversationTargetCatalog } from '@openkit/app-api-schemas';
import type { CoreClient } from '@openkit/core-client';
import { TurnSchema } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { AppRoutes } from '../../app/routes';
import { deferred } from '../../test/deferred';
import { coreFailure } from '../../test/operation-failure';
import { repeatChange, unknownOutcome } from '../../test/sent-change';
import { useWorkspaceStore } from '../workspace-store';
import { chatKeys } from './data';

const THREAD = {
  id: 'th_00000000-0000-70a0-9cde-4561f64881c6',
  owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
  name: 'Effort conversation',
  preview: 'Effort conversation',
  status: 'active',
  createdAt: '2026-10-02T00:00:00.000Z',
  updatedAt: '2026-10-02T00:00:00.000Z',
};

const COMPLETED_TURN = TurnSchema.parse({
  id: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
  owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
  threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
  triggerActor: { kind: 'user', id: 'usr_00000000-0000-7609-aed5-db4b5c95e76c' },
  items: [],
  error: null,
  configVersion: null,
  startedAt: '2026-10-02T00:00:00.000Z',
  completedAt: '2026-10-02T00:00:01.000Z',
  durationMs: 1000,
  status: 'completed',
});

const CONVERSATION_TARGET = {
  workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
  threadId: null,
  defaultTargetRef: 'internal-role:assistant',
  targets: [
    {
      targetRef: 'internal-role:assistant',
      kind: 'assistant' as const,
      label: 'Assistant',
      description: 'Workspace assistant',
      availability: 'available' as const,
      unavailableReason: null,
      threadId: null,
      profileId: null,
      logicalModels: [{ id: 'default', label: 'Default', capabilities: ['chat'] }],
      defaultLogicalModelId: 'default',
    },
  ],
};

type CoreOverrides = Partial<Record<string, unknown>>;
type AppOverrides = Partial<Record<string, unknown>>;

/** Build a fake CoreClient; per-test overrides replace individual methods. */
function makeClient(core: CoreOverrides = {}, app: AppOverrides = {}): CoreClient {
  const client = {
    core: {
      meta: vi.fn().mockResolvedValue({}),

      ...core,
    },
    app: {
      ...app,
    },

    operations: {
      'thread.list': vi.fn().mockResolvedValue({ items: [] }),
      'conversation.targets': vi
        .fn()
        .mockImplementation(
          ({ workspaceId, threadId }: { workspaceId: string; threadId?: string }) =>
            Promise.resolve({
              ...CONVERSATION_TARGET,
              workspaceId,
              threadId: threadId ?? null,
            })
        ),

      'thread.read': vi.fn().mockResolvedValue(THREAD),
      'thread.items': vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      'thread.create': vi
        .fn()
        .mockResolvedValue({ ...THREAD, id: 'th_00000000-0000-75c2-bada-0a01c17d153e' }),
      'thread.dashboard': vi.fn().mockResolvedValue({ turns: [] }),
      ...core,
      ...app,
      'workspace.list': vi
        .fn()
        .mockResolvedValueOnce({
          items: [
            { id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0', name: 'Market research' },
            { id: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6', name: 'Second workspace' },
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
        .mockImplementation(
          ((core['workspace.list'] ?? app['workspace.list']) as
            | CoreClient['operations']['workspace.list']
            | undefined) ??
            vi.fn().mockResolvedValue({
              items: [
                { id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0', name: 'Market research' },
                { id: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6', name: 'Second workspace' },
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
  if (app['conversation.navigation'] == null) {
    (
      client.operations as {
        'conversation.navigation': CoreClient['operations']['conversation.navigation'];
      }
    )['conversation.navigation'] = vi.fn(async ({ workspaceId }: { workspaceId: string }) => {
      const listed = await client.operations['thread.list']({ workspaceId: workspaceId });
      return {
        items: listed.items
          .filter((thread) => thread.status === 'active')
          .map((thread) => ({
            activity: 'chat' as const,
            lastActivityAt: thread.updatedAt,
            state: 'idle' as const,
            unreadCount: 0,
            thread: {
              ...thread,
              entryPath: 'conversation' as const,
              visibility: 'workspace' as const,
            },
          })),
      };
    });
  }
  return client;
}

/**
 * Render one route with an isolated query cache and expose that public cache seam.
 *
 * @param path Initial application route.
 * @param client Core Client fake used by the rendered application.
 * @returns The isolated TanStack Query client used by the render.
 */
function renderApp(path: string, client: CoreClient) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = (children: ReactNode) => (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  render(wrapper(<AppRoutes />));
  return queryClient;
}

beforeEach(() => {
  localStorage.clear();
  useWorkspaceStore.setState({ currentWorkspaceId: null });
});

/** Advertisements deliberately arrive out of order; the UI must use the Core order. */
const EFFORT_MODELS: ConversationTargetCatalog['targets'][number]['logicalModels'] = [
  {
    id: 'reasoner',
    label: 'Reasoner',
    capabilities: ['chat', 'reasoning'],
    reasoningEffortLevels: ['max', 'high', 'none', 'medium', 'xhigh', 'low', 'minimal'] as const,
  },
  {
    id: 'restricted',
    label: 'Restricted',
    capabilities: ['chat', 'reasoning'],
    reasoningEffortLevels: ['medium', 'low'] as const,
  },
  { id: 'plain', label: 'Plain', capabilities: ['chat'], reasoningEffortLevels: ['high'] as const },
  { id: 'empty', label: 'Empty', capabilities: ['reasoning'], reasoningEffortLevels: [] },
  { id: 'unadvertised', label: 'Unadvertised', capabilities: ['reasoning'] },
];

/** Keeps model metadata at the existing catalog seam, with no provider inference in fixtures. */
function effortCatalog() {
  return {
    ...CONVERSATION_TARGET,
    targets: CONVERSATION_TARGET.targets.map((target) => ({
      ...target,
      logicalModels: EFFORT_MODELS.map((model) => ({
        ...model,
        ...(model.reasoningEffortLevels
          ? { reasoningEffortLevels: [...model.reasoningEffortLevels] }
          : {}),
      })),
      defaultLogicalModelId: 'reasoner',
    })),
  };
}

/** Uses the existing React Aria model picker through its visible controls. */
async function chooseEffortModel(user: ReturnType<typeof userEvent.setup>, label: string) {
  await user.click(await screen.findByRole('button', { name: /Model$/ }));
  await user.click(await screen.findByRole('option', { name: label }));
}

/** Selects an advertised effort through the same picker behavior as a model. */
async function chooseEffort(user: ReturnType<typeof userEvent.setup>, label: string) {
  await user.click(await screen.findByRole('button', { name: /Thinking/ }));
  await user.click(await screen.findByRole('option', { name: label }));
}

describe.each([
  ['starter', '/new'],
  [
    'Thread',
    '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
  ],
])('Composer reasoning effort on %s', (surface, path) => {
  it('offers only advertised efforts in canonical order and updates with the model', async () => {
    const user = userEvent.setup();
    renderApp(
      path,
      makeClient({}, { 'conversation.targets': vi.fn().mockResolvedValue(effortCatalog()) })
    );
    const trigger = await screen.findByRole('button', { name: /Thinking/ });
    expect(trigger.closest('form')?.lastElementChild).toContainElement(trigger);
    await user.click(trigger);
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'None',
      'Minimal',
      'Low',
      'Medium',
      'High',
      'Xhigh',
      'Max',
    ]);
    await user.keyboard('{Escape}');
    await chooseEffortModel(user, 'Restricted');
    await user.click(screen.getByRole('button', { name: /Thinking/ }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Low',
      'Medium',
    ]);
  });

  it.each(['Plain', 'Empty', 'Unadvertised'])('hides effort for %s', async (model) => {
    const user = userEvent.setup();
    renderApp(
      path,
      makeClient({}, { 'conversation.targets': vi.fn().mockResolvedValue(effortCatalog()) })
    );
    await chooseEffortModel(user, model);
    expect(screen.queryByRole('button', { name: /Thinking/ })).not.toBeInTheDocument();
  });

  it('preselects the last recorded admitted effort only on a Thread and submits it explicitly', async () => {
    const user = userEvent.setup();
    const submitConversation = vi.fn().mockReturnValue(new Promise(() => {}));
    renderApp(
      path,
      makeClient(
        {},
        {
          'conversation.targets': vi.fn().mockResolvedValue(effortCatalog()),
          // The newer Turn has no override; it does not erase the last admitted choice.
          'thread.dashboard': vi.fn().mockResolvedValue({
            turns: [
              { ...COMPLETED_TURN, reasoningEffort: 'high' },
              { ...COMPLETED_TURN, id: 't2' },
            ],
          }),
          'conversation.submit': submitConversation,
        }
      )
    );
    const effort = await screen.findByRole('button', { name: /Thinking/ });
    if (surface === 'Thread') await waitFor(() => expect(effort).toHaveTextContent('High'));
    else {
      expect(effort).toHaveTextContent('Thinking');
      await chooseEffort(user, 'High');
    }
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Use the visible effort');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    expect(submitConversation.mock.calls[0]?.[0]).toMatchObject({
      reasoningEffort: 'high',
      logicalModelId: 'reasoner',
    });
  });

  it.each([undefined, 'high'] as const)(
    'has no preselection or submitted effort when the last effort %s is not advertised',
    async (reasoningEffort) => {
      const user = userEvent.setup();
      const catalog = effortCatalog();
      catalog.targets.forEach((target) => {
        target.defaultLogicalModelId = 'restricted';
      });
      const submitConversation = vi.fn().mockReturnValue(new Promise(() => {}));
      renderApp(
        path,
        makeClient(
          {},
          {
            'conversation.targets': vi.fn().mockResolvedValue(catalog),
            'thread.dashboard': vi
              .fn()
              .mockResolvedValue({ turns: [{ ...COMPLETED_TURN, reasoningEffort }] }),
            'conversation.submit': submitConversation,
          }
        )
      );
      expect(await screen.findByRole('button', { name: /Thinking/ })).toHaveTextContent('Thinking');
      await user.type(screen.getByRole('textbox', { name: 'Message' }), 'No override');
      await user.click(screen.getByRole('button', { name: 'Send message' }));
      await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
      expect(submitConversation.mock.calls[0]?.[0]).not.toHaveProperty('reasoningEffort');
    }
  );

  it('drops an incompatible choice on model change and derives preselection from this Thread', async () => {
    const user = userEvent.setup();
    renderApp(
      path,
      makeClient(
        {},
        {
          'conversation.targets': vi.fn().mockResolvedValue(effortCatalog()),
          'thread.dashboard': vi
            .fn()
            .mockResolvedValue({ turns: [{ ...COMPLETED_TURN, reasoningEffort: 'high' }] }),
        }
      )
    );
    await chooseEffort(user, 'Max');
    await chooseEffortModel(user, 'Restricted');
    expect(screen.getByRole('button', { name: /Thinking/ })).toHaveTextContent('Thinking');
    await chooseEffortModel(user, 'Reasoner');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Thinking/ })).toHaveTextContent(
        surface === 'Thread' ? 'High' : 'Thinking'
      )
    );
  });

  it('supports keyboard selection with a named control, visible focus tokens and focus restoration', async () => {
    const user = userEvent.setup();
    const submitConversation = vi.fn().mockReturnValue(new Promise(() => {}));
    renderApp(
      path,
      makeClient(
        {},
        {
          'conversation.targets': vi.fn().mockResolvedValue(effortCatalog()),
          'conversation.submit': submitConversation,
        }
      )
    );
    const trigger = await screen.findByRole('button', { name: /Thinking/ });
    await user.click(screen.getByRole('textbox', { name: 'Message' }));
    for (let step = 0; step < 8 && document.activeElement !== trigger; step += 1) {
      await user.tab();
    }
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveClass('focus-visible:outline-2', 'focus-visible:outline-focus');
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('listbox', { name: 'Thinking' })).toBeInTheDocument();
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(trigger).toHaveTextContent('Low');
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Keyboard effort');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    expect(submitConversation.mock.calls[0]?.[0]).toHaveProperty('reasoningEffort', 'low');
  });

  it.each([
    ['refusal', coreFailure(409, 'agent_work_paused', 'Work is paused.')],
    ['uncertainty', new TypeError('Transport closed')],
  ])(
    'retains the draft, artifact and effort across a catalog refresh after %s',
    async (kind, failure) => {
      const error = await failure;
      const user = userEvent.setup();
      const pending = deferred<unknown>();
      const submitConversation = vi
        .fn()
        .mockReturnValueOnce(pending.promise)
        .mockRejectedValue(error);
      let catalog = effortCatalog();
      const getConversationTargets = vi.fn().mockImplementation(() => Promise.resolve(catalog));
      const createThread = vi
        .fn()
        .mockResolvedValue({ ...THREAD, id: 'th_00000000-0000-75c2-bada-0a01c17d153e' });
      const cache = renderApp(
        path,
        makeClient(
          {
            'thread.create': createThread,
            'thread.read': vi.fn().mockResolvedValue({
              ...THREAD,
              id:
                surface === 'starter'
                  ? 'th_00000000-0000-75c2-bada-0a01c17d153e'
                  : 'th_00000000-0000-70a0-9cde-4561f64881c6',
            }),
            'artifact.list': vi.fn().mockResolvedValue({
              items: [
                { id: 'ar_00000000-0000-7bc1-85a3-6c0dfcf6ab5d', version: 2, title: 'Brief' },
              ],
            }),
          },
          {
            'conversation.targets': getConversationTargets,
            'conversation.submit': submitConversation,
          }
        )
      );
      await chooseEffort(user, 'High');
      await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
      await user.click(await screen.findByRole('button', { name: 'Brief' }));
      await user.keyboard('{Escape}');
      await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Exact draft  ');
      await user.click(screen.getByRole('button', { name: 'Send message' }));
      await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
      const first = structuredClone(submitConversation.mock.calls[0]);
      expect(first?.[0]).toEqual({
        workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        threadId:
          path === '/new'
            ? 'th_00000000-0000-75c2-bada-0a01c17d153e'
            : 'th_00000000-0000-70a0-9cde-4561f64881c6',
        input: 'Exact draft  ',
        targetRef: 'internal-role:assistant',
        logicalModelId: 'reasoner',
        reasoningEffort: 'high',
        artifactRefs: [
          { artifactId: 'ar_00000000-0000-7bc1-85a3-6c0dfcf6ab5d', artifactVersion: 2 },
        ],
        requestId: expect.any(String),
      });
      await waitFor(() => {
        expect(screen.queryByRole('heading', { name: 'What can we get done?' })).toBeNull();
        expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
      });
      catalog = effortCatalog();
      catalog.targets.forEach((target) => {
        target.logicalModels = target.logicalModels.map((model) =>
          model.id === 'reasoner' ? { ...model, reasoningEffortLevels: ['low'] } : model
        );
      });
      await act(async () => {
        await cache.invalidateQueries({ queryKey: ['conversation-targets'] });
      });
      await act(async () => pending.reject(error));
      expect(
        await screen.findByText(kind === 'uncertainty' ? unknownOutcome.message : 'Work is paused.')
      ).toBeInTheDocument();
      if (kind === 'refusal') {
        expect(screen.getByRole('button', { name: 'Edit' })).toBeVisible();
        expect(screen.queryByRole('button', { name: 'Check' })).toBeNull();
      }
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Exact draft  ');
      if (kind === 'uncertainty') {
        expect(screen.getByText('Brief')).toBeVisible();
        expect(screen.queryByRole('button', { name: 'Remove Brief' })).toBeNull();
        for (const name of [/Thinking/, /Conversation agent/, /Model$/]) {
          const picker = screen.queryByRole('button', { name });
          if (picker) expect(picker).toBeDisabled();
        }
      } else {
        expect(screen.getByRole('button', { name: 'Remove Brief' })).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: /Thinking/ }));
        expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Low']);
        await user.keyboard('{Escape}');
      }
      expect(submitConversation).toHaveBeenCalledTimes(1);
      if (kind === 'uncertainty') await repeatChange(user);
      else await user.click(screen.getByRole('button', { name: 'Send message' }));
      await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
      if (kind === 'uncertainty') expect(submitConversation.mock.calls[1]).toEqual(first);
      else
        expect(submitConversation.mock.calls[1]?.[0]).toEqual({
          ...first[0],
          requestId: expect.any(String),
        });
      expect(createThread).toHaveBeenCalledTimes(surface === 'starter' ? 1 : 0);
    }
  );

  it('retains omission on retry even when a later dashboard and catalog advertise an admitted effort', async () => {
    const user = userEvent.setup();
    const submitConversation = vi.fn().mockRejectedValue(new TypeError('Uncertain result'));
    const cache = renderApp(
      path,
      makeClient(
        {},
        {
          'conversation.targets': vi.fn().mockResolvedValue(effortCatalog()),
          'conversation.submit': submitConversation,
        }
      )
    );
    await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'Keep omission');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    // The start page also shows the notice for a moment; the retry is made on the page that stays.
    await screen.findByRole('heading', { level: 1, name: THREAD.name });
    expect(await screen.findByText(unknownOutcome.message)).toBeInTheDocument();
    const first = structuredClone(submitConversation.mock.calls[0]);
    expect(first?.[0]).not.toHaveProperty('reasoningEffort');
    await act(async () => {
      cache.setQueryData(
        chatKeys.dashboard(
          'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          surface === 'starter'
            ? 'th_00000000-0000-75c2-bada-0a01c17d153e'
            : 'th_00000000-0000-70a0-9cde-4561f64881c6'
        ),
        {
          turns: [{ ...COMPLETED_TURN, reasoningEffort: 'high' }],
        }
      );
      await cache.invalidateQueries({ queryKey: ['conversation-targets'] });
    });
    await repeatChange(user);
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
    expect(submitConversation.mock.calls[1]).toEqual(first);
  });
});
