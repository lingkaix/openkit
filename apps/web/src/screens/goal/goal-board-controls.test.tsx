import { type HumanAttentionRow, ThreadTimelineResponseSchema } from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { ItemSchema } from '@openkit/protocol';
import { GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE } from '@openkit/protocol/retained';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';
import { CoreClientProvider } from '../../app/core-client';
import { NewGoalDialog } from '../../app/StartWorkDialogs';
import { boardDefaults, firstAssignment, selectedCard } from '../../test/goal-fixtures';
import { coreFailure } from '../../test/operation-failure';
import {
  leaveChange,
  leaveLabel,
  lookAgain,
  repeatChange,
  unknownOutcome,
} from '../../test/sent-change';
import type { GoalMentionDelivery } from '../chat/ItemView';
import { ThreadScreen } from '../chat/ThreadScreen';
import type { GoalCard, GoalView } from './data';
import { GoalScreen } from './GoalScreen';

vi.mock('../../app/core-client', async (original) => ({
  ...(await original<typeof import('../../app/core-client')>()),
  useConnection: () => ({ checking: false, failed: false, connected: true }),
}));
vi.mock('../chat/data', async (original) => ({
  ...(await original<typeof import('../chat/data')>()),
  useCurrentWorkspaceId: (id: string) => id,
}));

function GoalRouteNavWrapper({
  targetPath,
  allowBack,
}: {
  readonly targetPath: string;
  readonly allowBack?: boolean;
}) {
  const navigate = useNavigate();
  return (
    <>
      <button type="button" onClick={() => void navigate(targetPath)}>
        Go to Goal B
      </button>
      {allowBack && (
        <button type="button" onClick={() => void navigate(-1)}>
          Back to the first Goal
        </button>
      )}
      <GoalScreen key="goal" />
    </>
  );
}

const AT = '2026-12-27T12:00:00.000Z';
const WS = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
const GOAL_THREAD = 'th_00000000-0000-70a0-9cde-4561f64881c6';
const OWNER = 'usr_00000000-0000-7000-8000-000000000001';
const OTHER_MEMBER = 'usr_00000000-0000-7000-8000-000000000002';
const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const DELIVERY_1 = 'it_00000000-0000-7000-8000-000000000101';
const DELIVERY_2 = 'it_00000000-0000-7000-8000-000000000102';
const ARTIFACT_1 = 'ar_00000000-0000-7000-8000-000000000201';
const TURN_1 = 'tu_00000000-0000-7da3-a7fc-80982f9b215e';

const WORKSPACE_AGENTS = [
  { id: 'agent_pi', name: 'Pi Worker', status: 'enabled' },
  { id: 'agent_codex', name: 'Codex Worker', status: 'enabled' },
  { id: 'goal-coordinator', name: 'Goal Coordinator', status: 'enabled' },
];

