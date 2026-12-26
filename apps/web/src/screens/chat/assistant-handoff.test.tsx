import type { CoreClient } from '@openkit/core-client';
import { ApiCallError } from '@openkit/core-client';
import { assistantHandoffTaskThreadId, ItemSchema } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitForElementToBeRemoved } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { chatKeys } from './data';
import { ItemView } from './ItemView';
import { DecisionSheet } from './timeline/decision-sheet';

const ORIGIN_WORKSPACE = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
const TARGET_WORKSPACE = 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6';
const ORIGIN_THREAD = 'th_00000000-0000-70a0-9cde-4561f64881c6';
const REQUEST_TURN = 'tu_00000000-0000-7da3-a7fc-80982f9b215e';
const OUTCOME_TURN = 'tu_00000000-0000-7c3d-9396-86f77325ff24';
const WORKER_TURN = 'tu_00000000-0000-7968-a053-ad9e71464afe';
const REQUEST_ITEM = 'it_00000000-0000-722b-8b9c-ef21b6ead700';
const RESPONSE_ITEM = 'it_00000000-0000-7618-b870-ed916b3802da';
const STATUS_ITEM = 'it_00000000-0000-7570-9913-dd37f2bda2fe';
const WRONG_THREAD = 'th_00000000-0000-75c2-bada-0a01c17d153e';
const RECEIVING_THREAD = 'th_00000000-0000-7a2a-8d80-ada19c95b5ee';
const USER = 'usr_00000000-0000-7609-aed5-db4b5c95e76c';

const handoff = {
  kind: 'task' as const,
  targetWorkspaceId: TARGET_WORKSPACE,
  input: 'Compare notebook prices and report the best option',
};

const selectedHandoff = {
  ...handoff,
  agentId: 'agent_scout',
  modelId: 'model_reasoning',
};

const RESEARCH_ADMISSION = {
  membershipStatus: 'active',
  accessCause: 'membership',
  isOwner: true,
  membershipRevision: 1,
  ownerUserId: USER,
  registryRevision: 1,
  workspace: {
    id: TARGET_WORKSPACE,
    name: 'Research workspace',
    kind: 'research',
    status: 'active',
    counts: { threadCount: 2, artifactCount: 0, knowledgeEntryCount: 0 },
    createdAt: '2026-07-21T00:00:00.000Z',
    updatedAt: '2026-07-21T00:00:00.000Z',
  },
};

const SELECTION_SENTENCE =
  'Confirm this task for Research workspace using the Scout Agent and the Reasoning model.';

const requestItem = ItemSchema.parse({
  id: REQUEST_ITEM,
  owner: { kind: 'workspace', workspaceId: ORIGIN_WORKSPACE },
  threadId: ORIGIN_THREAD,
  turnId: REQUEST_TURN,
  type: 'user-input-request',
  status: 'completed',
  responsibleUserId: USER,
  userInputRequestId: 'uir_handoff',
  prompt: 'Confirm the exact work before it becomes shared execution.',
  questions: [
    {
      id: 'handoff',
      header: 'Confirm work',
      question: `Confirm this exact shared work and receiving Workspace: ${JSON.stringify(handoff)}`,
      options: [
        {
          label: 'Confirm exact handoff',
          description: 'Start only the work shown above under current authority.',
        },
        { label: 'Do not start', description: 'Keep this proposal without execution.' },
      ],
      isOther: false,
      isSecret: false,
    },
  ],
  assistantHandoff: handoff,
  createdAt: '2026-07-21T00:00:02.000Z',
  completedAt: '2026-07-21T00:00:02.000Z',
});

const formatItem = ItemSchema.parse({
  id: 'it_00000000-0000-722b-8b9c-ef21b6ead701',
  owner: { kind: 'workspace', workspaceId: ORIGIN_WORKSPACE },
  threadId: ORIGIN_THREAD,
  turnId: REQUEST_TURN,
  type: 'user-input-request',
  status: 'completed',
  responsibleUserId: USER,
  userInputRequestId: 'uir_format',
  prompt: 'Choose how the answer should be written.',
  questions: [
    {
      id: 'format',
      header: 'Format',
      question: 'Which format should the answer use?',
      options: [{ label: 'Text', description: 'Plain text.' }],
      isOther: false,
      isSecret: false,
    },
  ],
  createdAt: '2026-07-21T00:00:05.000Z',
  completedAt: '2026-07-21T00:00:05.000Z',
});

