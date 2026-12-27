import { ApiCallError, type CoreClient } from '@openkit/core-client';
import type { GoalCard, GoalView } from '@openkit/protocol/retained';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';
import { CoreClientProvider } from '../../app/core-client';
import { NewGoalDialog } from '../../app/StartWorkDialogs';
import { boardDefaults, selectedCard } from '../../test/goal-fixtures';
import { GoalScreen } from './GoalScreen';

vi.mock('../../app/core-client', async (original) => ({
  ...(await original<typeof import('../../app/core-client')>()),
  useConnection: () => ({ checking: false, failed: false, connected: true }),
}));
vi.mock('../chat/data', async (original) => ({
  ...(await original<typeof import('../chat/data')>()),
  useCurrentWorkspaceId: (id: string) => id,
}));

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
    readonly callerUserId?: string | null;
    readonly callerError?: boolean;
    readonly feedItems?: readonly Record<string, unknown>[];
  } = {}
) {
  let currentView = initialView;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const operations = {
    'goal.read': vi.fn(async () => currentView),
    'goal.intent.revise': vi.fn(async () => currentView),
    'goal.create': vi.fn(async () => currentView),
    'goal.card.create': vi.fn(async () => currentView),
    'goal.card.edit': vi.fn(async () => currentView),
    'approval.respond': vi.fn(async () => ({})),
    'goal.completion.accept': vi.fn(async () => currentView),
    'workspace.resources': vi.fn(async () => ({ agents: WORKSPACE_AGENTS })),
    'caller.read': options.callerError
      ? vi.fn(async () => {
          throw new ApiCallError(503, 'Unavailable');
        })
      : vi.fn(async () => ({
          userId: options.callerUserId ?? OWNER,
          credential: { kind: 'local' as const, scope: null },
        })),
    'thread.items': vi.fn(async () => ({ items: options.feedItems ?? [], nextCursor: null })),
    'thread.timeline': vi.fn(async () => ({
      runs: [],
      narrative: options.feedItems ?? [],
      steps: [],
      itemWindow: null,
      beforeCursor: null,
      afterCursor: null,
      digest: null,
      earlierUnread: null,
      anchor: null,
    })),
    'thread.dashboard': vi.fn(async () => ({
      turns: [],
      pendingRequests: [],
      artifacts: [],
      taskInputs: [],
      participants: [],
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
    'attention.list': vi.fn(async () => ({ items: [] })),
  };
  if (options.feedItems && options.feedItems.length > 0) {
    queryClient.setQueryData(['thread-items', WS, GOAL_THREAD], {
      items: options.feedItems,
      nextCursor: null,
    });
  }
  const client = { operations } as unknown as CoreClient;
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[`/w/${WS}/t/${GOAL_THREAD}`]}>
          <Routes>
            <Route path="/w/:workspaceId/t/:threadId" element={<GoalScreen />} />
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
  it('creates a Goal in NewGoalDialog with nothing preselected, warns no work starts without permission, and allows explicit permission opt-in', async () => {
    const user = userEvent.setup();
    const goalCreate = vi.fn(async () => ({ goal: { threadId: GOAL_THREAD } }));
    const client = {
      operations: {
        'goal.create': goalCreate,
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
    await waitFor(() => expect(goalCreate).toHaveBeenCalledOnce());
    expect(goalCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WS,
        intent: 'Build field guide',
        delegation: {
          rootCardId: null,
          scope: {
            subjects: [{ kind: 'agent', id: 'agent_pi' }],
            resources: [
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
      new ApiCallError(409, 'Revision conflict', { code: 'revision_conflict' })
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

describe('Goal Web — Full approval disclosure (#7) and detailsWithheld (#2)', () => {
  it('distinguishes splits by exact replacementCardIds, group (wave), and changed inputs, and disables Approve when details are incomplete', async () => {
    const view = baseView({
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
          requestId: 'req_withheld',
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
      ],
    });
    (view as GoalView & { detailsWithheld?: boolean }).detailsWithheld = true;

    const { container } = mountGoal(view);
    expect(await screen.findByText('Some details are not shown.')).toBeVisible();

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

    const withheldCard = articles[1]!;
    expect(
      within(withheldCard).getByText('Full details of this change are not available to review.')
    ).toBeVisible();
    expect(within(withheldCard).getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(within(withheldCard).getByRole('button', { name: 'Reject' })).toBeEnabled();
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
  it('filters by title, label, summary, and decision across lines, keeps archived opt-in, and excludes proposed cards from progress with no extra server call', async () => {
    const user = userEvent.setup();
    const view = baseView({
      cards: [
        cardFixture('c_parent', 'Trail map package', {
          line: 'Maps',
          labels: ['milestone'],
          wave: 'Batch 1',
        }),
        cardFixture('c_child_done', 'Draw contour lines', {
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
        {
          id: 'it_sum_1',
          goalEntry: {
            kind: 'summary',
            cardId: 'c_child_open',
            body: 'Elevation markers checked along ridge.',
          },
        },
        {
          id: 'it_dec_1',
          goalEntry: {
            kind: 'decision',
            cardId: 'c_other_line',
            scope: 'card',
            body: 'Use metric units throughout glossary.',
            rationale: 'Matches topographic map scale.',
          },
        },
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

    // 1. Filter by label across lines -> matches c_child_done (Maps) and c_other_line (Editing).
    await user.type(filterBox, 'terrain');
    expect(
      within(linesRegion).getByRole('heading', { level: 3, name: 'Draw contour lines' })
    ).toBeVisible();
    expect(
      within(linesRegion).getByRole('heading', { level: 3, name: 'Proofread glossary' })
    ).toBeVisible();
    expect(
      within(linesRegion).queryByRole('heading', { level: 3, name: 'Verify trail markers' })
    ).toBeNull();

    // 2. Filter by summary text -> matches c_child_open.
    await user.clear(filterBox);
    await user.type(filterBox, 'ridge');
    expect(
      within(linesRegion).getByRole('heading', { level: 3, name: 'Verify trail markers' })
    ).toBeVisible();
    expect(
      within(linesRegion).queryByRole('heading', { level: 3, name: 'Draw contour lines' })
    ).toBeNull();

    // 3. Filter by decision text -> matches c_other_line.
    await user.clear(filterBox);
    await user.type(filterBox, 'metric units');
    expect(
      within(linesRegion).getByRole('heading', { level: 3, name: 'Proofread glossary' })
    ).toBeVisible();
    expect(
      within(linesRegion).queryByRole('heading', { level: 3, name: 'Verify trail markers' })
    ).toBeNull();

    // 4. Archived card stays excluded while searching until explicitly opted in.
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