function cardFixture(
  cardId: string,
  description: string,
  overrides: Partial<GoalCard> = {}
): GoalCard {
  return {
    cardId,
    goalId: 'g1',
    description,
    ...selectedCard,
    boardOrder: 0,
    revision: 1,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

function makeDelegation(input: {
  rootCardId: string | null;
  actions: ('turn.run' | 'tool.use' | 'vault.use' | 'network.egress')[];
  agentIds?: string[];
  revision?: number;
}) {
  const revision = input.revision ?? 1;
  return {
    id: `goal-domain:g1:r${revision}`,
    kind: 'delegation' as const,
    state: 'active' as const,
    purpose: 'goal-domain' as const,
    author: { kind: 'human' as const, id: OWNER },
    authority: { kind: 'human' as const, userId: OWNER },
    authoredAt: AT,
    delegate: { kind: 'agent' as const, id: 'goal-coordinator' },
    scope: {
      subjects: (input.agentIds ?? ['agent_pi']).map((id) => ({ kind: 'agent' as const, id })),
      resources: [
        {
          kind: 'container' as const,
          container: {
            kind: 'goal' as const,
            id: 'g1',
            owner: { kind: 'workspace' as const, workspaceId: WS },
          },
        },
        {
          kind: 'container' as const,
          container: {
            kind: 'workspace' as const,
            id: WS,
            owner: { kind: 'workspace' as const, workspaceId: WS },
          },
        },
      ],
      actions: input.actions,
    },
    lifetime: {
      anchor: {
        owner: { kind: 'workspace' as const, workspaceId: WS },
        kind: 'goal' as const,
        id: 'g1',
      },
    },
    source: {
      workspaceId: WS,
      goalId: 'g1',
      intentRevision: revision,
      commandRequestId: '00000000-0000-7000-8000-000000000010',
      rootCardId: input.rootCardId,
    },
  };
}

function baseView(overrides: Partial<GoalView> = {}): GoalView {
  return {
    goal: {
      goalId: 'g1',
      workspaceId: WS,
      threadId: GOAL_THREAD,
      responsibleUserId: OWNER,
      responsibleActorContext: { kind: 'local', userId: OWNER },
      intent: 'Publish the field guide',
      intentRevision: 0,
      intentHistory: [
        {
          revision: 0,
          intent: 'Publish the field guide',
          actorId: OWNER,
          at: AT,
          commandRequestId: '00000000-0000-7000-8000-000000000001',
          delegation: null,
        },
      ],
      ...boardDefaults,
      disposition: null,
      changeRevision: 1,
      consideredRevision: 1,
      createdAt: AT,
      updatedAt: AT,
    },
    cards: [
      cardFixture('c_map', 'Draft trail map sheet', {
        line: 'Maps',
        labels: ['print', 'cartography'],
      }),
      cardFixture('c_index', 'Proofread the index', { line: 'Editing', labels: ['print'] }),
    ],
    tasks: [],
    requests: [],
    board: {
      cardStates: {
        c_map: { status: 'ready', blockedReasons: [], returnCount: 0, upstreamChanged: false },
        c_index: { status: 'ready', blockedReasons: [], returnCount: 0, upstreamChanged: false },
      },
      issues: [],
    },
    ...overrides,
  };
}

function mountGoal(
  initialView: GoalView,
  options: {
    readonly otherThread?: string;
    readonly callerUserId?: string | null;
    readonly callerKind?: 'local' | 'session' | 'token';
    readonly canManageServerCredentials?: boolean;
    readonly callerError?: boolean;
    readonly attention?: HumanAttentionRow[];
    readonly feedItems?: readonly Record<string, unknown>[];
    readonly participants?: readonly {
      readonly kind: 'agent' | 'user';
      readonly id: string;
      readonly displayName: string;
    }[];
  } = {}
) {
  let currentView = initialView;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const timelineItems = (options.feedItems ?? []).map((value) => ({
    id: String(value.id),
    turnId: typeof value.turnId === 'string' ? value.turnId : TURN_1,
    type: typeof value.type === 'string' ? value.type : 'status',
    placement: 'narrative' as const,
    status: 'completed' as const,
    createdAt: AT,
    completedAt: AT,
    actor: null,
    detail: { kind: 'complete' as const, value },
    steer: null,
  }));
  const operations = {
    'goal.read': vi.fn(async () => currentView),
    'goal.intent.revise': vi.fn(async () => currentView),
    'goal.create': vi.fn(async () => currentView),
    'goal.card.create': vi.fn(async () => currentView),
    'goal.card.edit': vi.fn(async () => currentView),
    'goal.settings.update': vi.fn(async () => currentView),
    'goal.conversation.link': vi.fn(async () => currentView),
    'goal.entry.add': vi.fn(async () => currentView),
    'approval.respond': vi.fn(async () => ({})),
    'goal.completion.accept': vi.fn(async () => currentView),
    'workspace.resources': vi.fn(async () => ({ agents: WORKSPACE_AGENTS })),
    'caller.read': options.callerError
      ? vi.fn(async () => {
          throw new ApiCallError(503, 'Unavailable');
        })
      : vi.fn(async () => ({
          userId: options.callerUserId ?? OWNER,
          credential: { kind: options.callerKind ?? ('local' as const), scope: null },
        })),
    'credential.list': vi.fn(async () => ({
      canManageServerCredentials: options.canManageServerCredentials ?? false,
      tokens: [],
    })),
    'thread.items': vi.fn(async () => ({ items: options.feedItems ?? [], nextCursor: null })),
    'thread.timeline': vi.fn(async () =>
      ThreadTimelineResponseSchema.parse({
        workspaceId: WS,
        threadId: GOAL_THREAD,
        view: 'runs',
        runs:
          timelineItems.length > 0
            ? [
                {
                  id: TURN_1,
                  admissionOrder: 1,
                  status: 'completed',
                  triggerActor: { kind: 'user', id: OWNER },
                  agentId: null,
                  triggerSource: null,
                  startedAt: AT,
                  completedAt: AT,
                  durationMs: 100,
                  error: null,
                  long: false,
                  narrative: timelineItems,
                  plan: null,
                  noteItemIds: [],
                  finalItemId: null,
                  narrativeCursor: null,
                  statistics: {
                    steps: 0,
                    failedStepCount: 0,
                    failedCommandCount: 0,
                    filesChanged: 0,
                    messages: timelineItems.length,
                    itemCounts: {},
                    coverage: 'complete',
                  },
                  interruptedBy: { visibility: 'available', actor: null },
                  restrictedReferences: false,
                },
              ]
            : [],
        items: [],
        beforeCursor: null,
        afterCursor: null,
        itemWindow: null,
        anchor: null,
        catchUpAnchor: null,
        digest: { lines: [], coverage: 'complete' },
        restrictedReferences: false,
      })
    ),
    'thread.dashboard': vi.fn(async () => ({
      turns: [],
      pendingRequests: [],
      artifacts: [],
      taskInputs: [],
      participants: options.participants ?? [],
      thread: {
        id: GOAL_THREAD,
        owner: { kind: 'workspace', workspaceId: WS },
        name: 'Publish the field guide',
        preview: 'Publish the field guide',
        status: 'active',
        visibility: 'workspace',
        entryPath: 'conversation',
        createdAt: AT,
        updatedAt: AT,
      },
      viewerUserId: options.callerUserId ?? OWNER,
      workStatus: null,
      composer: { disabled: true, defaultAgentId: null },
      itemLog: { href: '/' },
    })),
    'attention.list': vi.fn(async () => ({ items: options.attention ?? [] })),
    'thread.read-state': vi.fn(async () => ({
      scope: 'window',
      readItemIds: [],
      unreadItemIds: [],
    })),
  };
  const client = { operations } as unknown as CoreClient;
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[`/w/${WS}/t/${GOAL_THREAD}`]}>
          <Routes>
            <Route
              path="/w/:workspaceId/t/:threadId"
              element={
                options.otherThread ? (
                  <GoalRouteNavWrapper targetPath={`/w/${WS}/t/${options.otherThread}`} allowBack />
                ) : (
                  <GoalScreen />
                )
              }
            />
          </Routes>
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  const setServerView = (next: GoalView) => {
    currentView = next;
  };
  return {
    ...rendered,
    operations,
    queryClient,
    setServerView,
    setView: async (next: GoalView) => {
      currentView = next;
      await act(async () => {
        queryClient.setQueryData(['goal', WS, GOAL_THREAD], next);
      });
    },
  };
}

afterEach(cleanup);

describe('Goal Web — Coordinator permission (#6)', () => {
  it('creates a Goal in NewGoalDialog without delegation first, then grants explicit permission with Core’s returned Goal ID', async () => {
    const user = userEvent.setup();
    const createdView = baseView({
      goal: {
        ...baseView().goal!,
        goalId: 'g_assigned_by_core',
        intent: 'Build field guide',
        intentRevision: 0,
      },
    });
    const goalCreate = vi.fn(async (_input: unknown) => createdView);
    const goalRevise = vi.fn(async (_input: unknown) => createdView);
    const client = {
      operations: {
        'goal.create': goalCreate,
        'goal.intent.revise': goalRevise,
        'workspace.resources': vi.fn(async () => ({ agents: WORKSPACE_AGENTS })),
      },
    } as unknown as CoreClient;
    const { container } = render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <CoreClientProvider client={client}>
          <MemoryRouter initialEntries={['/']}>
            <Routes>
              <Route path="/" element={<NewGoalDialog workspaceId={WS} />} />
              <Route path="/w/:workspaceId/t/:threadId" element={<div>Goal created route</div>} />
            </Routes>
          </MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );

    await user.click(screen.getByRole('button', { name: 'New Goal' }));
    const dialog = await screen.findByRole('dialog', { name: 'New Goal' });
    const optIn = within(dialog).getByRole('checkbox', {
      name: 'Give the Coordinator permission to start Workers now',
    });
    expect(optIn).not.toBeChecked();
    expect(
      within(dialog).getByText(/Without permission, no Worker work starts yet\./)
    ).toBeVisible();
    expect(dialog.textContent).not.toMatch(/\bdelegation\b|\bsubtree\b|\bwave\b/i);

    await user.type(within(dialog).getByLabelText('Goal intent'), 'Build field guide');
    await user.click(optIn);
    // Nothing preselected -> Create Goal stays disabled until a Worker and action are explicitly chosen.
    expect(within(dialog).getByRole('button', { name: 'Create Goal' })).toBeDisabled();
    const piBox = await within(dialog).findByRole('checkbox', { name: /Pi Worker/ });
    expect(piBox).not.toBeChecked();
    const runBox = within(dialog).getByRole('checkbox', {
      name: /Start and continue Worker runs/,
    });
    expect(runBox).not.toBeChecked();
    await user.click(piBox);
    expect(within(dialog).getByRole('button', { name: 'Create Goal' })).toBeDisabled();
    await user.click(runBox);
    expect(within(dialog).getByText('What the Coordinator may do on its own')).toBeVisible();
    expect(within(dialog).getByText('What still needs a person')).toBeVisible();
    expect(await axe(container)).toHaveNoViolations();

    await user.click(within(dialog).getByRole('button', { name: 'Create Goal' }));
    await waitFor(() => expect(goalRevise).toHaveBeenCalledOnce());
    expect(goalCreate).toHaveBeenCalledOnce();
    const createCall = goalCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(createCall).toMatchObject({
      workspaceId: WS,
      intent: 'Build field guide',
    });
    expect(createCall).not.toHaveProperty('delegation');

    // Second step uses the authoritative Goal ID returned by Core, never a Web-synthesized ID.
    expect(goalRevise).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WS,
        threadId: GOAL_THREAD,
        goalId: 'g_assigned_by_core',
        intent: 'Build field guide',
        expectedRevision: 0,
        delegation: {
          rootCardId: null,
          scope: {
            subjects: [{ kind: 'agent', id: 'agent_pi' }],
            resources: [
              {
                kind: 'container',
                container: {
                  kind: 'goal',
                  id: 'g_assigned_by_core',
                  owner: { kind: 'workspace', workspaceId: WS },
                },
              },
              {
                kind: 'container',
                container: {
                  kind: 'workspace',
                  id: WS,
                  owner: { kind: 'workspace', workspaceId: WS },
                },
              },
            ],
            actions: ['turn.run'],
          },
        },
      })
    );
    expect(await screen.findByText('Goal created route')).toBeVisible();
  });

  function withGrantedPermission(currentView: GoalView): GoalView {
    const granted = makeDelegation({
      rootCardId: null,
      actions: ['turn.run'],
      agentIds: ['agent_pi'],
      revision: 1,
    });
    return {
      ...currentView,
      goal: {
        ...currentView.goal!,
        intentRevision: 1,
        delegationRevision: 1,
        intentHistory: [
          ...currentView.goal!.intentHistory,
          {
            revision: 1,
            intent: currentView.goal!.intent,
            actorId: OWNER,
            at: AT,
            commandRequestId: '00000000-0000-7000-8000-000000000099',
            delegation: granted,
          },
        ],
      },
    };
  }

  async function grantPermission(
    user: ReturnType<typeof userEvent.setup>,
    permSection: HTMLElement
  ) {
    await user.click(within(permSection).getByRole('button', { name: 'Grant permission' }));
    await user.click(within(permSection).getByRole('radio', { name: 'Whole Goal' }));
    await user.click(await within(permSection).findByRole('checkbox', { name: /Pi Worker/ }));
    await user.click(
      within(permSection).getByRole('checkbox', { name: /Start and continue Worker runs/ })
    );
    await user.click(within(permSection).getByRole('button', { name: 'Save permission' }));

    expect(await within(permSection).findByText('Coordinator permission granted.')).toBeVisible();
  }

  it('a Goal whose permission was refused says so and offers Grant permission', async () => {
    const user = userEvent.setup();
    const empty = baseView({ goal: null, cards: [], board: { cardStates: {}, issues: [] } });
    let created = baseView({
      goal: { ...baseView().goal!, threadId: 'th_00000000-0000-7000-8000-000000000099' },
      cards: [],
      board: { cardStates: {}, issues: [] },
    });
    const { operations } = mountGoal(empty);
    operations['goal.read'].mockImplementation(async (input?: { readonly threadId?: string }) =>
      input?.threadId === created.goal!.threadId ? created : empty
    );
    const create = vi.fn().mockResolvedValue(created);
    const revise = vi
      .fn()
      .mockRejectedValueOnce(await coreFailure(403, 'forbidden', 'Forbidden'))
      .mockImplementationOnce(async () => {
        created = withGrantedPermission(created);
        return created;
      });
    operations['goal.create'] = create;
    operations['goal.intent.revise'] = revise;
    await user.type(await screen.findByLabelText('Goal intent'), 'Publish the field guide');
    await user.click(
      screen.getByRole('checkbox', { name: 'Give the Coordinator permission to start Workers now' })
    );
    await user.click(await screen.findByRole('checkbox', { name: /Pi Worker/ }));
    await user.click(screen.getByRole('checkbox', { name: /Start and continue Worker runs/ }));
    await user.click(screen.getByRole('button', { name: 'Create Goal' }));
    await screen.findByRole('heading', { name: 'Publish the field guide' });
    expect(
      await screen.findByText(/The Goal was created without Coordinator permission/)
    ).toBeVisible();
    expect(screen.queryByText(unknownOutcome.permission)).toBeNull();
    expect(screen.getByRole('button', { name: 'Grant permission' })).toBeEnabled();
    expect(create).toHaveBeenCalledOnce();
    expect(revise).toHaveBeenCalledOnce();

    await grantPermission(user, screen.getByRole('region', { name: 'Coordinator permission' }));
    expect(screen.queryByText(/The Goal was created without Coordinator permission/)).toBeNull();
    expect(revise).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledOnce();
  });

  it('repeats an unanswered Goal creation with the same request id, and opens the Goal while its permission has no answer', async () => {
    const user = userEvent.setup();
    let currentView = baseView({
      goal: {
        ...baseView().goal!,
        goalId: 'g_assigned_by_core',
        intent: 'Build field guide',
        intentRevision: 0,
      },
      cards: [],
      board: { cardStates: {}, issues: [] },
    });
    const goalCreate = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Network error'))
      .mockResolvedValueOnce(currentView);
    const goalRevise = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(503, 'Unavailable'))
      .mockImplementationOnce(async () => {
        currentView = withGrantedPermission(currentView);
        return currentView;
      });
    const client = {
      operations: {
        'goal.create': goalCreate,
        'goal.intent.revise': goalRevise,
        'goal.read': vi.fn(async () => currentView),
        'workspace.resources': vi.fn(async () => ({ agents: WORKSPACE_AGENTS })),
        'caller.read': vi.fn(async () => ({
          userId: OWNER,
          credential: { kind: 'local' as const, scope: null },
        })),
        'thread.items': vi.fn(async () => ({ items: [], nextCursor: null })),
        'thread.timeline': vi.fn(async () =>
          ThreadTimelineResponseSchema.parse({
            workspaceId: WS,
            threadId: GOAL_THREAD,
            view: 'runs',
            runs: [],
            items: [],
            beforeCursor: null,
            afterCursor: null,
            itemWindow: null,
            anchor: null,
            catchUpAnchor: null,
            digest: { lines: [], coverage: 'complete' },
            restrictedReferences: false,
          })
        ),
        'thread.dashboard': vi.fn(async () => ({
          turns: [],
          pendingRequests: [],
          artifacts: [],
          taskInputs: [],
          participants: [],
          thread: {
            id: GOAL_THREAD,
            owner: { kind: 'workspace', workspaceId: WS },
            name: 'Build field guide',
            preview: 'Build field guide',
            status: 'active',
            visibility: 'workspace',
            entryPath: 'conversation',
            createdAt: AT,
            updatedAt: AT,
          },
          viewerUserId: OWNER,
          workStatus: null,
          composer: { disabled: true, defaultAgentId: null },
          itemLog: { href: '/' },
        })),
        'attention.list': vi.fn(async () => ({ items: [] })),
        'thread.read-state': vi.fn(async () => ({
          scope: 'window',
          readItemIds: [],
          unreadItemIds: [],
        })),
      },
    } as unknown as CoreClient;

    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <CoreClientProvider client={client}>
          <MemoryRouter initialEntries={['/']}>
            <Routes>
              <Route path="/" element={<NewGoalDialog workspaceId={WS} />} />
              <Route path="/w/:workspaceId/t/:threadId" element={<GoalScreen />} />
            </Routes>
          </MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );

    await user.click(screen.getByRole('button', { name: 'New Goal' }));
    const dialog = await screen.findByRole('dialog', { name: 'New Goal' });
    await user.type(within(dialog).getByLabelText('Goal intent'), 'Build field guide');
    await user.click(
      within(dialog).getByRole('checkbox', {
        name: 'Give the Coordinator permission to start Workers now',
      })
    );
    await user.click(await within(dialog).findByRole('checkbox', { name: /Pi Worker/ }));
    await user.click(
      within(dialog).getByRole('checkbox', { name: /Start and continue Worker runs/ })
    );

    // First attempt fails at goal.create; retrying sends the exact same requestId (no second Goal).
    await user.click(within(dialog).getByRole('button', { name: 'Create Goal' }));
    await within(dialog).findByText(unknownOutcome.goal);
    expect(within(dialog).queryByRole('button', { name: 'Look again' })).toBeNull();
    const first = structuredClone(goalCreate.mock.calls[0]);
    await repeatChange(user, within(dialog));

    const permSection = await screen.findByRole('region', { name: 'Coordinator permission' });
    expect(goalCreate).toHaveBeenCalledTimes(2);
    expect(goalCreate.mock.calls[1]).toEqual(first);
    expect(goalCreate.mock.calls[0]![0]).not.toHaveProperty('delegation');
    expect(goalRevise).toHaveBeenCalledOnce();
    expect(screen.getByText('No active permission')).toBeVisible();
    await screen.findByText(unknownOutcome.permission);
    expect(screen.queryByText(/without Coordinator permission/)).toBeNull();
    expect(within(permSection).getByRole('button', { name: 'Grant permission' })).toBeDisabled();
    await lookAgain(user);
    await waitFor(() => expect(screen.getByRole('button', { name: leaveLabel })).toBeEnabled());
    expect(goalRevise).toHaveBeenCalledOnce();
    await leaveChange(user);
    expect(screen.queryByText(/without Coordinator permission/)).toBeNull();

    await grantPermission(user, permSection);
    expect(goalCreate).toHaveBeenCalledTimes(2);
  });

  it('repeats an unanswered creation from the empty Goal page, and holds a second change while the permission has no answer', async () => {
    const user = userEvent.setup();
    const CREATED_THREAD = 'th_00000000-0000-7000-8000-000000000099';
    const createdView = baseView({
      goal: {
        ...baseView().goal!,
        goalId: 'g_created_on_retry',
        threadId: CREATED_THREAD,
        intent: 'Build trail guide',
        intentRevision: 0,
        intentHistory: [
          {
            revision: 0,
            intent: 'Build trail guide',
            actorId: OWNER,
            at: AT,
            commandRequestId: '00000000-0000-7000-8000-000000000001',
            delegation: null,
          },
        ],
      },
      cards: [],
      board: { cardStates: {}, issues: [] },
    });
    const emptyView: GoalView = {
      ...baseView(),
      goal: null,
      cards: [],
      board: { cardStates: {}, issues: [] },
    };
    const goalCreate = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Network error'))
      .mockResolvedValueOnce(createdView);
    const goalRevise = vi.fn().mockRejectedValueOnce(new ApiCallError(503, 'Policy busy'));
    const { operations } = mountGoal(emptyView);
    operations['goal.read'].mockImplementation(async (input?: { readonly threadId?: string }) =>
      input?.threadId === CREATED_THREAD ? createdView : emptyView
    );
    operations['goal.create'] = goalCreate;
    operations['goal.intent.revise'] = goalRevise;

    const intentField = await screen.findByLabelText('Goal intent');
    await user.type(intentField, 'Build trail guide');
    await user.click(
      screen.getByRole('checkbox', {
        name: 'Give the Coordinator permission to start Workers now',
      })
    );
    await user.click(await screen.findByRole('checkbox', { name: /Pi Worker/ }));
    await user.click(screen.getByRole('checkbox', { name: /Start and continue Worker runs/ }));

    await user.click(screen.getByRole('button', { name: 'Create Goal' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(unknownOutcome.goal);
    const first = structuredClone(goalCreate.mock.calls[0]);
    // While the first create outcome is unknown, the original form cannot submit a second write with a fresh requestId.
    expect(screen.getByLabelText('Goal intent')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Create Goal' })).toBeDisabled();
    expect(goalCreate).toHaveBeenCalledTimes(1);

    await repeatChange(user, within(alert));

    await screen.findByRole('heading', { name: 'Build trail guide' });
    const permSection = screen.getByRole('region', { name: 'Coordinator permission' });
    expect(goalCreate).toHaveBeenCalledTimes(2);
    expect(goalCreate.mock.calls[1]).toEqual(first);
    expect(goalRevise).toHaveBeenCalledOnce();
    expect(operations['goal.read']).toHaveBeenCalledWith({
      workspaceId: WS,
      threadId: CREATED_THREAD,
    });
    expect(screen.queryByRole('heading', { name: 'Create Goal' })).toBeNull();
    await screen.findByText(unknownOutcome.permission);
    expect(screen.queryByText(/without Coordinator permission/)).toBeNull();
    expect(within(permSection).getByRole('button', { name: 'Grant permission' })).toBeDisabled();
    await lookAgain(user);
    await waitFor(() => expect(screen.getByRole('button', { name: leaveLabel })).toBeEnabled());
    expect(goalRevise).toHaveBeenCalledOnce();
    await leaveChange(user);
    expect(screen.queryByText(/without Coordinator permission/)).toBeNull();
    expect(goalCreate).toHaveBeenCalledTimes(2);
    expect(within(permSection).getByRole('button', { name: 'Grant permission' })).toBeEnabled();
  });
  it('holds intent and permission only for the Goal whose first permission has no answer', async () => {
    const user = userEvent.setup();
    const createdThread = 'th_00000000-0000-7000-8000-000000000099';
    const otherThread = 'th_00000000-0000-7000-8000-000000000098';
    const empty = baseView({ goal: null, cards: [], board: { cardStates: {}, issues: [] } });
    const created = baseView({ ...empty, goal: { ...baseView().goal!, threadId: createdThread } });
    const other = baseView({
      goal: {
        ...baseView().goal!,
        threadId: otherThread,
        goalId: 'g_other',
        intent: 'Write the school guide',
      },
    });
    let current = created;
    const create = vi.fn().mockResolvedValue(created);
    const revise = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Lost answer'))
      .mockRejectedValueOnce(await coreFailure(409, 'agent_work_paused', 'Work is paused.'));
    const { operations } = mountGoal(empty, { otherThread });
    operations['goal.read'].mockImplementation(async (input?: { threadId?: string }) =>
      input?.threadId === createdThread ? current : input?.threadId === otherThread ? other : empty
    );
    operations['goal.create'] = create;
    operations['goal.intent.revise'] = revise;
    await user.type(await screen.findByLabelText('Goal intent'), 'Publish the field guide');
    await user.click(
      screen.getByRole('checkbox', { name: 'Give the Coordinator permission to start Workers now' })
    );
    await user.click(await screen.findByRole('checkbox', { name: /Pi Worker/ }));
    await user.click(screen.getByRole('checkbox', { name: /Start and continue Worker runs/ }));
    await user.click(screen.getByRole('button', { name: 'Create Goal' }));
    await screen.findByRole('heading', { name: 'Publish the field guide' });
    await screen.findByText(unknownOutcome.permission);
    const editor = () => screen.getByRole('textbox', { name: 'Revised intent' });
    const grant = () => screen.getByRole('button', { name: 'Grant permission' });
    expect(editor()).toBeDisabled();
    expect(grant()).toBeDisabled();
    expect(create).toHaveBeenCalledOnce();
    expect(revise).toHaveBeenCalledOnce();
    const first = structuredClone(revise.mock.calls[0]![0]);
    expect(first).toMatchObject({
      threadId: createdThread,
      expectedRevision: 0,
      delegation: expect.any(Object),
      requestId: expect.any(String),
    });
    await user.click(screen.getByRole('button', { name: 'Go to Goal B' }));
    await screen.findByRole('heading', { name: 'Write the school guide' });
    expect(editor()).toBeEnabled();
    expect(grant()).toBeEnabled();
    expect(screen.queryByText(unknownOutcome.permission)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Back to the first Goal' }));
    await screen.findByText(unknownOutcome.permission);
    expect(editor()).toBeDisabled();
    expect(grant()).toBeDisabled();
    const goal = created.goal!;
    const intent = 'Publish a guide for summer';
    current = {
      ...created,
      goal: {
        ...goal,
        intent,
        intentRevision: 1,
        intentHistory: [
          ...goal.intentHistory,
          {
            ...goal.intentHistory[0]!,
            revision: 1,
            intent,
            commandRequestId: '00000000-0000-7000-8000-000000000002',
          },
        ],
      },
    };
    const reads = operations['goal.read'].mock.calls.length;
    await lookAgain(user);
    await screen.findByRole('heading', { name: intent });
    expect(operations['goal.read'].mock.calls.length).toBeGreaterThan(reads);
    expect(create).toHaveBeenCalledOnce();
    expect(revise).toHaveBeenCalledOnce();
    expect(editor()).toBeDisabled();
    await leaveChange(user);
    await user.type(editor(), 'Include the coast');
    await user.click(screen.getByRole('button', { name: 'Save intent' }));
    await waitFor(() => expect(revise).toHaveBeenCalledTimes(2));
    const next = revise.mock.calls[1]![0];
    expect(next).toMatchObject({
      threadId: createdThread,
      expectedRevision: 1,
      intent: 'Include the coast',
      requestId: expect.any(String),
    });
    expect(next.requestId).not.toBe(first.requestId);
    await waitFor(() => expect(editor()).toBeEnabled());
    expect(grant()).toBeEnabled();
    expect(screen.queryByText(unknownOutcome.permission)).toBeNull();
    expect(create).toHaveBeenCalledOnce();
  });
  it('grants permission for one card by title, shows plain-English scope, detects concurrent changes without overwriting, and takes back in one step', async () => {
    const user = userEvent.setup();
    const initial = baseView();
    const { container, operations, setServerView, setView } = mountGoal(initial);

    const section = await screen.findByRole('region', { name: 'Coordinator permission' });
    expect(screen.getByText('No active permission')).toBeVisible();
    expect(within(section).getByText(/No Worker work starts yet/)).toBeVisible();
    expect(section.textContent).not.toMatch(/\bdelegation\b|\bsubtree\b|\bwave\b/i);

    await user.click(within(section).getByRole('button', { name: 'Grant permission' }));
    expect(within(section).getByRole('button', { name: 'Save permission' })).toBeDisabled();

    // Choose one card and all cards below it by title.
    await user.click(
      within(section).getByRole('radio', { name: 'One card and all cards below it' })
    );
    await user.selectOptions(
      within(section).getByLabelText('Card to cover (and all cards below it)'),
      'c_map'
    );
    await user.click(await within(section).findByRole('checkbox', { name: /Pi Worker/ }));
    await user.click(
      within(section).getByRole('checkbox', { name: /Start and continue Worker runs/ })
    );
    await user.click(
      within(section).getByRole('checkbox', { name: /Let Workers use allowed Workspace tools/ })
    );
    expect(
      within(section).getByText(/Covers “Draft trail map sheet” and all cards below it\./)
    ).toBeVisible();
    expect(
      within(section).getByText(/Using saved secrets is not included in this permission\./)
    ).toBeVisible();
    expect(await axe(container)).toHaveNoViolations();

    const grantedView: GoalView = {
      ...initial,
      goal: {
        ...initial.goal!,
        intentRevision: 1,
        delegationRevision: 1,
        intentHistory: [
          ...initial.goal!.intentHistory,
          {
            revision: 1,
            intent: initial.goal!.intent,
            actorId: OWNER,
            at: AT,
            commandRequestId: '00000000-0000-7000-8000-000000000010',
            delegation: makeDelegation({
              rootCardId: 'c_map',
              actions: ['turn.run', 'tool.use'],
              revision: 1,
            }),
          },
        ],
      },
    };
    operations['goal.intent.revise'].mockImplementationOnce(async () => {
      setServerView(grantedView);
      return grantedView;
    });

    await user.click(within(section).getByRole('button', { name: 'Save permission' }));
    await waitFor(() =>
      expect(operations['goal.intent.revise']).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedRevision: 0,
          intent: 'Publish the field guide',
          delegation: expect.objectContaining({
            rootCardId: 'c_map',
            scope: expect.objectContaining({
              subjects: [{ kind: 'agent', id: 'agent_pi' }],
              actions: ['turn.run', 'tool.use'],
            }),
          }),
        })
      )
    );
    expect(await screen.findByText('Allowed: Draft trail map sheet and sub-cards')).toBeVisible();
    expect(within(section).getByText('Coordinator permission granted.')).toBeVisible();

    // Open Change permission, then simulate a concurrent revision bump -> Save freezes instead of overwriting.
    await user.click(within(section).getByRole('button', { name: 'Change permission' }));
    await setView({
      ...grantedView,
      goal: { ...grantedView.goal!, intentRevision: 2 },
    });
    expect(
      await within(section).findByText(/This Goal changed while you were editing permission/)
    ).toBeVisible();
    expect(within(section).getByRole('button', { name: 'Save permission' })).toBeDisabled();
    await user.click(within(section).getByRole('button', { name: 'Cancel' }));

    // Take back in one step: first simulate a 409 conflict -> refreshes instead of overwriting.
    operations['goal.intent.revise'].mockRejectedValueOnce(
      await coreFailure(409, 'revision_conflict', 'Revision conflict')
    );
    const readCountBefore = operations['goal.read'].mock.calls.length;
    await user.click(within(section).getByRole('button', { name: 'Take back permission' }));
    expect(
      await within(section).findByText(/This Goal changed meanwhile\. The page was refreshed/)
    ).toBeVisible();
    await waitFor(() =>
      expect(operations['goal.read'].mock.calls.length).toBeGreaterThan(readCountBefore)
    );

    // Next take-back succeeds in one step and shows the result.
    const withdrawnView: GoalView = {
      ...grantedView,
      goal: { ...grantedView.goal!, intentRevision: 3, delegationRevision: null },
    };
    operations['goal.intent.revise'].mockImplementationOnce(async () => {
      setServerView(withdrawnView);
      return withdrawnView;
    });
    await user.click(within(section).getByRole('button', { name: 'Take back permission' }));
    await waitFor(() =>
      expect(operations['goal.intent.revise']).toHaveBeenLastCalledWith(
        expect.objectContaining({
          expectedRevision: 2,
          delegation: null,
        })
      )
    );
    expect(
      await within(section).findByText(
        'Coordinator permission taken back. No new Worker runs can start under it.'
      )
    ).toBeVisible();
    expect(screen.getByText('No active permission')).toBeVisible();
  });

  it('shows permission state with no controls to a non-responsible member or when identity fails', async () => {
    const delegatedView = baseView();
    delegatedView.goal = {
      ...delegatedView.goal!,
      intentRevision: 1,
      delegationRevision: 1,
      intentHistory: [
        ...delegatedView.goal!.intentHistory,
        {
          revision: 1,
          intent: delegatedView.goal!.intent,
          actorId: OWNER,
          at: AT,
          commandRequestId: '00000000-0000-7000-8000-000000000010',
          delegation: makeDelegation({ rootCardId: null, actions: ['turn.run'], revision: 1 }),
        },
      ],
    };

    const other = mountGoal(delegatedView, { callerUserId: OTHER_MEMBER });
    const section = await screen.findByRole('region', { name: 'Coordinator permission' });
    expect(within(section).getByText('Covers the whole Goal.')).toBeVisible();
    expect(within(section).getByText('Start and continue Worker runs')).toBeVisible();
    expect(within(section).queryByRole('button', { name: 'Grant permission' })).toBeNull();
    expect(within(section).queryByRole('button', { name: 'Change permission' })).toBeNull();
    expect(within(section).queryByRole('button', { name: 'Take back permission' })).toBeNull();
    other.unmount();

    mountGoal(delegatedView, { callerError: true });
    const failedSection = await screen.findByRole('region', { name: 'Coordinator permission' });
    expect(within(failedSection).getByText('Covers the whole Goal.')).toBeVisible();
    expect(within(failedSection).queryByRole('button')).toBeNull();
  });
});