const responseItem = ItemSchema.parse({
  id: RESPONSE_ITEM,
  owner: { kind: 'workspace', workspaceId: ORIGIN_WORKSPACE },
  threadId: ORIGIN_THREAD,
  turnId: OUTCOME_TURN,
  type: 'user-input-response',
  status: 'completed',
  actor: { kind: 'user', id: USER },
  causationId: REQUEST_ITEM,
  userInputRequestId: 'uir_handoff',
  answers: { handoff: ['Confirm exact handoff'] },
  answeredAt: '2026-07-21T00:00:03.000Z',
  createdAt: '2026-07-21T00:00:03.000Z',
  completedAt: '2026-07-21T00:00:03.000Z',
});

const statusItem = ItemSchema.parse({
  id: STATUS_ITEM,
  owner: { kind: 'workspace', workspaceId: ORIGIN_WORKSPACE },
  threadId: ORIGIN_THREAD,
  turnId: OUTCOME_TURN,
  type: 'status',
  status: 'completed',
  level: 'info',
  title: 'Task Mode handoff',
  summary: null,
  causationId: WORKER_TURN,
  createdAt: '2026-07-21T00:00:04.000Z',
  completedAt: '2026-07-21T00:00:04.000Z',
});

function queryClientWithWorkspaces(seedWorkspace = true) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (seedWorkspace) queryClient.setQueryData(chatKeys.workspaceSummaries, [RESEARCH_ADMISSION]);
  return queryClient;
}

function handoffClient(operations?: object): CoreClient {
  return {
    operations: {
      'workspace.list': vi.fn(async () => ({ items: [RESEARCH_ADMISSION] })),
      'workspace.resources': vi.fn(async () => ({ agents: [] })),
      'conversation.targets': vi.fn(async () => ({
        workspaceId: TARGET_WORKSPACE,
        threadId: null,
        targets: [],
        defaultTargetRef: 'new-task-worker',
      })),
      ...operations,
    },
  } as unknown as CoreClient;
}

function renderWithQuery(
  node: React.ReactNode,
  options?: { seedWorkspace?: boolean; operations?: object }
) {
  return render(
    <QueryClientProvider client={queryClientWithWorkspaces(options?.seedWorkspace !== false)}>
      <CoreClientProvider client={handoffClient(options?.operations)}>{node}</CoreClientProvider>
    </QueryClientProvider>
  );
}

function requestWithHandoff(next: typeof handoff | typeof selectedHandoff) {
  if (requestItem.type !== 'user-input-request') throw new Error('request fixture');
  return ItemSchema.parse({
    ...requestItem,
    questions: requestItem.questions.map((question) => ({
      ...question,
      question: `Confirm this exact shared work and receiving Workspace: ${JSON.stringify(next)}`,
    })),
    assistantHandoff: next,
  });
}