describe('Goal Web — Full approval disclosure and unavailable attachments', () => {
  it('distinguishes splits by exact replacementCardIds, group (wave), and changed inputs, renders unavailable attachments uniformly, and disables Approve when details are incomplete', async () => {
    const view = baseView({
      cards: [
        cardFixture('c_map', 'Draft trail map sheet', {
          upstreamInputs: [{ kind: 'unavailable', message: GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE }],
        }),
        cardFixture('c_index', 'Proofread the index'),
      ],
      requests: [
        {
          requestId: 'req_split',
          turnId: TURN_1,
          operation: 'goal.change.propose',
          state: 'pending',
          resolution: null,
          reason: null,
          decidingActorId: null,
          claim: 'unclaimed',
          disposition: null,
          exactIntent: {
            operation: 'goal.change.propose',
            goalId: 'g1',
            intentRevision: 0,
            summary: 'Split trail map into north and south sheets',
            operations: [
              {
                op: 'card.create',
                tempId: 'tmp_north',
                description: 'Draft north map sheet',
                wave: 'Wave Alpha',
                upstreamInputs: [
                  {
                    kind: 'artifact',
                    sourceCardId: 'c_index',
                    sourceDeliveryItemId: DELIVERY_1,
                    artifactId: ARTIFACT_1,
                    artifactVersion: 2,
                    digest: DIGEST_A,
                  },
                ],
              },
              {
                op: 'card.replace',
                sources: [{ cardId: 'c_map', expectedRevision: 1 }],
                replacementCardIds: ['tmp_north', 'c_index'],
                reason: 'Separate print sheets',
              },
            ],
            affectedCardRevisions: [{ cardId: 'c_map', revision: 1 }],
            proposalDigest: DIGEST_A,
          },
        },
        {
          requestId: 'req_incomplete',
          turnId: TURN_1,
          operation: 'goal.change.propose',
          state: 'pending',
          resolution: null,
          reason: null,
          decidingActorId: null,
          claim: 'unclaimed',
          disposition: null,
          exactIntent: {},
        },
        {
          requestId: 'req_unavailable_input',
          turnId: TURN_1,
          operation: 'goal.change.propose',
          state: 'pending',
          resolution: null,
          reason: null,
          decidingActorId: null,
          claim: 'unclaimed',
          disposition: null,
          exactIntent: {
            operation: 'goal.change.propose',
            goalId: 'g1',
            intentRevision: 0,
            summary: 'Attach later-withdrawn note',
            operations: [
              {
                op: 'card.edit',
                cardId: 'c_map',
                expectedRevision: 1,
                upstreamInputs: [
                  { kind: 'unavailable', message: GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE },
                ],
              },
            ],
            affectedCardRevisions: [{ cardId: 'c_map', revision: 1 }],
            proposalDigest: DIGEST_B,
          },
        },
      ],
    });
    view.board!.cardStates.c_map = {
      status: 'blocked',
      blockedReasons: ['attachment_unavailable'],
      returnCount: 0,
      upstreamChanged: false,
    };

    const { container } = mountGoal(view);
    await screen.findByText('Split trail map into north and south sheets');
    const mapCardItem = container.querySelector('#goal-card-c_map') as HTMLElement;
    expect(within(mapCardItem).getByText(GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE)).toBeVisible();
    expect(mapCardItem.textContent).not.toContain('attachment_unavailable');
    expect(mapCardItem.textContent).not.toContain('Some details are not shown');

    const articles = screen.getAllByRole('article');
    const splitCard = articles[0]!;
    expect(within(splitCard).getAllByText('Draft north map sheet')).toHaveLength(2);
    expect(within(splitCard).getByText('Wave Alpha')).toBeVisible();
    expect(within(splitCard).getByText(/Group:/)).toBeVisible();
    expect(splitCard.textContent).not.toMatch(/\bwave:/i);
    expect(within(splitCard).getByText(/Replaces:/)).toBeVisible();
    expect(within(splitCard).getByText(/Draft trail map sheet/)).toBeVisible();
    expect(within(splitCard).getByText(/Replaced by:/)).toBeVisible();
    expect(within(splitCard).getAllByText(/Proofread the index/)).toHaveLength(2);
    expect(within(splitCard).getByText(new RegExp(ARTIFACT_1))).toBeVisible();
    expect(within(splitCard).getByRole('button', { name: 'Approve' })).toBeEnabled();

    const incompleteCard = articles[1]!;
    expect(
      within(incompleteCard).getByText('Full details of this change are not available to review.')
    ).toBeVisible();
    expect(within(incompleteCard).getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(within(incompleteCard).getByRole('button', { name: 'Reject' })).toBeEnabled();

    const unavailableProposalCard = articles[2]!;
    expect(
      within(unavailableProposalCard).getByText(GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE)
    ).toBeVisible();
    expect(within(unavailableProposalCard).getByRole('button', { name: 'Reject' })).toBeEnabled();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('discloses every accepted card with its exact delivery on Goal completion acceptance', async () => {
    const view = baseView({
      cards: [
        cardFixture('c_map', 'Draft trail map sheet', {
          acceptedDelivery: {
            itemId: DELIVERY_1,
            threadId: GOAL_THREAD,
            turnId: TURN_1,
            cardRevision: 2,
            requirementRevision: 1,
            resultRefs: [{ artifactId: ARTIFACT_1, artifactVersion: 3, digest: DIGEST_A }],
            acceptedBy: { kind: 'user', id: OWNER },
            acceptedAt: AT,
          },
        }),
        cardFixture('c_index', 'Proofread the index'),
      ],
      requests: [
        {
          requestId: 'req_complete',
          turnId: TURN_1,
          operation: 'goal.completion.accept',
          state: 'pending',
          resolution: null,
          reason: null,
          decidingActorId: null,
          claim: 'unclaimed',
          disposition: null,
          exactIntent: {
            candidate: {
              intentRevision: 0,
              intent: 'Publish the field guide',
              summary: 'Map and index are ready for release',
              acceptedCards: [
                {
                  cardId: 'c_map',
                  cardRevision: 2,
                  requirementRevision: 1,
                  deliveryItemId: DELIVERY_1,
                },
                {
                  cardId: 'c_index',
                  cardRevision: 1,
                  requirementRevision: 0,
                  deliveryItemId: DELIVERY_2,
                },
              ],
              unresolvedWork: [],
              evidence: [{ kind: 'artifact', id: ARTIFACT_1, digest: DIGEST_B }],
            },
          },
        },
      ],
    });

    mountGoal(view);
    const article = await screen.findByRole('article');
    expect(within(article).getByText('Accepted cards (2):')).toBeVisible();
    expect(within(article).getByText('Draft trail map sheet')).toBeVisible();
    expect(within(article).getByText(DELIVERY_1)).toBeVisible();
    expect(within(article).getByText('Proofread the index')).toBeVisible();
    expect(within(article).getByText(DELIVERY_2)).toBeVisible();
    expect(within(article).getByText(new RegExp(`${ARTIFACT_1} v3`))).toBeVisible();
    expect(within(article).getByRole('button', { name: 'Accept completion' })).toBeEnabled();
  });
});

describe('Goal Web — Board filter and line/parent progress (#12)', () => {
  it('filters loaded cards by title, description, label, group, and line only, keeps archived opt-in, and excludes proposed cards from progress with no extra server call', async () => {
    const user = userEvent.setup();
    const view = baseView({
      cards: [
        cardFixture('c_parent', 'Trail map package', {
          line: 'Maps',
          labels: ['milestone'],
          wave: 'Batch 1',
        }),
        cardFixture('c_child_done', 'Draw contour lines — include coastal elevation bands.', {
          line: 'Maps',
          parentCardId: 'c_parent',
          labels: ['terrain'],
        }),
        cardFixture('c_child_open', 'Verify trail markers', {
          line: 'Maps',
          parentCardId: 'c_parent',
          labels: ['qa'],
        }),
        cardFixture('c_child_proposed', 'Add decorative compass', {
          line: 'Maps',
          parentCardId: 'c_parent',
          disposition: 'proposed',
        }),
        cardFixture('c_other_line', 'Proofread glossary', {
          line: 'Editing',
          labels: ['terrain'],
        }),
        cardFixture('c_archived', 'Old appendix draft', {
          line: 'Editing',
          labels: ['legacy'],
          archived: { reason: 'Superseded', actorId: OWNER, at: AT },
        }),
      ],
      board: {
        cardStates: {
          c_parent: { status: 'ready', blockedReasons: [], returnCount: 0, upstreamChanged: false },
          c_child_done: {
            status: 'done',
            blockedReasons: [],
            returnCount: 0,
            upstreamChanged: false,
          },
          c_child_open: {
            status: 'ready',
            blockedReasons: [],
            returnCount: 0,
            upstreamChanged: false,
          },
          c_child_proposed: {
            status: 'ready',
            blockedReasons: [],
            returnCount: 0,
            upstreamChanged: false,
          },
          c_other_line: {
            status: 'ready',
            blockedReasons: [],
            returnCount: 0,
            upstreamChanged: false,
          },
          c_archived: {
            status: 'done',
            blockedReasons: [],
            returnCount: 0,
            upstreamChanged: false,
          },
        },
        issues: [],
      },
    });

    const { operations } = mountGoal(view, {
      feedItems: [
        ItemSchema.parse({
          id: 'it_00000000-0000-7000-8000-000000000401',
          owner: { kind: 'workspace', workspaceId: WS },
          threadId: GOAL_THREAD,
          turnId: TURN_1,
          type: 'status',
          status: 'completed',
          level: 'info',
          title: 'Goal summary',
          summary: 'Elevation markers checked along ridge.',
          goalEntry: {
            kind: 'summary',
            author: { kind: 'user', id: OWNER },
            goalId: 'g1',
            cardId: 'c_child_open',
            cardRevision: 1,
            requirementRevision: 0,
            nodeOrder: 1,
            taskSequence: 1,
            supersedesItemId: null,
            body: 'Elevation markers checked along ridge.',
          },
          createdAt: AT,
          completedAt: AT,
        }),
        ItemSchema.parse({
          id: 'it_00000000-0000-7000-8000-000000000402',
          owner: { kind: 'workspace', workspaceId: WS },
          threadId: GOAL_THREAD,
          turnId: TURN_1,
          type: 'status',
          status: 'completed',
          level: 'info',
          title: 'Goal decision',
          summary: 'Use metric units throughout glossary.',
          goalEntry: {
            kind: 'decision',
            author: { kind: 'user', id: OWNER },
            goalId: 'g1',
            cardId: 'c_other_line',
            cardRevision: 1,
            scope: 'card',
            body: 'Use metric units throughout glossary.',
            rationale: 'Matches topographic map scale.',
            replacesItemId: null,
          },
          createdAt: AT,
          completedAt: AT,
        }),
      ],
    });

    const linesRegion = await screen.findByRole('region', { name: 'Lines' });
    // Line progress for Maps: 3 accepted cards (c_parent, c_child_done, c_child_open), 1 done, 1 proposed excluded.
    expect(within(linesRegion).getByText('1 of 3 done · 1 proposed (not counted)')).toBeVisible();
    // Parent progress on c_parent: 2 accepted children (c_child_done, c_child_open), 1 done, 1 proposed excluded.
    expect(
      within(linesRegion).getByText('Sub-cards: 1 of 2 done · 1 proposed (not counted)')
    ).toBeVisible();
    // Group label shown without 'wave'.
    expect(within(linesRegion).getByText('Group: Batch 1')).toBeVisible();

    const readsBeforeFilter = operations['goal.read'].mock.calls.length;
    const filterBox = within(linesRegion).getByRole('textbox', { name: 'Filter board' });
    expect(filterBox).toHaveAttribute('placeholder', 'Title, description, label, group, or line');

    // 1. Filter by label across lines -> matches c_child_done (Maps) and c_other_line (Editing).
    await user.type(filterBox, 'terrain');
    expect(
      within(linesRegion).getByRole('heading', {
        level: 3,
        name: 'Draw contour lines — include coastal elevation bands.',
      })
    ).toBeVisible();
    expect(
      within(linesRegion).getByRole('heading', { level: 3, name: 'Proofread glossary' })
    ).toBeVisible();
    expect(
      within(linesRegion).queryByRole('heading', { level: 3, name: 'Verify trail markers' })
    ).toBeNull();

    // 2. Filter by card description body -> matches c_child_done.
    await user.clear(filterBox);
    await user.type(filterBox, 'coastal elevation');
    expect(
      within(linesRegion).getByRole('heading', {
        level: 3,
        name: 'Draw contour lines — include coastal elevation bands.',
      })
    ).toBeVisible();
    expect(
      within(linesRegion).queryByRole('heading', { level: 3, name: 'Proofread glossary' })
    ).toBeNull();

    // 3. Filter by group -> matches c_parent.
    await user.clear(filterBox);
    await user.type(filterBox, 'Batch 1');
    expect(
      within(linesRegion).getByRole('heading', { level: 3, name: 'Trail map package' })
    ).toBeVisible();
    expect(
      within(linesRegion).queryByRole('heading', {
        level: 3,
        name: 'Draw contour lines — include coastal elevation bands.',
      })
    ).toBeNull();

    // 4. Filter by line -> matches c_other_line.
    await user.clear(filterBox);
    await user.type(filterBox, 'Editing');
    expect(
      within(linesRegion).getByRole('heading', { level: 3, name: 'Proofread glossary' })
    ).toBeVisible();
    expect(
      within(linesRegion).queryByRole('heading', { level: 3, name: 'Trail map package' })
    ).toBeNull();

    // 5. Does NOT search partial loaded feed summaries or decisions.
    await user.clear(filterBox);
    await user.type(filterBox, 'metric units');
    expect(within(linesRegion).getByText(/No cards match the current filter\./)).toBeVisible();

    // 6. Archived card stays excluded while searching until explicitly opted in.
    await user.clear(filterBox);
    await user.type(filterBox, 'appendix');
    expect(
      within(linesRegion).queryByRole('heading', { level: 3, name: 'Old appendix draft' })
    ).toBeNull();
    expect(within(linesRegion).getByText(/Archived cards are hidden/)).toBeVisible();
    await user.click(within(linesRegion).getByRole('button', { name: 'Show archived cards (1)' }));
    expect(
      within(linesRegion).getByRole('heading', { level: 3, name: 'Old appendix draft' })
    ).toBeVisible();

    // Filtering performs zero new server reads.
    expect(operations['goal.read']).toHaveBeenCalledTimes(readsBeforeFilter);
  });
});

describe('Goal Web — Role mention delivery states in Goal feed (#5)', () => {
  it('shows GoalView.mentionDeliveries on the Goal feed only to the sender and renders Received alone when agent ID is withheld', async () => {
    const noteItemId = 'it_00000000-0000-7000-8000-000000000501';
    const coordinatorMention = { kind: 'goal-holder' as const };
    const holderMention = { kind: 'card-role' as const, cardId: 'c_map', role: 'holder' as const };
    const reviewerMention = {
      kind: 'card-role' as const,
      cardId: 'c_map',
      role: 'reviewer' as const,
    };
    const feedItem = ItemSchema.parse({
      id: noteItemId,
      owner: { kind: 'workspace', workspaceId: WS },
      threadId: GOAL_THREAD,
      turnId: TURN_1,
      type: 'status',
      status: 'completed',
      level: 'info',
      title: 'Goal note',
      summary: 'Check coastal contour spacing before final export.',
      goalEntry: {
        kind: 'note',
        author: { kind: 'user', id: OWNER },
        goalId: 'g1',
        cardId: 'c_map',
        cardRevision: 1,
        body: 'Check coastal contour spacing before final export.',
        mentions: [coordinatorMention, holderMention, reviewerMention],
      },
      createdAt: AT,
      completedAt: AT,
    });

    const deliveries: GoalMentionDelivery[] = [
      { itemId: noteItemId, mention: coordinatorMention, state: 'received' },
      {
        itemId: noteItemId,
        mention: holderMention,
        state: 'received',
        recipientAgentId: 'agent_pi',
      },
      { itemId: noteItemId, mention: reviewerMention, state: 'waiting' },
    ];
    const viewWithDeliveries = {
      ...baseView(),
      mentionDeliveries: deliveries,
    } as GoalView;

    const first = mountGoal(viewWithDeliveries, {
      callerUserId: OWNER,
      feedItems: [feedItem],
      participants: [{ kind: 'agent', id: 'agent_pi', displayName: 'Pi Worker' }],
    });

    await waitFor(() => {
      expect(screen.getByText('Check coastal contour spacing before final export.')).toBeVisible();
      expect(screen.getByText('Coordinator: Received')).toBeVisible();
      expect(screen.getByText('Card holder: Received by Pi Worker')).toBeVisible();
      expect(screen.getByText('Reviewer: Waiting')).toBeVisible();
    });

    first.unmount();

    // Another member viewing the same Goal feed sees the note but never the sender's delivery lines.
    mountGoal(viewWithDeliveries, {
      callerUserId: OTHER_MEMBER,
      feedItems: [feedItem],
      participants: [{ kind: 'agent', id: 'agent_pi', displayName: 'Pi Worker' }],
    });
    await waitFor(() => {
      expect(screen.getByText('Check coastal contour spacing before final export.')).toBeVisible();
    });
    expect(screen.queryByText('Coordinator: Received')).toBeNull();
    expect(screen.queryByText('Card holder: Received by Pi Worker')).toBeNull();
    expect(screen.queryByText('Reviewer: Waiting')).toBeNull();
  });

  it('reuses the Goal view already read on a Goal Task Thread (no extra goal.read) to show sender role mention deliveries', async () => {
    const taskThreadId = 'th_00000000-0000-70a0-9cde-4561f64881d1';
    const noteItemId = 'it_00000000-0000-7000-8000-000000000502';
    const reviewerMention = {
      kind: 'card-role' as const,
      cardId: 'c_map',
      role: 'reviewer' as const,
    };
    const feedItem = ItemSchema.parse({
      id: noteItemId,
      owner: { kind: 'workspace', workspaceId: WS },
      threadId: taskThreadId,
      turnId: TURN_1,
      type: 'status',
      status: 'completed',
      level: 'info',
      title: 'Goal note',
      summary: 'Verify legend colors on the task sheet.',
      goalEntry: {
        kind: 'note',
        author: { kind: 'user', id: OWNER },
        goalId: 'g1',
        cardId: 'c_map',
        cardRevision: 1,
        body: 'Verify legend colors on the task sheet.',
        mentions: [reviewerMention],
      },
      createdAt: AT,
      completedAt: AT,
    });
    const goalView = {
      ...baseView({
        tasks: [
          {
            goalId: 'g1',
            cardId: 'c_map',
            cardRevision: 1,
            intentRevision: 0,
            requirementRevision: 0,
            role: 'worker',
            deliveryItemId: null,
            cadenceTickAt: null,
            threadId: taskThreadId,
            taskSequence: 1,
            admittedAt: AT,
            missing: false,
            agentId: 'agent_pi',
            turns: [],
          },
        ],
      }),
      mentionDeliveries: [
        { itemId: noteItemId, mention: reviewerMention, state: 'refused' },
      ] satisfies GoalMentionDelivery[],
    } as GoalView;
    const goalRead = vi.fn(async () => goalView);
    const taskThread = {
      id: taskThreadId,
      owner: { kind: 'workspace' as const, workspaceId: WS },
      parentThreadId: GOAL_THREAD,
      name: 'Draft trail map sheet',
      preview: 'Draft trail map sheet',
      status: 'active' as const,
      visibility: 'workspace' as const,
      entryPath: 'conversation' as const,
      createdAt: AT,
      updatedAt: AT,
    };
    const client = {
      operations: {
        'goal.read': goalRead,
        'workspace.list': vi.fn(async () => ({
          items: [
            {
              workspace: { id: WS, name: 'Field Guide', kind: 'general' },
              membershipStatus: 'active',
              accessCause: 'membership',
              effectiveRole: 'owner',
            },
          ],
          nextCursor: null,
        })),
        'thread.read': vi.fn(async () => taskThread),
        'thread.items': vi.fn(async () => ({ items: [feedItem], nextCursor: null })),
        'thread.timeline': vi.fn(async () =>
          ThreadTimelineResponseSchema.parse({
            workspaceId: WS,
            threadId: taskThreadId,
            view: 'runs',
            runs: [
              {
                id: TURN_1,
                admissionOrder: 1,
                status: 'completed',
                triggerActor: { kind: 'user', id: OWNER },
                agentId: 'agent_pi',
                triggerSource: null,
                startedAt: AT,
                completedAt: AT,
                durationMs: 100,
                error: null,
                long: false,
                narrative: [
                  {
                    id: feedItem.id,
                    turnId: TURN_1,
                    type: feedItem.type,
                    placement: 'narrative',
                    status: 'completed',
                    createdAt: AT,
                    completedAt: AT,
                    actor: null,
                    detail: { kind: 'complete', value: feedItem },
                    steer: null,
                  },
                ],
                plan: null,
                noteItemIds: [],
                finalItemId: null,
                narrativeCursor: null,
                statistics: {
                  steps: 0,
                  failedStepCount: 0,
                  failedCommandCount: 0,
                  filesChanged: 0,
                  messages: 1,
                  itemCounts: {},
                  coverage: 'complete',
                },
                interruptedBy: { visibility: 'available', actor: null },
                restrictedReferences: false,
              },
            ],
            items: [],
            beforeCursor: null,
            afterCursor: null,
            itemWindow: null,
            anchor: null,
            catchUpAnchor: null,
            digest: { lines: [], coverage: 'complete' },
            restrictedReferences: false,
          })
        ),
        'thread.dashboard': vi.fn(async () => ({
          turns: [],
          pendingRequests: [],
          artifacts: [],
          taskInputs: [],
          participants: [],
          thread: taskThread,
          viewerUserId: OWNER,
          workStatus: null,
          composer: { disabled: false, defaultAgentId: 'agent_pi' },
          itemLog: { href: '/' },
        })),
        'thread.read-state': vi.fn(async () => ({
          scope: 'window',
          readItemIds: [],
          unreadItemIds: [],
        })),
        'conversation.targets': vi.fn(async () => ({
          targets: [],
          defaultTargetRef: null,
        })),
        'artifact.list': vi.fn(async () => ({ items: [] })),
        'attention.list': vi.fn(async () => ({ items: [] })),
        'worker-environment.list': vi.fn(async () => ({ items: [], nextCursor: null })),
      },
    } as unknown as CoreClient;

    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <CoreClientProvider client={client}>
          <MemoryRouter initialEntries={[`/w/${WS}/t/${taskThreadId}`]}>
            <Routes>
              <Route path="/w/:workspaceId/t/:threadId" element={<ThreadScreen mode="task" />} />
            </Routes>
          </MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('Verify legend colors on the task sheet.')).toBeVisible();
      expect(screen.getByText('Reviewer: Refused')).toBeVisible();
    });
    // Shared TanStack Query key with PartOfGoal means zero extra goal.read requests.
    expect(goalRead).toHaveBeenCalledTimes(1);
  });

  it('offers Propose card and Note only to a non-responsible member and hides responsible-only board controls', async () => {
    const MEMBER = 'usr_00000000-0000-7000-8000-000000000099';
    const user = userEvent.setup();
    const view = baseView({
      requests: [
        {
          requestId: 'req_board_change_1',
          turnId: TURN_1,
          operation: 'goal.change.propose',
          state: 'pending',
          resolution: null,
          reason: null,
          decidingActorId: null,
          claim: 'unclaimed',
          disposition: null,
          exactIntent: {
            summary: 'Add trail index check',
            operations: [
              {
                op: 'card.create',
                description: 'Check index pagination',
                disposition: 'selected',
              },
            ],
          },
        },
      ],
      board: {
        cardStates: {
          c_map: {
            status: 'blocked',
            blockedReasons: ['stagnation_limit:3'],
            returnCount: 3,
            upstreamChanged: false,
          },
          c_index: { status: 'ready', blockedReasons: [], returnCount: 0, upstreamChanged: false },
        },
        issues: [],
      },
    });
    const { operations } = mountGoal(view, { callerUserId: MEMBER });

    // Propose card replaces Add card and sends disposition: 'proposed'.
    expect(
      await screen.findByRole('heading', { level: 3, name: 'Propose card' })
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add card' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Goal settings' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save intent' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Pause Goal' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Resume Goal' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Continue this card' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel Goal' })).toBeNull();

    // Starting a parallel conversation stays available to a writing teammate.
    await user.click(screen.getByRole('button', { name: 'Start conversation' }));
    await waitFor(() => {
      expect(operations['goal.conversation.link']).toHaveBeenCalledTimes(1);
      expect(operations['goal.conversation.link']).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: WS,
          threadId: GOAL_THREAD,
          goalId: 'g1',
        })
      );
    });

    // Pending proposal details stay readable even though decision buttons are withheld.
    expect(screen.getByText('Add trail index check')).toBeInTheDocument();

    await user.type(screen.getByLabelText('New card description'), 'Verify tide table dates');
    await user.click(screen.getByRole('button', { name: 'Propose card' }));
    await waitFor(() => {
      expect(operations['goal.card.create']).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: WS,
          threadId: GOAL_THREAD,
          goalId: 'g1',
          description: 'Verify tide table dates',
          disposition: 'proposed',
        })
      );
    });

    // Expanding a card allows Note entries only; edit/archive/cancel controls are hidden.
    const mapCard = screen.getByRole('listitem', { name: 'Draft trail map sheet' });
    await user.click(within(mapCard).getByRole('button', { name: 'Details' }));
    expect(within(mapCard).queryByLabelText('Card description')).toBeNull();
    expect(within(mapCard).queryByRole('button', { name: 'Save card' })).toBeNull();
    expect(within(mapCard).queryByRole('button', { name: 'Archive card' })).toBeNull();
    expect(within(mapCard).queryByRole('button', { name: 'Cancel card' })).toBeNull();

    const kindSelect = within(mapCard).getByLabelText('Entry kind') as HTMLSelectElement;
    expect(Array.from(kindSelect.options).map((option) => option.value)).toEqual(['note']);
    await user.type(within(mapCard).getByLabelText('Card entry'), 'Checked map legend');
    await user.click(within(mapCard).getByRole('button', { name: 'Post entry' }));
    await waitFor(() => {
      expect(operations['goal.entry.add']).toHaveBeenCalledWith(
        expect.objectContaining({
          entry: expect.objectContaining({
            cardId: 'c_map',
            kind: 'note',
            body: 'Checked map legend',
          }),
        })
      );
    });
  });
});

describe('Goal Web — Stopping state and concurrent draft revisions', () => {
  it('shows Stopping with waiting guidance, role-aware next step, and blocks write retry while keeping read refresh', async () => {
    const user = userEvent.setup();
    const openView = baseView();
    const stoppingView = baseView({
      goal: {
        ...baseView().goal!,
        stopping: {
          actorId: OWNER,
          reason: 'Wait for worker stop.',
          at: AT,
          target_terminal: 'Cancelled',
        },
      },
    });
    const { operations, queryClient, setView } = mountGoal(openView, { callerKind: 'local' });

    // A confirmed non-409 refusal on Start conversation while open offers Try again; transitioning
    // to Stopping must remove the mutating retry while keeping read-only refresh available.
    operations['goal.conversation.link'].mockRejectedValueOnce(
      await coreFailure(403, 'forbidden', 'Forbidden')
    );
    await user.click(await screen.findByRole('button', { name: 'Start conversation' }));
    const writeAlert = await screen.findByRole('alert');
    expect(within(writeAlert).getByText(/The change was not saved\./)).toBeVisible();
    expect(writeAlert).not.toHaveTextContent(/forbidden|Goal command rejected/);
    expect(within(writeAlert).getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(operations['goal.conversation.link']).toHaveBeenCalledTimes(1);

    await setView(stoppingView);

    expect(await screen.findByText('Stopping')).toBeVisible();
    expect(screen.queryByText('Active')).toBeNull();
    const stoppingNotice = screen.getByRole('status', { name: 'Goal stopping' });
    expect(within(stoppingNotice).getByText(/You can wait here while it finishes/)).toBeVisible();
    const cleanupLink = within(stoppingNotice).getByRole('link', {
      name: 'Cleanup in Server operations',
    });
    expect(cleanupLink).toHaveAttribute('href', '/settings/server-operations');
    expect(screen.getByRole('button', { name: 'Start conversation' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save intent' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add card' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Cancel Goal' })).toBeNull();
    // The stale failed write alert no longer offers a mutating Try again button.
    expect(
      within(screen.getByRole('alert')).queryByRole('button', { name: 'Try again' })
    ).toBeNull();
    expect(operations['goal.conversation.link']).toHaveBeenCalledTimes(1);

    // Read-only refresh failure still allows retrying the read while Stopping.
    operations['goal.read'].mockRejectedValueOnce(new ApiCallError(503, 'Unavailable'));
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['goal', WS, GOAL_THREAD] });
    });
    const refreshAlert = await screen.findByText(/Couldn't refresh this Goal/);
    const refreshBanner = refreshAlert.closest('[role="alert"]') as HTMLElement;
    expect(within(refreshBanner).getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(operations['goal.conversation.link']).toHaveBeenCalledTimes(1);

    cleanup();

    mountGoal(stoppingView, {
      callerUserId: OTHER_MEMBER,
      callerKind: 'session',
      canManageServerCredentials: false,
    });
    expect(await screen.findByText('Stopping')).toBeVisible();
    const memberNotice = screen.getByRole('status', { name: 'Goal stopping' });
    expect(
      within(memberNotice).getByText(/ask a deployment administrator to check Cleanup/)
    ).toBeVisible();
    expect(within(memberNotice).queryByRole('link')).toBeNull();
    expect(screen.getByRole('button', { name: 'Start conversation' })).toBeDisabled();
  });

  it('keeps the starting revision of a drafted Goal intent, waits for a distinct refresh on revision_conflict, retains draft on read failure, and keeps goal_closed distinct', async () => {
    const user = userEvent.setup();
    const initial = baseView();
    const refreshed: GoalView = {
      ...initial,
      goal: {
        ...initial.goal!,
        intent: 'Publish the coastal field guide',
        intentRevision: 1,
        intentHistory: [
          ...initial.goal!.intentHistory,
          {
            revision: 1,
            intent: 'Publish the coastal field guide',
            actorId: OWNER,
            at: AT,
            commandRequestId: '00000000-0000-7000-8000-000000000011',
            delegation: null,
          },
        ],
      },
    };
    const { operations, setView, setServerView } = mountGoal(initial);

    const intentField = await screen.findByRole('textbox', { name: 'Revised intent' });
    await user.type(intentField, 'Publish the alpine field guide');

    // Reject-first with a delayed goal.read: no false "Use newer version" choice against cached rev 0.
    let rejectRead!: (err: unknown) => void;
    operations['goal.read'].mockImplementationOnce(
      () =>
        new Promise<GoalView>((_resolve, reject) => {
          rejectRead = reject;
        })
    );
    operations['goal.intent.revise'].mockRejectedValueOnce(
      await coreFailure(409, 'revision_conflict', 'Revision conflict')
    );
    await user.click(screen.getByRole('button', { name: 'Save intent' }));

    await waitFor(() =>
      expect(operations['goal.intent.revise']).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedRevision: 0,
          intent: 'Publish the alpine field guide',
        })
      )
    );
    const loadingConflict = await screen.findByRole('region', { name: 'Goal intent conflict' });
    expect(within(loadingConflict).getByText(/Loading the newer version/)).toBeVisible();
    expect(within(loadingConflict).queryByRole('button', { name: 'Use newer version' })).toBeNull();
    expect(
      within(loadingConflict).queryByRole('button', { name: 'Keep my draft on newer version' })
    ).toBeNull();
    expect(intentField).toHaveValue('Publish the alpine field guide');

    // If the refresh read fails, retain the draft and still offer no false newer-version choice.
    await act(async () => {
      rejectRead(new ApiCallError(503, 'Temporarily unavailable'));
    });
    expect(
      await within(screen.getByRole('region', { name: 'Goal intent conflict' })).findByText(
        /newer version couldn't be loaded/
      )
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Use newer version' })).toBeNull();
    expect(intentField).toHaveValue('Publish the alpine field guide');

    // Retry the read-only refresh with a distinct server revision (1): now show all three choices.
    setServerView(refreshed);
    operations['goal.read'].mockResolvedValueOnce(refreshed);
    await user.click(
      within(screen.getByRole('region', { name: 'Goal intent conflict' })).getByRole('button', {
        name: 'Refresh',
      })
    );

    const conflict = await screen.findByRole('region', { name: 'Goal intent conflict' });
    expect(await within(conflict).findByText('Publish the coastal field guide')).toBeVisible();
    expect(within(conflict).getByText('Publish the alpine field guide')).toBeVisible();
    expect(within(conflict).getByRole('button', { name: 'Use newer version' })).toBeVisible();
    expect(
      within(conflict).getByRole('button', { name: 'Keep my draft on newer version' })
    ).toBeVisible();
    expect(within(conflict).getByRole('button', { name: 'Cancel' })).toBeVisible();
    expect(intentField).toHaveValue('Publish the alpine field guide');

    // Deliberately keep own draft on top of revision 1, merge both texts, and save.
    await user.click(
      within(conflict).getByRole('button', { name: 'Keep my draft on newer version' })
    );
    expect(intentField).toHaveValue('Publish the alpine field guide');
    await user.clear(intentField);
    await user.type(intentField, 'Publish the coastal and alpine field guide');
    const merged: GoalView = {
      ...refreshed,
      goal: {
        ...refreshed.goal!,
        intent: 'Publish the coastal and alpine field guide',
        intentRevision: 2,
      },
    };
    setServerView(merged);
    operations['goal.intent.revise'].mockResolvedValueOnce(merged);
    await user.click(screen.getByRole('button', { name: 'Save intent' }));

    await waitFor(() =>
      expect(operations['goal.intent.revise']).toHaveBeenLastCalledWith(
        expect.objectContaining({
          expectedRevision: 1,
          intent: 'Publish the coastal and alpine field guide',
        })
      )
    );

    // Taking over the newer version loads the newer text into the editor; Cancel clears without saving.
    await user.type(intentField, 'Draft awaiting newer text');
    await setView({
      ...merged,
      goal: {
        ...merged.goal!,
        intent: 'Publish the winter field guide',
        intentRevision: 3,
      },
    });
    const secondConflict = await screen.findByRole('region', { name: 'Goal intent conflict' });
    await user.click(within(secondConflict).getByRole('button', { name: 'Use newer version' }));
    expect(intentField).toHaveValue('Publish the winter field guide');
    await setView({
      ...merged,
      goal: {
        ...merged.goal!,
        intent: 'Publish the spring field guide',
        intentRevision: 4,
      },
    });
    const thirdConflict = await screen.findByRole('region', { name: 'Goal intent conflict' });
    await user.click(within(thirdConflict).getByRole('button', { name: 'Cancel' }));
    expect(intentField).toHaveValue('');
    expect(screen.queryByRole('region', { name: 'Goal intent conflict' })).toBeNull();

    // Typed 409 goal_closed proves the Goal is stopping or ended even before goal.read catches up:
    // never opens the revision chooser, immediately disables writes, retains the draft, and routes
    // Try again to a read-only refresh rather than resending the refused mutation.
    await user.type(intentField, 'Late edit after close');
    let resolveClosureRead!: (view: GoalView) => void;
    operations['goal.read'].mockImplementationOnce(
      () =>
        new Promise<GoalView>((resolve) => {
          resolveClosureRead = resolve;
        })
    );
    const readCallsBeforeClosed = operations['goal.read'].mock.calls.length;
    operations['goal.intent.revise'].mockRejectedValueOnce(
      await coreFailure(409, 'goal_closed', 'Goal closed')
    );
    await user.click(screen.getByRole('button', { name: 'Save intent' }));
    const closedAlert = await screen.findByRole('alert');
    expect(closedAlert).toHaveTextContent(
      'This Goal is stopping or has ended, so nothing was changed. Refresh to see where it stands.'
    );
    expect(closedAlert).not.toHaveTextContent(/goal_closed|Goal command rejected/);
    expect(screen.queryByRole('region', { name: 'Goal intent conflict' })).toBeNull();
    expect(intentField).toHaveValue('Late edit after close');
    expect(screen.getByRole('button', { name: 'Save intent' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Start conversation' })).toBeDisabled();

    const reviseCallsAtClosed = operations['goal.intent.revise'].mock.calls.length;
    await user.click(within(closedAlert).getByRole('button', { name: 'Try again' }));
    expect(operations['goal.intent.revise']).toHaveBeenCalledTimes(reviseCallsAtClosed);
    expect(operations['goal.read']).toHaveBeenCalledTimes(readCallsBeforeClosed + 1);
    expect(intentField).toHaveValue('Late edit after close');

    const stoppedAfterClose: GoalView = {
      ...merged,
      goal: {
        ...merged.goal!,
        intentRevision: 4,
        stopping: {
          reason: 'Goal closed while editing.',
          actorId: OWNER,
          at: AT,
          target_terminal: 'Cancelled',
        },
      },
    };
    setServerView(stoppedAfterClose);
    resolveClosureRead(stoppedAfterClose);
    expect(await screen.findByRole('status', { name: 'Goal stopping' })).toBeVisible();
    expect(operations['goal.intent.revise']).toHaveBeenCalledTimes(reviseCallsAtClosed);
    expect(intentField).toHaveValue('Late edit after close');
  });

  it('preserves card edit and Goal settings drafts across regrouping, filtering, failed refresh, and delayed conflict reads', async () => {
    const user = userEvent.setup();
    const initial = baseView();
    const { operations, queryClient, setServerView } = mountGoal(initial);

    // 1. Expand card c_map (Maps, revision 1) and draft changes.
    const mapCard = await screen.findByRole('listitem', { name: 'Draft trail map sheet' });
    await user.click(within(mapCard).getByRole('button', { name: 'Details' }));
    const cardDesc = within(mapCard).getByRole('textbox', { name: 'Card description' });
    await user.clear(cardDesc);
    await user.type(cardDesc, 'Draft trail map sheet with contours');

    // Filter hides c_map (unmounting CardEditor); clearing filter restores the dirty draft.
    const filterInput = screen.getByRole('textbox', { name: 'Filter board' });
    await user.type(filterInput, 'Proofread');
    expect(screen.queryByRole('listitem', { name: 'Draft trail map sheet' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Clear filter' }));
    const restoredCard = await screen.findByRole('listitem', { name: 'Draft trail map sheet' });
    expect(within(restoredCard).getByRole('textbox', { name: 'Card description' })).toHaveValue(
      'Draft trail map sheet with contours'
    );

    // Failed background refresh preserves the dirty card draft.
    operations['goal.read'].mockRejectedValueOnce(new ApiCallError(503, 'Refresh failed'));
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['goal', WS, GOAL_THREAD] });
    });
    expect(await screen.findByText(/Couldn't refresh this Goal/)).toBeVisible();
    expect(
      within(screen.getByRole('listitem', { name: 'Draft trail map sheet' })).getByRole('textbox', {
        name: 'Card description',
      })
    ).toHaveValue('Draft trail map sheet with contours');

    // Reject-first on Save card with delayed refresh that regroups c_map from Maps -> Editing (rev 2).
    const cardRefreshed: GoalView = {
      ...initial,
      goal: { ...initial.goal!, changeRevision: 2 },
      cards: [
        cardFixture('c_map', 'Draft trail map sheet with rivers', {
          revision: 2,
          line: 'Editing',
          labels: ['print', 'rivers'],
        }),
        initial.cards[1]!,
      ],
    };
    let resolveCardRead!: (value: GoalView) => void;
    operations['goal.read'].mockImplementationOnce(
      () =>
        new Promise<GoalView>((resolve) => {
          resolveCardRead = resolve;
        })
    );
    operations['goal.card.edit'].mockRejectedValueOnce(
      await coreFailure(409, 'revision_conflict', 'Revision conflict')
    );
    await user.click(
      within(screen.getByRole('listitem', { name: 'Draft trail map sheet' })).getByRole('button', {
        name: 'Save card',
      })
    );

    await waitFor(() =>
      expect(operations['goal.card.edit']).toHaveBeenCalledWith(
        expect.objectContaining({
          cardId: 'c_map',
          expectedRevision: 1,
          description: 'Draft trail map sheet with contours',
        })
      )
    );
    // Before delayed refresh finishes, no false "Use newer version" choice against rev 1.
    const loadingCardConflict = await within(
      screen.getByRole('listitem', { name: 'Draft trail map sheet' })
    ).findByRole('region', { name: 'Card edit conflict' });
    expect(
      within(loadingCardConflict).queryByRole('button', { name: 'Use newer version' })
    ).toBeNull();

    // Delayed read resolves with c_map regrouped from Maps -> Editing at revision 2.
    setServerView(cardRefreshed);
    await act(async () => {
      resolveCardRead(cardRefreshed);
    });
    const movedCard = await screen.findByRole('listitem', {
      name: 'Draft trail map sheet with rivers',
    });
    // Verify c_map moved into the Editing line group, close/reopen Details, and keep both versions.
    expect(
      within(movedCard.closest('div')!).getByRole('heading', { name: 'Editing' })
    ).toBeVisible();
    await user.click(within(movedCard).getByRole('button', { name: 'Hide details' }));
    await user.click(within(movedCard).getByRole('button', { name: 'Details' }));

    const cardConflict = await within(movedCard).findByRole('region', {
      name: 'Card edit conflict',
    });
    expect(within(cardConflict).getByText('Draft trail map sheet with rivers')).toBeVisible();
    expect(within(cardConflict).getByText('Draft trail map sheet with contours')).toBeVisible();
    expect(within(movedCard).getByRole('textbox', { name: 'Card description' })).toHaveValue(
      'Draft trail map sheet with contours'
    );

    await user.click(
      within(cardConflict).getByRole('button', { name: 'Keep my draft on newer version' })
    );
    operations['goal.card.edit'].mockResolvedValueOnce(cardRefreshed);
    await user.click(within(movedCard).getByRole('button', { name: 'Save card' }));
    await waitFor(() =>
      expect(operations['goal.card.edit']).toHaveBeenLastCalledWith(
        expect.objectContaining({
          cardId: 'c_map',
          expectedRevision: 2,
          description: 'Draft trail map sheet with contours',
        })
      )
    );

    // 2. Goal settings reject-first with delayed refresh (changeRevision 2 -> 3).
    await user.click(screen.getByRole('button', { name: 'Goal settings' }));
    const maxTasksInput = screen.getByRole('textbox', {
      name: 'Max concurrent Tasks (blank for unlimited)',
    });
    await user.type(maxTasksInput, '4');

    const settingsRefreshed: GoalView = {
      ...cardRefreshed,
      goal: {
        ...cardRefreshed.goal!,
        changeRevision: 3,
        settings: {
          ...cardRefreshed.goal!.settings,
          maxConcurrentTasks: 2,
        },
      },
    };
    let resolveSettingsRead!: (value: GoalView) => void;
    operations['goal.read'].mockImplementationOnce(
      () =>
        new Promise<GoalView>((resolve) => {
          resolveSettingsRead = resolve;
        })
    );
    operations['goal.settings.update'].mockRejectedValueOnce(
      await coreFailure(409, 'revision_conflict', 'Revision conflict')
    );
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() =>
      expect(operations['goal.settings.update']).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedRevision: 2,
          settings: expect.objectContaining({ maxConcurrentTasks: 4 }),
        })
      )
    );
    const loadingSettingsConflict = await screen.findByRole('region', {
      name: 'Goal settings conflict',
    });
    expect(
      within(loadingSettingsConflict).queryByRole('button', { name: 'Use newer version' })
    ).toBeNull();

    setServerView(settingsRefreshed);
    await act(async () => {
      resolveSettingsRead(settingsRefreshed);
    });
    const settingsConflict = await screen.findByRole('region', {
      name: 'Goal settings conflict',
    });
    expect(await within(settingsConflict).findByText(/Max concurrent Tasks: 2/)).toBeVisible();
    expect(within(settingsConflict).getByText(/Max concurrent Tasks: 4/)).toBeVisible();
    expect(maxTasksInput).toHaveValue('4');

    await user.click(
      within(settingsConflict).getByRole('button', {
        name: 'Keep my draft on newer version',
      })
    );
    operations['goal.settings.update'].mockResolvedValueOnce(settingsRefreshed);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() =>
      expect(operations['goal.settings.update']).toHaveBeenLastCalledWith(
        expect.objectContaining({
          expectedRevision: 3,
          settings: expect.objectContaining({ maxConcurrentTasks: 4 }),
        })
      )
    );
  });

  it('binds Goal edit drafts to the active Goal thread so navigating A -> B cannot send A drafts to B', async () => {
    const user = userEvent.setup();
    const THREAD_B = 'th_00000000-0000-70a0-9cde-4561f64881c7';
    const goalA = baseView();
    const goalB = baseView({
      goal: {
        ...goalA.goal!,
        goalId: 'g2',
        threadId: THREAD_B,
        intent: 'Publish the winter catalog',
        intentRevision: 0,
        changeRevision: 1,
        settings: { ...goalA.goal!.settings, maxConcurrentTasks: 2 },
      },
      cards: [
        cardFixture('c_map', 'Design winter catalog cover', {
          goalId: 'g2',
          revision: 1,
          line: 'Maps',
        }),
      ],
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const intentRevise = vi.fn(async () => goalB);
    const settingsUpdate = vi.fn(async () => goalB);
    const client = {
      operations: {
        'goal.read': vi.fn(async (payload?: { threadId?: string }) =>
          payload?.threadId === THREAD_B ? goalB : goalA
        ),
        'goal.intent.revise': intentRevise,
        'goal.settings.update': settingsUpdate,
        'goal.card.edit': vi.fn(async () => goalB),
        'workspace.resources': vi.fn(async () => ({ agents: WORKSPACE_AGENTS })),
        'caller.read': vi.fn(async () => ({
          userId: OWNER,
          credential: { kind: 'local' as const, scope: null },
        })),
        'credential.list': vi.fn(async () => ({ canManageServerCredentials: true, tokens: [] })),
        'thread.items': vi.fn(async () => ({ items: [], nextCursor: null })),
        'thread.timeline': vi.fn(async (payload?: { threadId?: string }) =>
          ThreadTimelineResponseSchema.parse({
            workspaceId: WS,
            threadId: payload?.threadId ?? GOAL_THREAD,
            view: 'runs',
            runs: [],
            items: [],
            beforeCursor: null,
            afterCursor: null,
            itemWindow: null,
            anchor: null,
            catchUpAnchor: null,
            digest: { lines: [], coverage: 'complete' },
            restrictedReferences: false,
          })
        ),
        'thread.dashboard': vi.fn(async (payload?: { threadId?: string }) => ({
          turns: [],
          pendingRequests: [],
          artifacts: [],
          taskInputs: [],
          participants: [],
          thread: {
            id: payload?.threadId ?? GOAL_THREAD,
            owner: { kind: 'workspace', workspaceId: WS },
            name:
              payload?.threadId === THREAD_B
                ? 'Publish the winter catalog'
                : 'Publish the field guide',
            preview: '',
            status: 'active',
            visibility: 'workspace',
            entryPath: 'conversation',
            createdAt: AT,
            updatedAt: AT,
          },
          viewerUserId: OWNER,
          workStatus: null,
          composer: { disabled: true, defaultAgentId: null },
          itemLog: { href: '/' },
        })),
        'attention.list': vi.fn(async () => ({ items: [] })),
        'thread.read-state': vi.fn(async () => ({
          scope: 'window',
          readItemIds: [],
          unreadItemIds: [],
        })),
      },
    } as unknown as CoreClient;

    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <MemoryRouter initialEntries={[`/w/${WS}/t/${GOAL_THREAD}`]}>
            <Routes>
              <Route
                path="/w/:workspaceId/t/:threadId"
                element={<GoalRouteNavWrapper targetPath={`/w/${WS}/t/${THREAD_B}`} />}
              />
            </Routes>
          </MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );

    // Draft intent, settings, and card edits on Goal A (intentRevision 0, changeRevision 1).
    const intentA = await screen.findByRole('textbox', { name: 'Revised intent' });
    await user.type(intentA, 'Goal A unsaved intent');
    await user.click(screen.getByRole('button', { name: 'Goal settings' }));
    const maxTasksA = screen.getByRole('textbox', {
      name: 'Max concurrent Tasks (blank for unlimited)',
    });
    await user.type(maxTasksA, '9');
    const cardA = screen.getByRole('listitem', { name: 'Draft trail map sheet' });
    await user.click(within(cardA).getByRole('button', { name: 'Details' }));
    await user.type(within(cardA).getByRole('textbox', { name: 'Card description' }), ' (Goal A)');

    // Navigate directly to Goal B (same responsible user and equal revisions, constant key="goal").
    await user.click(screen.getByRole('button', { name: 'Go to Goal B' }));
    expect(
      await screen.findByRole('heading', { name: 'Publish the winter catalog' })
    ).toBeVisible();

    expect(screen.getByRole('textbox', { name: 'Revised intent' })).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Save intent' })).toBeDisabled();
    expect(
      screen.queryByRole('textbox', { name: 'Max concurrent Tasks (blank for unlimited)' })
    ).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Goal settings' }));
    expect(
      screen.getByRole('textbox', { name: 'Max concurrent Tasks (blank for unlimited)' })
    ).toHaveValue('2');
    const cardB = screen.getByRole('listitem', { name: 'Design winter catalog cover' });
    await user.click(within(cardB).getByRole('button', { name: 'Details' }));
    expect(within(cardB).getByRole('textbox', { name: 'Card description' })).toHaveValue(
      'Design winter catalog cover'
    );
    expect(intentRevise).not.toHaveBeenCalled();
    expect(settingsUpdate).not.toHaveBeenCalled();
  });

  it('shows failed-after-cancel attribution, Worker count, admin Cleanup link, and drops Cleanup once confirmed stopped', async () => {
    const failedHeldView = baseView({
      goal: {
        ...baseView().goal!,
        disposition: {
          kind: 'failed',
          reason: 'Budget frozen',
          actorId: OTHER_MEMBER,
          at: AT,
        },
      },
      cleanupSummary: {
        unconfirmedWorkerCount: 1,
        requestedEnd: 'cancelled',
        requestedByActorId: OTHER_MEMBER,
        requestedAt: AT,
        cleanupStillHeld: true,
      },
    });

    // Administrator sees who cancelled (display name, never raw user ID), when, Worker count, and Cleanup link.
    const adminMount = mountGoal(failedHeldView, {
      callerUserId: OWNER,
      callerKind: 'session',
      canManageServerCredentials: true,
      participants: [{ kind: 'user', id: OTHER_MEMBER, displayName: 'Ada Lovelace' }],
    });
    const adminStatus = await screen.findByRole('status', {
      name: 'Goal ended with unconfirmed Worker stop',
    });
    await waitFor(() => {
      expect(adminStatus).toHaveTextContent(/Cancelled by Ada Lovelace on /);
      expect(
        within(adminStatus).getByRole('link', { name: 'Cleanup in Server operations' })
      ).toHaveAttribute('href', '/settings/server-operations');
    });
    expect(adminStatus).toHaveTextContent(
      '1 Worker could not be confirmed as stopped before this Goal ended.'
    );
    expect(adminStatus.textContent).not.toContain(OTHER_MEMBER);
    expect(adminStatus.textContent).not.toMatch(/hsbx_|host_|part_|vol_/);
    cleanup();
    adminMount.queryClient.clear();

    // Non-administrator sees who cancelled ("you" for self), Worker count, and admin guidance without Cleanup link.
    const memberMount = mountGoal(failedHeldView, {
      callerUserId: OTHER_MEMBER,
      callerKind: 'session',
      canManageServerCredentials: false,
    });
    const memberStatus = await screen.findByRole('status', {
      name: 'Goal ended with unconfirmed Worker stop',
    });
    await waitFor(() => {
      expect(memberStatus).toHaveTextContent(/Cancelled by you on /);
    });
    expect(memberStatus).toHaveTextContent('Ask a deployment administrator to check Cleanup.');
    expect(
      within(memberStatus).queryByRole('link', { name: 'Cleanup in Server operations' })
    ).toBeNull();
    cleanup();
    memberMount.queryClient.clear();

    // Condition 8: once late Host proof confirms stopping, Goal stays Ended with attribution and no Cleanup link or direction.
    const clearedView = baseView({
      goal: failedHeldView.goal,
      cleanupSummary: {
        unconfirmedWorkerCount: 1,
        requestedEnd: 'cancelled',
        requestedByActorId: OTHER_MEMBER,
        requestedAt: AT,
        cleanupStillHeld: false,
      },
    });
    mountGoal(clearedView, {
      callerUserId: OWNER,
      callerKind: 'session',
      canManageServerCredentials: true,
      participants: [{ kind: 'user', id: OTHER_MEMBER, displayName: 'Ada Lovelace' }],
    });
    const clearedStatus = await screen.findByRole('status', {
      name: 'Goal ended with unconfirmed Worker stop',
    });
    await waitFor(() => {
      expect(clearedStatus).toHaveTextContent(/Cancelled by Ada Lovelace on /);
    });
    expect(clearedStatus).toHaveTextContent(
      '1 Worker could not be confirmed as stopped when this Goal ended. Stopping has since been confirmed.'
    );
    expect(
      within(clearedStatus).queryByRole('link', { name: 'Cleanup in Server operations' })
    ).toBeNull();
    expect(clearedStatus.textContent).not.toMatch(/Cleanup/);
  });

  it('keeps the Goal readable when one card has work_state_unknown, disables actions that depend on it, and leaves unaffected sibling cards actionable', async () => {
    const user = userEvent.setup();
    const view = baseView({
      board: {
        cardStates: {
          c_map: {
            status: 'blocked',
            blockedReasons: ['work_state_unknown'],
            returnCount: 0,
            upstreamChanged: false,
          },
          c_index: {
            status: 'ready',
            blockedReasons: [],
            returnCount: 0,
            upstreamChanged: false,
          },
        },
        issues: [],
      },
      requests: [
        {
          requestId: 'req_00000000-0000-7000-8000-000000000701',
          turnId: TURN_1,
          operation: 'goal.completion.accept',
          state: 'pending',
          claim: 'unclaimed',
          resolution: null,
          reason: null,
          disposition: null,
          decidingActorId: null,
          exactIntent: {
            goalId: 'g1',
            candidate: {
              summary: 'Ready to accept',
              acceptedDeliveries: [],
              unresolvedWork: [],
            },
          },
        },
      ],
    });
    mountGoal(view);

    const affectedCard = await screen.findByRole('listitem', { name: 'Draft trail map sheet' });
    expect(affectedCard).toHaveTextContent('Blocked: State of the work not known');
    await user.click(within(affectedCard).getByRole('button', { name: 'Details' }));
    expect(within(affectedCard).getByRole('button', { name: 'Archive card' })).toBeDisabled();

    // Unaffected sibling card stays actionable (one faulty record must not close the whole board).
    const healthyCard = screen.getByRole('listitem', { name: 'Proofread the index' });
    await user.click(within(healthyCard).getByRole('button', { name: 'Details' }));
    expect(within(healthyCard).getByRole('button', { name: 'Archive card' })).toBeEnabled();

    // Whole-Goal completion acceptance depends on work state and stays disabled, while Decline remains available.
    expect(screen.getByRole('button', { name: 'Accept completion' })).toBeDisabled();
    expect(
      screen.getByText('Completion cannot be accepted while the state of linked work is not known.')
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Decline' })).toBeEnabled();

    // Accepted ('done') card with work_state_unknown keeps its done status while disabling both
    // direct Archive card and approval of a proposed card.archive board change.
    cleanup();
    const doneUnknownView = baseView({
      board: {
        cardStates: {
          c_map: {
            status: 'done',
            blockedReasons: ['work_state_unknown'],
            returnCount: 0,
            upstreamChanged: false,
          },
          c_index: {
            status: 'done',
            blockedReasons: [],
            returnCount: 0,
            upstreamChanged: false,
          },
        },
        issues: [],
      },
      requests: [
        {
          requestId: 'req_00000000-0000-7000-8000-000000000702',
          turnId: TURN_1,
          operation: 'goal.change.propose',
          state: 'pending',
          claim: 'unclaimed',
          resolution: null,
          reason: null,
          disposition: null,
          decidingActorId: null,
          exactIntent: {
            goalId: 'g1',
            summary: 'Archive accepted card with unknown work state',
            operations: [
              {
                op: 'card.archive',
                cardId: 'c_map',
                expectedRevision: 1,
                reason: 'Proposed archive',
              },
            ],
            affectedCardRevisions: [{ cardId: 'c_map', revision: 1 }],
          },
        },
      ],
    });
    mountGoal(doneUnknownView);
    const doneUnknownCard = await screen.findByRole('listitem', { name: 'Draft trail map sheet' });
    expect(doneUnknownCard).toHaveTextContent('Blocked: State of the work not known');
    await user.click(within(doneUnknownCard).getByRole('button', { name: 'Details' }));
    expect(within(doneUnknownCard).getByRole('button', { name: 'Archive card' })).toBeDisabled();
    const doneHealthyCard = screen.getByRole('listitem', { name: 'Proofread the index' });
    await user.click(within(doneHealthyCard).getByRole('button', { name: 'Details' }));
    expect(within(doneHealthyCard).getByRole('button', { name: 'Archive card' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(
      screen.getByText(
        'This board change cannot be approved while the state of linked work is not known.'
      )
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeEnabled();
  });

  it('conveys unknown and refreshes without writing on a lost reply or 5xx while preserving request identity, and keeps definitive refusal for confirmed 4xx', async () => {
    const user = userEvent.setup();
    const { operations } = mountGoal(baseView());

    // 1. Lost reply (network failure): outcome is unknown; Refresh to check reads goal.read
    //    without sending a second write, and a later explicit submit reuses the same requestId.
    operations['goal.conversation.link'].mockRejectedValueOnce(new Error('Network error'));
    await user.click(await screen.findByRole('button', { name: 'Start conversation' }));
    const lostAlert = await screen.findByRole('alert');
    expect(
      within(lostAlert).getByText(
        'Could not confirm whether this change was saved. Refresh to check the current Goal state before trying again.'
      )
    ).toBeVisible();
    expect(lostAlert.textContent).not.toMatch(/not saved|Network error/i);
    expect(within(lostAlert).queryByRole('button', { name: 'Try again' })).toBeNull();
    const readsBeforeLostRefresh = operations['goal.read'].mock.calls.length;
    await user.click(within(lostAlert).getByRole('button', { name: 'Refresh to check' }));
    await waitFor(() => {
      expect(operations['goal.read'].mock.calls.length).toBeGreaterThan(readsBeforeLostRefresh);
    });
    expect(operations['goal.conversation.link']).toHaveBeenCalledTimes(1);

    // 2. 5xx server error on explicit repeat: preserves the exact same requestId, stays unknown,
    //    hides raw codes, and refreshes without writing.
    operations['goal.conversation.link'].mockRejectedValueOnce(
      new ApiCallError(500, 'Server error', { code: 'internal_error' })
    );
    await user.click(screen.getByRole('button', { name: 'Start conversation' }));
    await waitFor(() => {
      expect(operations['goal.conversation.link']).toHaveBeenCalledTimes(2);
    });
    const callRequestId = (index: number) =>
      (
        (
          operations['goal.conversation.link'].mock.calls[index] as readonly unknown[] | undefined
        )?.[0] as { readonly requestId?: string } | undefined
      )?.requestId;
    const firstRequestId = callRequestId(0);
    const secondRequestId = callRequestId(1);
    expect(firstRequestId).toBeTruthy();
    expect(secondRequestId).toBe(firstRequestId);
    const serverErrAlert = await screen.findByRole('alert');
    expect(
      within(serverErrAlert).getByText(
        'Could not confirm whether this change was saved. Refresh to check the current Goal state before trying again.'
      )
    ).toBeVisible();
    expect(serverErrAlert.textContent).not.toMatch(/not saved|internal_error|Server error/i);
    expect(within(serverErrAlert).queryByRole('button', { name: 'Try again' })).toBeNull();
    const readsBefore5xxRefresh = operations['goal.read'].mock.calls.length;
    await user.click(within(serverErrAlert).getByRole('button', { name: 'Refresh to check' }));
    await waitFor(() => {
      expect(operations['goal.read'].mock.calls.length).toBeGreaterThan(readsBefore5xxRefresh);
    });
    expect(operations['goal.conversation.link']).toHaveBeenCalledTimes(2);

    // 3. Confirmed 4xx refusal control: definitively states the change was not saved (without raw
    //    codes) and offers Try again while open, preserving the exact same requestId on retry.
    operations['goal.conversation.link'].mockRejectedValueOnce(
      await coreFailure(409, 'goal_task_not_allowed', 'Task not allowed')
    );
    await user.click(screen.getByRole('button', { name: 'Start conversation' }));
    const refusedAlert = await screen.findByRole('alert');
    expect(
      within(refusedAlert).getByText(
        'The change was not saved. This card is not ready for that change right now.'
      )
    ).toBeVisible();
    expect(refusedAlert.textContent).not.toMatch(/goal_task_not_allowed/);
    expect(within(refusedAlert).queryByRole('button', { name: 'Refresh to check' })).toBeNull();
    operations['goal.conversation.link'].mockResolvedValueOnce(baseView());
    await user.click(within(refusedAlert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(operations['goal.conversation.link']).toHaveBeenCalledTimes(4);
    });
    const fourthRequestId = callRequestId(3);
    expect(fourthRequestId).toBe(firstRequestId);
  });
});

it('explains the dependency, local start and return limit without exposing board identifiers', async () => {
  const data = baseView();
  data.cards[0]!.dependsOn = ['c_index'];
  const startAt = '2099-11-19T18:30:00.000Z';
  data.cards[0]!.startAt = startAt;
  data.board!.cardStates.c_map = {
    status: 'blocked',
    blockedReasons: [
      'waiting_dependency:c_index',
      `scheduled_start:${startAt}`,
      'stagnation_limit:3/3',
    ],
    returnCount: 3,
    upstreamChanged: false,
  };
  mountGoal(data);
  const card = await screen.findByRole('listitem', { name: 'Draft trail map sheet' });
  expect(card).toHaveTextContent('Proofread the index');
  expect(card).toHaveTextContent(
    new Date(startAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  );
  expect(card).toHaveTextContent(/returned 3 times/i);
  expect(card).not.toHaveTextContent(/c_index|waiting_dependency|scheduled_start|stagnation_limit/);
  expect(await within(card).findByRole('button', { name: 'Continue this card' })).toBeEnabled();
});

it('shows only the pending question on the linked Task and explains unavailable references', async () => {
  const threadId = 'th_00000000-0000-7c8c-8c46-80c1c4a0361b';
  const data = baseView({
    tasks: [
      {
        goalId: 'g1',
        cardId: 'c_map',
        threadId,
        ...firstAssignment,
        cardRevision: 1,
        intentRevision: 0,
        admittedAt: AT,
        missing: false,
        turns: [{ turnId: TURN_1, status: 'running', completedAt: null }],
      },
    ],
  });
  data.board!.cardStates.c_map = {
    status: 'blocked',
    blockedReasons: ['pending_question:map-format'],
    returnCount: 0,
    upstreamChanged: false,
  };
  data.board!.cardStates.c_index = {
    status: 'blocked',
    blockedReasons: ['pending_question:unavailable', 'waiting_dependency:hidden-card'],
    returnCount: 0,
    upstreamChanged: false,
  };
  mountGoal(data, {
    attention: [
      {
        id: 'question:map-format',
        kind: 'question',
        workspaceId: WS,
        threadId,
        severity: 'needs_input',
        summary: 'Answer the question on its pending request.',
        title: 'Answer required',
        questionSummary: { text: 'Which map format?', truncated: false },
        source: {
          type: 'protocol_item',
          itemType: 'user-input-request',
          threadId,
          workspaceId: WS,
          turnId: TURN_1,
          itemId: DELIVERY_1,
        },
        actions: [],
      },
    ],
  });
  const map = await screen.findByRole('listitem', { name: 'Draft trail map sheet' });
  await waitFor(() => expect(map).toHaveTextContent('Which map format?'));
  expect(map).not.toHaveTextContent(/pending_question|map-format/);
  const index = screen.getByRole('listitem', { name: 'Proofread the index' });
  expect(index).toHaveTextContent(/question.*unavailable/i);
  expect(index).toHaveTextContent(/card.*unavailable/i);
  expect(index).not.toHaveTextContent(/Which map format|hidden-card|pending_question/);
});

it('keeps a lost result after a successful read and checks the same request on retry', async () => {
  const user = userEvent.setup();
  const { operations } = mountGoal(baseView());
  const description = await screen.findByLabelText('New card description');
  await user.type(description, 'Review map scale');
  const create = operations['goal.card.create'];
  create.mockRejectedValueOnce(new Error('Lost reply'));
  await user.click(await screen.findByRole('button', { name: 'Add card' }));
  await user.click(await screen.findByRole('button', { name: 'Refresh to check' }));
  const notice = await screen.findByText(/shows the latest Goal state/i);
  expect(notice).toHaveTextContent(/could not confirm/i);
  expect(screen.queryByRole('button', { name: 'Refresh to check' })).toBeNull();
  expect(create).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: 'Start conversation' })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(description).toHaveValue('');
});

it('keeps refresh guidance when reading fails and lets the person leave an uncertain change', async () => {
  const user = userEvent.setup();
  const { operations } = mountGoal(baseView());
  const start = await screen.findByRole('button', { name: 'Start conversation' });
  const link = operations['goal.conversation.link'];
  link.mockRejectedValueOnce(new Error('Lost reply'));
  await user.click(start);
  operations['goal.read'].mockRejectedValueOnce(new Error('Offline'));
  await user.click(await screen.findByRole('button', { name: 'Refresh to check' }));
  await screen.findByText(/Couldn't refresh this Goal/);
  expect(screen.getByRole('button', { name: 'Refresh to check' })).toBeEnabled();
  await user.click(screen.getByRole('button', { name: 'Leave unconfirmed' }));
  expect(screen.queryByText(/could not confirm/i)).toBeNull();
  await user.click(start);
  await waitFor(() => expect(link).toHaveBeenCalledTimes(2));
  expect(link.mock.calls[1]).not.toEqual(link.mock.calls[0]);
});