describe('Assistant handoff presentation', () => {
  it('shows the structured task and receiving Workspace name instead of the raw JSON question', () => {
    if (requestItem.type !== 'user-input-request') throw new Error('request fixture');
    renderWithQuery(<ItemView item={requestItem} readOnly />);

    expect(screen.queryByText(/"kind":"task"/)).not.toBeInTheDocument();
    expect(screen.queryByText(/"targetWorkspaceId"/)).not.toBeInTheDocument();
    expect(
      screen.getByText('Compare notebook prices and report the best option')
    ).toBeInTheDocument();
    expect(screen.getByText(/Research workspace/)).toBeInTheDocument();
  });

  it('uses the same plain handoff and option controls in the phone decision sheet', async () => {
    if (requestItem.type !== 'user-input-request') throw new Error('request fixture');
    const user = userEvent.setup();
    const submit = vi.fn();
    renderWithQuery(
      <DecisionSheet
        item={requestItem}
        actor="Assistant"
        blocking={false}
        effect={null}
        more={0}
        onSubmitAnswers={submit}
        onClose={() => {}}
      />
    );

    expect(screen.queryByText(/"kind":"task"/)).not.toBeInTheDocument();
    expect(
      screen.getByText('Compare notebook prices and report the best option')
    ).toBeInTheDocument();
    expect(screen.getByText(/Research workspace/)).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Confirm exact handoff' }));
    expect(screen.getByRole('radio', { name: 'Do not start' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Submit answers' }));
    expect(submit).toHaveBeenCalledWith('uir_handoff', { handoff: ['Confirm exact handoff'] });
  });

  it('opens the named Task in place and distinguishes a completed handoff from a running Task', async () => {
    const user = userEvent.setup();
    const read = vi.fn(async () => ({
      thread: { name: 'Compare notebook prices', preview: 'Checking stock' },
      turns: [{ id: WORKER_TURN, status: 'running', agentId: 'agent_scout' }],
      participants: [{ kind: 'agent', id: 'agent_scout', displayName: 'Scout' }],
    }));
    renderWithQuery(
      <MemoryRouter>
        <ItemView item={statusItem} />
      </MemoryRouter>,
      {
        operations: {
          'thread.list': async () => ({
            items: [
              { id: RECEIVING_THREAD, parentThreadId: ORIGIN_THREAD, threadSource: 'worker' },
            ],
          }),
          'turn.read': async () => ({}),
          'thread.dashboard': read,
        },
      }
    );
    const title = await screen.findByText('Compare notebook prices · Running');
    expect(read).toHaveBeenCalledWith({
      workspaceId: ORIGIN_WORKSPACE,
      threadId: RECEIVING_THREAD,
    });
    await user.click(title);
    expect(screen.getByText('Scout · Checking stock')).toBeVisible();
    await user.click(title);
    expect(screen.getByText('Scout · Checking stock')).not.toBeVisible();
  });

  it('links the completed handoff to the exact receiving Thread proved by its first worker Turn', async () => {
    if (statusItem.type !== 'status' || responseItem.type !== 'user-input-response') {
      throw new Error('handoff fixtures');
    }
    const turnRead = vi.fn(async (input: { threadId: string; turnId: string }) => {
      if (input.threadId === RECEIVING_THREAD && input.turnId === WORKER_TURN) return {};
      throw new ApiCallError(404, 'Turn not found.');
    });
    const threadList = vi.fn(async (input: { workspaceId: string }) => ({
      items:
        input.workspaceId === TARGET_WORKSPACE
          ? [
              {
                id: WRONG_THREAD,
                parentThreadId: ORIGIN_THREAD,
                threadSource: 'worker',
                status: 'active',
              },
              {
                id: RECEIVING_THREAD,
                parentThreadId: ORIGIN_THREAD,
                threadSource: 'worker',
                status: 'active',
              },
            ]
          : [],
    }));
    const timeline = vi.fn(async (input: Record<string, unknown>) => {
      if (input.view === 'items') {
        return {
          items: [
            {
              id: responseItem.id,
              turnId: responseItem.turnId,
              type: responseItem.type,
              placement: 'narrative',
              status: responseItem.status,
              createdAt: responseItem.createdAt,
              completedAt: responseItem.completedAt,
              actor: responseItem.actor,
              detail: { kind: 'complete', value: responseItem },
              steer: null,
            },
          ],
          beforeCursor: null,
          afterCursor: null,
        };
      }
      return {
        anchor: { turnId: REQUEST_TURN, itemId: REQUEST_ITEM },
        itemWindow: { turnId: REQUEST_TURN, items: [], beforeCursor: null, afterCursor: null },
        runs: [],
      };
    });
    const client = {
      operations: {
        'thread.timeline': timeline,
        'thread.item-body': vi.fn(async () => ({
          workspaceId: ORIGIN_WORKSPACE,
          threadId: ORIGIN_THREAD,
          turnId: REQUEST_TURN,
          item: requestItem,
        })),
        'thread.list': threadList,
        'turn.read': turnRead,
      },
    } as unknown as CoreClient;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <MemoryRouter>
            <ItemView item={statusItem} />
          </MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );

    const link = await screen.findByRole('link', { name: 'Open the receiving Thread' });
    expect(link).toHaveAttribute('href', `/w/${TARGET_WORKSPACE}/t/${RECEIVING_THREAD}`);
    expect(turnRead).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: RECEIVING_THREAD, turnId: WORKER_TURN })
    );
    expect(turnRead).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: WRONG_THREAD, turnId: WORKER_TURN })
    );
  });

  /** Core as a person sees it who confirmed a Task for another Workspace. */
  function confirmedElsewhere(turnRead: (input: { threadId: string }) => Promise<object>) {
    if (statusItem.type !== 'status') throw new Error('status fixture');
    const threadList = vi.fn(async (_input: { workspaceId: string }) => ({ items: [] }));
    const operations = {
      'thread.timeline': vi.fn(async (input: Record<string, unknown>) =>
        input.view === 'items'
          ? {
              items: [{ detail: { kind: 'complete', value: responseItem } }],
              beforeCursor: null,
              afterCursor: null,
            }
          : { anchor: { turnId: REQUEST_TURN, itemId: REQUEST_ITEM }, runs: [] }
      ),
      'thread.item-body': vi.fn(async () => ({ item: requestItem })),
      'thread.list': threadList,
      'turn.read': vi.fn(turnRead),
    };
    renderWithQuery(
      <MemoryRouter>
        <ItemView item={statusItem} />
      </MemoryRouter>,
      { operations }
    );
    return threadList;
  }

  it('links a Task in another Workspace that names no parent, and searches nothing there', async () => {
    const receiving = assistantHandoffTaskThreadId('uir_handoff');
    const threadList = confirmedElsewhere(async ({ threadId }) => {
      if (threadId === receiving) return {};
      throw new ApiCallError(404, 'Turn not found.');
    });
    const link = await screen.findByRole('link', { name: 'Open the receiving Thread' });
    expect(link).toHaveAttribute('href', `/w/${TARGET_WORKSPACE}/t/${receiving}`);
    expect(threadList.mock.calls.map(([input]) => input.workspaceId)).toEqual([ORIGIN_WORKSPACE]);
  });

  it.each([
    [403, 'Workspace access denied.'],
    [404, 'Turn not found.'],
  ])('shows no link and no reason when Core answers %i for that Task', async (status, message) => {
    confirmedElsewhere(async () => {
      throw new ApiCallError(status, message);
    });
    await waitForElementToBeRemoved(() => screen.queryByText('Finding the receiving Thread…'));
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByText(/find the receiving Thread/)).not.toBeInTheDocument();
  });

  it('shows a handoff that carries both an Agent and a model by name', async () => {
    const item = requestWithHandoff(selectedHandoff);
    if (item.type !== 'user-input-request') throw new Error('request fixture');
    const user = userEvent.setup();
    const submit = vi.fn();
    const operations = {
      'workspace.resources': vi.fn(async () => ({
        agents: [{ id: 'agent_scout', name: 'Scout' }],
      })),
      'conversation.targets': vi.fn(async () => ({
        workspaceId: TARGET_WORKSPACE,
        threadId: null,
        targets: [
          {
            targetRef: 'new-task-worker',
            logicalModels: [{ id: 'model_reasoning', label: 'Reasoning', capabilities: ['chat'] }],
          },
        ],
        defaultTargetRef: 'new-task-worker',
      })),
    };
    const phone = renderWithQuery(
      <DecisionSheet
        item={item}
        actor="Assistant"
        blocking={false}
        effect={null}
        more={0}
        onSubmitAnswers={submit}
        onClose={() => {}}
      />,
      { operations }
    );

    expect(await screen.findByText(SELECTION_SENTENCE)).toBeInTheDocument();
    expect(screen.queryByText('agent_scout')).not.toBeInTheDocument();
    expect(screen.queryByText('model_reasoning')).not.toBeInTheDocument();
    expect(screen.queryByText(TARGET_WORKSPACE)).not.toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Confirm exact handoff' }));
    await user.click(screen.getByRole('button', { name: 'Submit answers' }));
    expect(submit).toHaveBeenCalledWith('uir_handoff', { handoff: ['Confirm exact handoff'] });
    phone.unmount();

    submit.mockClear();
    const laptop = renderWithQuery(<ItemView item={item} onSubmitAnswers={submit} />, {
      operations,
    });
    expect(await screen.findByText(SELECTION_SENTENCE)).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Confirm exact handoff' }));
    await user.click(screen.getByRole('button', { name: 'Submit answers' }));
    expect(submit).toHaveBeenCalledWith('uir_handoff', { handoff: ['Confirm exact handoff'] });
    laptop.unmount();

    renderWithQuery(<ItemView item={item} onSubmitAnswers={submit} />, {
      seedWorkspace: false,
      operations: {
        'workspace.list': vi.fn(() => new Promise(() => {})),
        'workspace.resources': vi.fn(() => new Promise(() => {})),
        'conversation.targets': vi.fn(() => new Promise(() => {})),
      },
    });
    expect(screen.queryByText(/the selected workspace/)).not.toBeInTheDocument();
    expect(screen.queryByText(TARGET_WORKSPACE)).not.toBeInTheDocument();
    expect(screen.queryByText('agent_scout')).not.toBeInTheDocument();
    expect(screen.queryByText('model_reasoning')).not.toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Confirm exact handoff' }));
    expect(screen.getByRole('button', { name: 'Submit answers' })).toBeDisabled();
  });

  it('shows the receiving Thread link after a 404 Turn read becomes readable', async () => {
    if (statusItem.type !== 'status') throw new Error('status fixture');
    let proved = false;
    const turnRead = vi.fn(async (input: { threadId: string; turnId: string }) => {
      if (!proved) throw new ApiCallError(404, 'Turn not found.');
      if (input.threadId === RECEIVING_THREAD && input.turnId === WORKER_TURN) return {};
      throw new ApiCallError(404, 'Turn not found.');
    });
    const client = {
      operations: {
        'thread.timeline': vi.fn(async () => ({
          items: [],
          beforeCursor: null,
          afterCursor: null,
        })),
        'thread.list': vi.fn(async (input: { workspaceId: string }) => ({
          items:
            input.workspaceId === ORIGIN_WORKSPACE
              ? [
                  {
                    id: RECEIVING_THREAD,
                    parentThreadId: ORIGIN_THREAD,
                    threadSource: 'worker',
                    status: 'active',
                  },
                ]
              : [],
        })),
        'turn.read': turnRead,
      },
    } as unknown as CoreClient;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup();

    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <MemoryRouter>
            <ItemView item={statusItem} />
          </MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );

    expect(
      screen.queryByRole('link', { name: 'Open the receiving Thread' })
    ).not.toBeInTheDocument();
    const refresh = await screen.findByRole('button', { name: 'Try again' });
    expect(
      screen.queryByRole('link', { name: 'Open the receiving Thread' })
    ).not.toBeInTheDocument();
    expect(turnRead.mock.calls.length).toBeGreaterThan(1);
    proved = true;
    await user.click(refresh);
    const link = await screen.findByRole('link', { name: 'Open the receiving Thread' });
    expect(link).toHaveAttribute('href', `/w/${ORIGIN_WORKSPACE}/t/${RECEIVING_THREAD}`);
  });

  it('submits Text for the next phone question while an unresolved handoff sheet stays open', async () => {
    if (requestItem.type !== 'user-input-request' || formatItem.type !== 'user-input-request') {
      throw new Error('request fixture');
    }
    const user = userEvent.setup();
    const submit = vi.fn();
    const queryClient = queryClientWithWorkspaces(false);
    const client = handoffClient({
      'workspace.list': vi.fn(() => new Promise(() => {})),
      'workspace.resources': vi.fn(() => new Promise(() => {})),
      'conversation.targets': vi.fn(() => new Promise(() => {})),
    });
    const sheet = (item: typeof requestItem | typeof formatItem) => {
      if (item.type !== 'user-input-request') throw new Error('request fixture');
      return (
        <QueryClientProvider client={queryClient}>
          <CoreClientProvider client={client}>
            <DecisionSheet
              item={item}
              actor="Assistant"
              blocking={false}
              effect={null}
              more={0}
              onSubmitAnswers={submit}
              onClose={() => {}}
            />
          </CoreClientProvider>
        </QueryClientProvider>
      );
    };
    const view = render(sheet(requestItem));

    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument();
    view.rerender(sheet(formatItem));
    await user.click(screen.getByRole('radio', { name: 'Text' }));
    const submitAnswers = screen.getByRole('button', { name: 'Submit answers' });
    expect(submitAnswers).toBeEnabled();
    await user.click(submitAnswers);
    expect(submit).toHaveBeenCalledWith('uir_format', { format: ['Text'] });
  });

  it('submits Do not start on the phone sheet while the destination name is unresolved', async () => {
    if (requestItem.type !== 'user-input-request') throw new Error('request fixture');
    const user = userEvent.setup();
    const submit = vi.fn();
    renderWithQuery(
      <DecisionSheet
        item={requestItem}
        actor="Assistant"
        blocking={false}
        effect={null}
        more={0}
        onSubmitAnswers={submit}
        onClose={() => {}}
      />,
      {
        seedWorkspace: false,
        operations: {
          'workspace.list': vi.fn(() => new Promise(() => {})),
          'workspace.resources': vi.fn(() => new Promise(() => {})),
          'conversation.targets': vi.fn(() => new Promise(() => {})),
        },
      }
    );

    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Do not start' }));
    const submitAnswers = screen.getByRole('button', { name: 'Submit answers' });
    expect(submitAnswers).toBeEnabled();
    await user.click(submitAnswers);
    expect(submit).toHaveBeenCalledWith('uir_handoff', { handoff: ['Do not start'] });
  });
});
