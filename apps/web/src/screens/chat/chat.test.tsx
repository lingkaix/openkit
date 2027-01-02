import type {
  ListAuthorizedWorkspacesResponse,
  ThreadDashboardResponse,
} from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import {
  ArtifactReferenceItemSchema,
  ArtifactSchema,
  ItemSchema,
  TurnSchema,
  WorkspaceRecordSchema,
} from '@openkit/protocol';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { AppRoutes } from '../../app/routes';
import { deferred } from '../../test/deferred';
import { coreFailure } from '../../test/operation-failure';
import {
  backToDraft,
  holdDeadline,
  leaveChange,
  leaveLabel,
  lookAgain,
  pressPastDeadline,
  repeatChange,
  repeatLabel,
  unknownOutcome,
} from '../../test/sent-change';
import { stopTheRun } from '../../test/stop-run';
import { advanceAccountGeneration } from '../account/generation';
import { useWorkspaceStore } from '../workspace-store';
import { ORDINARY_DIFF, ORDINARY_DIFF_PATHS } from '../workspace-sync/__fixtures__/ordinary-diff';
import { chatKeys, threadRouteState, useThreads } from './data';

const THREAD = {
  id: 'th_00000000-0000-70a0-9cde-4561f64881c6',
  owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
  name: 'Competitive teardown',
  preview: 'Competitive teardown',
  status: 'active',
  createdAt: '2026-07-21T00:00:00.000Z',
  updatedAt: '2026-07-21T00:00:00.000Z',
};

const STATE_UNKNOWN = 'The state of this thread cannot be read now. Retry to refresh.';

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
    {
      targetRef: 'warm-worker:agent_codex_host:default',
      kind: 'warm-worker' as const,
      label: 'Codex Agent',
      description: 'Reuse the configured Worker',
      availability: 'available' as const,
      unavailableReason: null,
      threadId: null,
      profileId: 'default',
      logicalModels: [{ id: 'default', label: 'Default', capabilities: ['chat'] }],
      defaultLogicalModelId: 'default',
    },
    {
      targetRef: 'new-task-worker',
      kind: 'new-task-worker' as const,
      label: 'New task worker',
      description: 'Start a task worker',
      availability: 'available' as const,
      unavailableReason: null,
      threadId: null,
      profileId: null,
      logicalModels: [{ id: 'default', label: 'Default', capabilities: ['chat'] }],
      defaultLogicalModelId: 'default',
    },
  ],
};

const ITEMS = ItemSchema.array().parse([
  {
    id: 'it_00000000-0000-7596-a3e2-be317d999ead',
    owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
    threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
    turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
    type: 'user-message',
    status: 'completed',
    actor: { kind: 'user', id: 'usr_00000000-0000-7609-aed5-db4b5c95e76c' },
    text: 'Draft a competitive teardown.',
    createdAt: '2026-07-21T00:00:00.000Z',
    completedAt: '2026-07-21T00:00:00.000Z',
  },
  {
    id: 'it_00000000-0000-785f-a82d-59daa7b54760',
    owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
    threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
    turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
    type: 'assistant-message',
    status: 'completed',
    text: 'On it — gathering the details.',
    createdAt: '2026-07-21T00:00:01.000Z',
    completedAt: '2026-07-21T00:00:01.000Z',
  },
  {
    id: 'it_00000000-0000-7570-9913-dd37f2bda2fe',
    owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
    threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
    type: 'approval-request',
    turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
    status: 'completed',
    approvalRequestId: 'ap1',
    title: 'Approve $5 spend',
    description: 'To pull competitor pricing.',
    kind: 'permission',
    createdAt: '2026-07-21T00:00:02.000Z',
    completedAt: '2026-07-21T00:00:02.000Z',
  },
]);

const USER_INPUT_ITEMS = ItemSchema.array().parse([
  {
    id: 'it_00000000-0000-722b-8b9c-ef21b6ead700',
    owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
    threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
    turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
    type: 'user-input-request',
    status: 'completed',
    responsibleUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
    userInputRequestId: 'uir1',
    prompt: 'Confirm the release shape.',
    questions: [
      {
        id: 'audience',
        header: 'Audience',
        question: 'Who should receive the release?',
        options: null,
        isOther: false,
        isSecret: false,
      },
      {
        id: 'tone',
        header: 'Tone',
        question: 'Which tone should the release use?',
        options: [
          { label: 'Concise', description: 'Keep the release brief.' },
          { label: 'Detailed', description: 'Include supporting detail.' },
        ],
        isOther: false,
        isSecret: false,
      },
    ],
    createdAt: '2026-07-21T00:00:02.000Z',
    completedAt: '2026-07-21T00:00:02.000Z',
  },
]);

function pendingActions(kind: 'question' | 'approval') {
  const item = kind === 'question' ? USER_INPUT_ITEMS[0] : ITEMS[2];
  if (!item || item.owner.kind !== 'workspace') throw new Error('Pending request fixture');
  const scope = {
    workspaceId: item.owner.workspaceId,
    threadId: item.threadId,
    turnId: item.turnId,
    itemId: item.id,
  };
  const source =
    item.type === 'approval-request'
      ? { ...scope, type: 'approval', approvalRequestId: item.approvalRequestId }
      : { ...scope, type: 'protocol_item', itemType: item.type };
  const actions =
    kind === 'question'
      ? ['answer_question']
      : ['grant_approval', 'deny_approval', 'withdraw_request'];
  return async () => ({
    items: [
      {
        ...scope,
        source,
        kind,
        id: 'pending',
        title: 'Review request',
        summary: 'Pending',
        createdAt: item.createdAt,
        actions: actions.map((kind) => ({ kind, label: kind, method: 'POST' })),
      },
    ],
  });
}

type CoreOverrides = Partial<Record<string, unknown>>;
type AppOverrides = Partial<Record<string, unknown>>;

/** Build a fake CoreClient; per-test overrides replace individual methods. */
function makeClient(
  core: CoreOverrides = {},
  app: AppOverrides = {},
  files: Partial<CoreClient['artifactFiles']> = {}
): CoreClient {
  const client = {
    artifactFiles: files,
    core: {
      meta: vi.fn().mockResolvedValue({}),

      ...core,
    },
    app: {
      ...app,
    },

    operations: {
      'thread.list': vi.fn().mockResolvedValue({ items: [] }),
      'turn.start': vi.fn().mockResolvedValue({ id: 'turn1' }),
      'approval.respond': vi.fn().mockResolvedValue({}),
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
      'workspace.list':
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
        }),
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
              visibility:
                (thread as { visibility?: 'private' | 'workspace' }).visibility ?? 'workspace',
            },
          })),
      };
    });
  }
  return client;
}

/** Build one protocol-shaped turn-stream envelope for UI subscription tests. */
function turnStreamEvent(sequence: number, event: string, data: unknown) {
  return {
    protocolVersion: '0.4.0',
    event,
    sequence,
    requestId: null,
    timestamp: '2026-07-21T00:00:00.000Z',
    workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
    threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
    turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
    data,
  };
}

const ACTIVE_TURN = TurnSchema.parse({
  id: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
  owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
  threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
  triggerActor: { kind: 'user', id: 'usr_00000000-0000-7968-a053-ad9e71464afe' },
  items: [],
  error: null,
  configVersion: null,
  startedAt: '2026-07-21T00:00:00.000Z',
  completedAt: null,
  durationMs: null,
  status: 'running',
});

const APPROVAL_TURN = TurnSchema.parse({
  ...ACTIVE_TURN,
  status: 'completed',
  completedAt: '2026-07-21T00:00:02.000Z',
  durationMs: 2_000,
  items: ITEMS,
});

const COMPLETED_TURN = TurnSchema.parse({
  ...ACTIVE_TURN,
  status: 'completed',
  completedAt: '2026-07-21T00:00:02.000Z',
  durationMs: 2_000,
});

const CHAT_MODE_RESPONSE = {
  outcome: 'answered' as const,
  explanation: 'Answered in Chat Mode.',
  turn: COMPLETED_TURN,
  item: ITEMS[1],
  handoff: null,
  originatingWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
  originatingThreadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
  receivingWorkspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
  receivingThreadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
  targetRef: 'internal-role:assistant',
  logicalModelId: 'default',
};

const STARTER_CHAT_MODE_RESPONSE = {
  ...CHAT_MODE_RESPONSE,
  originatingThreadId: 'th_00000000-0000-75c2-bada-0a01c17d153e',
  receivingThreadId: 'th_00000000-0000-75c2-bada-0a01c17d153e',
  turn: TurnSchema.parse({
    ...COMPLETED_TURN,
    id: 'tu_00000000-0000-7c3d-9396-86f77325ff24',
    threadId: 'th_00000000-0000-75c2-bada-0a01c17d153e',
  }),
  item: ItemSchema.parse({
    ...ITEMS[1],
    id: 'it_00000000-0000-7618-b870-ed916b3802da',
    threadId: 'th_00000000-0000-75c2-bada-0a01c17d153e',
    turnId: 'tu_00000000-0000-7c3d-9396-86f77325ff24',
  }),
};

const TASK_MODE_RESPONSE = {
  turn: ACTIVE_TURN,
  state: 'running' as const,
  completion: null,
  evidence: { itemIds: [], artifactIds: [], reviewIds: [] },
  escalation: null,
};

const QUICK_CHAT_WORKSPACE = WorkspaceRecordSchema.parse({
  id: 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28',
  name: 'Quick Chat',
  kind: 'personal',
  status: 'active',
  counts: {
    threadCount: 1,
    artifactCount: 0,
    knowledgeEntryCount: 0,
  },
  createdAt: '2026-07-21T00:00:00.000Z',
  updatedAt: '2026-07-21T00:00:00.000Z',
});

const QUICK_CHAT_MODE_RESPONSE = {
  ...CHAT_MODE_RESPONSE,
  originatingWorkspaceId: QUICK_CHAT_WORKSPACE.id,
  receivingWorkspaceId: QUICK_CHAT_WORKSPACE.id,
  turn: TurnSchema.parse({
    ...COMPLETED_TURN,
    owner: { kind: 'workspace', workspaceId: QUICK_CHAT_WORKSPACE.id },
  }),
  item: ItemSchema.parse({
    ...ITEMS[1],
    owner: { kind: 'workspace', workspaceId: QUICK_CHAT_WORKSPACE.id },
  }),
};

const STREAMING_ITEM = {
  id: 'it_00000000-0000-7ba1-a7e3-58d592e2e90b',
  owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
  threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
  turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
  type: 'assistant-message',
  status: 'in_progress',
  text: '',
  createdAt: '2026-07-21T00:00:01.000Z',
  completedAt: null,
};

/**
 * Render one route with an isolated query cache and expose that public cache seam.
 *
 * @param path Initial application route.
 * @param client Core Client fake used by the rendered application.
 * @param prepareQueryClient Optional cache setup applied before the route mounts.
 * @param initialState Optional explicit router handoff for this entry.
 * @returns The isolated TanStack Query client used by the render.
 */
/** Chooses a command of the open Thread in its More menu. */
async function chooseFromMore(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole('button', { name: 'More' }));
  await user.click(await screen.findByRole('menuitem', { name }));
}

async function saveNewName(user: ReturnType<typeof userEvent.setup>, title: string) {
  if (!screen.queryByRole('textbox', { name: 'Thread name' }))
    await chooseFromMore(user, 'Rename thread');
  const input = await screen.findByRole('textbox', { name: 'Thread name' });
  await user.clear(input);
  await user.type(input, title);
  await user.click(screen.getByRole('button', { name: 'Save' }));
}

function renderApp(
  path: string,
  client: CoreClient,
  prepareQueryClient?: (queryClient: QueryClient) => void,
  initialState?: unknown,
  extra?: ReactNode
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  prepareQueryClient?.(queryClient);
  const wrapper = (children: ReactNode) => (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter
          initialEntries={
            initialState === undefined ? [path] : [{ pathname: path, state: initialState }]
          }
        >
          {children}
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  render(
    wrapper(
      <>
        <AppRoutes />
        {extra}
      </>
    )
  );
  return queryClient;
}

/** Opens one chat route. The Assistant list keeps a single row, so a second chat has no sidebar button. */
function OpenChatRoute({ path, state }: { path: string; state?: unknown }) {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate(path, { state })}>
      Open the other thread
    </button>
  );
}

/** The conversations a screen shows for one Workspace, whichever Workspace is current. */
function ListedConversations({ workspaceId }: { workspaceId: string }) {
  const threads = useThreads(workspaceId);
  return (
    <output data-testid="listed-conversations">{threads.data?.map((t) => t.id).join()}</output>
  );
}

function OpenStarter() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate('/new')}>
      Open the starter
    </button>
  );
}

function ShownLocation() {
  return <output data-testid="shown-location">{useLocation().pathname}</output>;
}

/** Returns the Workspace group header in the sidebar after discovery settles (B2). */
function workspaceSelectTrigger(name = 'Market research'): Promise<HTMLElement> {
  return screen.findByRole('button', { name });
}

/**
 * Selects another Workspace from the sidebar (B2): its group ⋯ menu's New Thread here selects
 * the Workspace and opens its Chat starter.
 */
async function switchWorkspace(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole('button', { name: `${name} options` }));
  await user.click(await screen.findByRole('menuitem', { name: 'New Thread here' }));
}

/** Switches the persistent Workspace context and opens one Thread from the starter list. */
async function switchToThread(
  user: ReturnType<typeof userEvent.setup>,
  _currentWorkspaceName: string,
  nextWorkspaceName: string,
  threadName: string
) {
  await switchWorkspace(user, nextWorkspaceName);
  await user.click(
    await within(screen.getByRole('main', { name: 'Workspace' })).findByRole('button', {
      name: threadName,
    })
  );
}

beforeEach(() => {
  // jsdom lacks the browser byte-read method; FileReader reads the actual fixture bytes.
  Object.defineProperty(Blob.prototype, 'arrayBuffer', {
    configurable: true,
    writable: true,
    value: function (this: Blob) {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(this);
      });
    },
  });
  localStorage.clear();
  useWorkspaceStore.setState({ currentWorkspaceId: null });
});

describe.each([
  ['starter', '/new', undefined],
  [
    'Thread',
    `/w/${THREAD.owner.kind === 'workspace' ? THREAD.owner.workspaceId : ''}/t/${THREAD.id}`,
    threadRouteState('chat'),
  ],
])('Composer client file drafts on %s', (_surface, path, state) => {
  it('keeps arbitrary files local and removes them without publishing an Artifact', async () => {
    const user = userEvent.setup();
    const imported = vi.fn();
    const submit = vi.fn();
    renderApp(
      path,
      makeClient({}, { 'artifact.import': imported, 'conversation.submit': submit }),
      undefined,
      state
    );
    const trigger = await screen.findByRole('button', {
      name: 'Add artifact or upload attachment',
    });
    await waitFor(() => expect(trigger).toBeEnabled());
    await user.click(trigger);
    const file = new File([new Uint8Array([0xff, 0, 0xc0])], 'arbitrary.bin', {
      type: 'application/octet-stream',
    });
    const read = vi.fn().mockRejectedValue(new Error('Selection must not read bytes.'));
    Object.defineProperty(file, 'arrayBuffer', { value: read });
    await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, file);
    const remove = await screen.findByRole('button', { name: 'Remove file arbitrary.bin' });
    expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled();
    expect(read).not.toHaveBeenCalled();
    expect(imported).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    await user.click(remove);
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    expect(imported).not.toHaveBeenCalled();
  });

  it('retains the exact File and request after an uncertain send and reconciles before upload', async () => {
    const user = userEvent.setup();
    const submit = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Response lost.'))
      .mockRejectedValueOnce(
        await coreFailure(400, 'file_input_bytes_required', 'Bytes required.')
      );
    const imported = vi.fn();
    const transfer = vi
      .fn()
      .mockResolvedValue(path === '/new' ? STARTER_CHAT_MODE_RESPONSE : CHAT_MODE_RESPONSE);
    renderApp(
      path,
      {
        ...makeClient({}, { 'artifact.import': imported, 'conversation.submit': submit }),
        conversationFiles: { submit: transfer },
      },
      undefined,
      state
    );
    const trigger = await screen.findByRole('button', {
      name: 'Add artifact or upload attachment',
    });
    await waitFor(() => expect(trigger).toBeEnabled());
    await user.click(trigger);
    const bytes = new Uint8Array([0xff, 0, 0xc0]);
    const file = new File([bytes], 'arbitrary.bin', { type: 'application/octet-stream' });
    const read = vi.fn(async () => bytes.buffer.slice(0));
    Object.defineProperty(file, 'slice', { value: () => ({ arrayBuffer: read }) });
    await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, file);
    expect(screen.getByRole('button', { name: 'Remove file arbitrary.bin' })).toBeEnabled();
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Read this file');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'What can we get done?' })).toBeNull();
      expect(screen.getByText(unknownOutcome.message)).toBeVisible();
    });
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Read this file');
    expect(screen.getByText('arbitrary.bin')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Remove file arbitrary.bin' })).toBeNull();
    expect(transfer).not.toHaveBeenCalled();
    const first = structuredClone(submit.mock.calls[0]!);
    expect(first[0].requestId).toEqual(expect.any(String));
    expect(imported).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    await repeatChange(user);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1]).toEqual(first);
    await waitFor(() => expect(transfer).toHaveBeenCalledTimes(1));
    expect(transfer.mock.calls[0]![0]).toEqual(first[0]);
    expect(transfer.mock.calls[0]![1]).toHaveLength(1);
    expect(transfer.mock.calls[0]![1][0]).toBe(file);
    expect(read).toHaveBeenCalledTimes(1);
    expect(imported).not.toHaveBeenCalled();
  });
});

describe.each([
  ['starter', '/new', 'th_00000000-0000-75c2-bada-0a01c17d153e', undefined],
  [
    'starter with immediate acceptance',
    '/new',
    'th_00000000-0000-75c2-bada-0a01c17d153e',
    undefined,
  ],
  [
    'Thread',
    '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
    'th_00000000-0000-70a0-9cde-4561f64881c6',
    threadRouteState('task'),
  ],
])('successful %s submission selection', (_surface, path, threadId, state) => {
  it('retains the chosen agent and model for a fresh second request', async () => {
    const user = userEvent.setup();
    const first = deferred<typeof CHAT_MODE_RESPONSE>();
    const logicalModels = [
      { id: 'worker-default', label: 'Worker default', capabilities: ['chat'] },
      { id: 'orcarouter', label: 'OrcaRouter', capabilities: ['chat'] },
    ];
    const selectedTarget = {
      ...CONVERSATION_TARGET.targets[1],
      logicalModels,
      defaultLogicalModelId: 'worker-default',
    };
    const assistantTarget = {
      ...CONVERSATION_TARGET.targets[0],
      logicalModels,
      defaultLogicalModelId: 'worker-default',
    };
    const sentTargetRef =
      _surface === 'Thread' ? selectedTarget.targetRef : assistantTarget.targetRef;
    const submitConversation = vi
      .fn()
      .mockReturnValueOnce(
        _surface.includes('immediate')
          ? Promise.resolve({
              ...CHAT_MODE_RESPONSE,
              originatingThreadId: threadId,
              receivingThreadId: threadId,
            })
          : first.promise
      )
      .mockResolvedValue({
        ...CHAT_MODE_RESPONSE,
        originatingThreadId: threadId,
        receivingThreadId: threadId,
      });
    renderApp(
      path,
      makeClient(
        {
          'thread.read': vi.fn().mockResolvedValue({ ...THREAD, id: threadId }),
          'artifact.list': vi.fn().mockResolvedValue({
            items: [
              {
                id: 'ar_00000000-0000-7fcd-91a3-6acf6c2aee4e',
                version: 2,
                title: 'Existing brief',
              },
            ],
          }),
        },
        {
          'conversation.submit': submitConversation,
          'conversation.targets': vi.fn().mockResolvedValue({
            ...CONVERSATION_TARGET,
            targets: [assistantTarget, selectedTarget],
          }),
        }
      ),
      undefined,
      state
    );
    await screen.findByRole('textbox', { name: 'Message' });
    if (_surface === 'Thread') {
      await user.click(await screen.findByRole('button', { name: /Conversation agent/ }));
      await user.click(await screen.findByRole('option', { name: 'Codex Agent' }));
    } else {
      expect(screen.queryByRole('button', { name: /Conversation agent/ })).not.toBeInTheDocument();
    }
    await user.click(await screen.findByRole('button', { name: /Model$/ }));
    await user.click(await screen.findByRole('option', { name: 'OrcaRouter' }));
    await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
    await user.click(await screen.findByRole('button', { name: 'Existing brief' }));
    await user.keyboard('{Escape}');
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'First message');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    const firstDraft = submitConversation.mock.calls[0]?.[0];
    expect(firstDraft).toMatchObject({
      targetRef: sentTargetRef,
      logicalModelId: 'orcarouter',
      artifactRefs: [{ artifactId: 'ar_00000000-0000-7fcd-91a3-6acf6c2aee4e', artifactVersion: 2 }],
    });
    await act(async () => {
      first.resolve({
        ...CHAT_MODE_RESPONSE,
        originatingThreadId: threadId,
        receivingThreadId: threadId,
      });
      await first.promise;
    });
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(''));
    if (_surface === 'Thread') {
      expect(
        screen.getByRole('button', { name: /Codex Agent.*Conversation agent/ })
      ).toBeInTheDocument();
    } else {
      expect(screen.queryByRole('button', { name: /Conversation agent/ })).not.toBeInTheDocument();
    }
    expect(screen.getByRole('button', { name: /OrcaRouter.*Model$/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove Existing brief' })).not.toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Second message');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
    expect(submitConversation.mock.calls[1]).toEqual([
      {
        workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        threadId: threadId,
        ...{
          input: 'Second message',
          targetRef: sentTargetRef,
          logicalModelId: 'orcarouter',
          artifactRefs: [],
          requestId: expect.any(String),
        },
      },
    ]);
    expect(submitConversation.mock.calls[1]?.[0].requestId).not.toBe(firstDraft.requestId);
  });
});

describe('conversation failure identity', () => {
  it.each([
    ['target_missing', 'Choose another recipient.'],
    ['model_not_allowed', 'Choose another model.'],
    ['scheduler_queue_full', 'Send again when a Turn has started.'],
    ['agent_work_paused', 'Work is paused. Send again when it resumes.'],
    ['target_unavailable', 'Ask the administrator to prepare this model.'],
  ])('shows the Core reason and keeps an editable first message for %s', async (code, reason) => {
    const user = userEvent.setup();
    const submit = vi.fn().mockRejectedValue(await coreFailure(409, code, reason));
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({}, { 'conversation.submit': submit })
    );
    const box = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(box, 'First message');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByText(reason)).toBeVisible();
    expect(box).toBeEnabled();
    expect(box).toHaveValue('First message');
    expect(screen.queryByRole('button', { name: 'Check' })).toBeNull();
  });

  it('keeps a lost message frozen after a refused check until Core returns the stored result', async () => {
    const user = userEvent.setup();
    const submit = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('lost'))
      .mockRejectedValueOnce(await coreFailure(409, 'agent_work_paused', 'Work is paused.'))
      .mockResolvedValue(CHAT_MODE_RESPONSE);
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({}, { 'conversation.submit': submit })
    );
    const box = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(box, 'One request');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await screen.findByText(unknownOutcome.message);
    const original = structuredClone(submit.mock.calls[0]);
    await repeatChange(user);
    expect(await screen.findByText("Couldn't check just now: Work is paused.")).toBeVisible();
    expect(screen.getByText(unknownOutcome.message)).toBeVisible();
    expect(box).toBeDisabled();
    expect(box).toHaveValue('One request');
    await repeatChange(user);
    await waitFor(() => expect(box).toHaveValue(''));
    expect(submit).toHaveBeenCalledTimes(3);
    expect(submit.mock.calls[1]).toEqual(original);
    expect(submit.mock.calls[2]).toEqual(original);
    expect(submit.mock.calls[2][0]).not.toHaveProperty('checking');
  });

  it.each([
    ['network failure', new TypeError('Private network failure')],
    ['untyped abort', { status: 499, code: 'provider_call_aborted' }],
    ['wrong status', coreFailure(500, 'provider_call_aborted', 'Private failure')],
  ] as const)('checks the same frozen request after %s', async (_name, failure) => {
    const user = userEvent.setup();
    const submitConversation = vi.fn().mockRejectedValue(await failure);
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({}, { 'conversation.submit': submitConversation })
    );
    const box = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(box, 'Retained request');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(unknownOutcome.message);
    expect(box).toBeDisabled();
    expect(box).toHaveValue('Retained request');
    expect(document.body).not.toHaveTextContent('This run was stopped');
    expect(document.body).not.toHaveTextContent('Private');
    expect(submitConversation).toHaveBeenCalledTimes(1);
    const first = structuredClone(submitConversation.mock.calls[0]);
    expect(first[0].requestId).toEqual(expect.any(String));
    if (_name === 'network failure') {
      await lookAgain(user);
      expect(
        await screen.findByText(
          "Check the conversation above. If your message isn't there, send the same again."
        )
      ).toBeVisible();
      expect(screen.getByText(unknownOutcome.message)).toBeVisible();
      await waitFor(() => expect(screen.getByRole('button', { name: repeatLabel })).toBeEnabled());
      expect(submitConversation).toHaveBeenCalledTimes(1);
    }
    await repeatChange(user);
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
    expect(submitConversation.mock.calls[1]).toEqual(first);
  });

  it.each([
    ['wrong code', coreFailure(499, 'other_abort', 'Private failure'), 'internal-role:assistant'],
    [
      'another target',
      coreFailure(499, 'provider_call_aborted', 'Private failure'),
      'new-task-worker',
    ],
  ] as const)(
    'keeps an editable draft after a refusal for %s',
    async (_name, failure, targetRef) => {
      const user = userEvent.setup();
      const submitConversation = vi.fn().mockRejectedValue(await failure);
      renderApp(
        '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
        makeClient({}, { 'conversation.submit': submitConversation }),
        undefined,
        targetRef === 'new-task-worker' ? threadRouteState('task') : undefined
      );
      if (targetRef === 'new-task-worker') await chooseNewTaskWorker(user);
      const box = await screen.findByRole('textbox', { name: 'Message' });
      await user.type(box, 'Retained request');
      await user.click(screen.getByRole('button', { name: 'Send message' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'The message was not sent. Check the recipient and model.'
      );
      expect(box).toBeEnabled();
      expect(box).toHaveValue('Retained request');
      expect(screen.queryByRole('button', { name: 'Check' })).toBeNull();
      expect(document.body).not.toHaveTextContent('This run was stopped');
      expect(document.body).not.toHaveTextContent('Private');
      expect(submitConversation).toHaveBeenCalledTimes(1);
    }
  );

  it('names the administrator route when Policy refuses a private reply', async () => {
    const user = userEvent.setup();
    const submitConversation = vi
      .fn()
      .mockRejectedValue(
        await coreFailure(
          403,
          'context_permission_denied',
          'Conversation context permission is unavailable.'
        )
      );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        {
          'thread.read': vi.fn().mockResolvedValue({
            ...THREAD,
            entryPath: 'conversation',
            visibility: 'private',
            privateOwnerUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
          }),
        },
        { 'conversation.submit': submitConversation }
      )
    );
    await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'First private reply');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(
      await screen.findByText(
        "The Policy of this server doesn't let OpenKit answer in this conversation. Sending the message again won't help. An administrator can change the Policy in Settings, Administration."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText("Couldn't send that message. Try again.")).not.toBeInTheDocument();
    expect(
      screen.queryByText('Conversation context permission is unavailable.')
    ).not.toBeInTheDocument();
  });
});

describe('chat starter (board 01)', () => {
  it('uses Quick Chat when no Workspace is selected', async () => {
    const listConversationNavigation = vi.fn().mockResolvedValue({ items: [] });
    const client = makeClient(
      {
        'workspace.list': vi.fn().mockResolvedValue({
          items: [
            {
              id: 'ws_00000000-0000-7d15-8bb9-5d57f3c7a053',
              name: 'Project Workspace',
              kind: 'general',
            },
            { id: 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28', name: 'Quick Chat', kind: 'personal' },
          ].map((workspace) => ({
            membershipStatus: 'active' as const,
            accessCause: 'membership' as const,
            workspace,
            isOwner: true,
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          })),
        }),
      },
      { 'conversation.navigation': listConversationNavigation }
    );

    renderApp('/new', client);

    await waitFor(() =>
      expect(listConversationNavigation).toHaveBeenCalledWith({
        workspaceId: 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28',
        limit: 50,
      })
    );
    expect(listConversationNavigation).not.toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-7d15-8bb9-5d57f3c7a053',
    });
  });

  it('falls back from an unavailable selected Workspace before loading threads', async () => {
    useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7afd-8124-c249cdaf069a' });
    const workspaces = deferred<ListAuthorizedWorkspacesResponse>();
    const listConversationNavigation = vi.fn().mockResolvedValue({ items: [] });
    const client = makeClient(
      {
        'workspace.list': vi.fn().mockReturnValue(workspaces.promise),
      },
      { 'conversation.navigation': listConversationNavigation }
    );

    renderApp('/new', client);

    expect(listConversationNavigation).not.toHaveBeenCalled();
    await act(async () => {
      workspaces.resolve({
        items: [
          {
            workspace: {
              ...QUICK_CHAT_WORKSPACE,
              id: 'ws_00000000-0000-703e-a6be-9a9f8ac8f52c',
              name: 'Authorized Workspace',
              kind: 'general',
            },
            isOwner: true,
            membershipStatus: 'active',
            accessCause: 'membership',
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          },
          {
            workspace: QUICK_CHAT_WORKSPACE,
            isOwner: true,
            membershipStatus: 'active',
            accessCause: 'membership',
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          },
        ],
      });
      await workspaces.promise;
    });
    await waitFor(() =>
      expect(listConversationNavigation).toHaveBeenCalledWith({
        workspaceId: 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28',
        limit: 50,
      })
    );
    expect(
      listConversationNavigation.mock.calls.every(
        ([{ workspaceId }]) => workspaceId === 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28'
      )
    ).toBe(true);
    expect(listConversationNavigation).not.toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-7afd-8124-c249cdaf069a',
    });
    expect(listConversationNavigation).not.toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-703e-a6be-9a9f8ac8f52c',
    });
  });

  it('shows Recent empty only after Workspace discovery and navigation succeed', async () => {
    const workspaces = deferred<ListAuthorizedWorkspacesResponse>();
    const navigation = deferred<{ items: [] }>();
    const listWorkspaces = vi.fn().mockReturnValue(workspaces.promise);
    const listConversationNavigation = vi.fn().mockReturnValue(navigation.promise);
    renderApp(
      '/new',
      makeClient(
        { 'workspace.list': listWorkspaces },
        { 'conversation.navigation': listConversationNavigation }
      )
    );

    expect(await screen.findByRole('status')).toHaveTextContent('Checking account access…');
    expect(
      screen.queryByRole('heading', { name: 'What can we get done?' })
    ).not.toBeInTheDocument();
    expect(listWorkspaces).toHaveBeenCalled();
    expect(listConversationNavigation).not.toHaveBeenCalled();
    expect(screen.queryByText('Start a chat')).not.toBeInTheDocument();

    await act(async () => {
      workspaces.resolve({
        items: [
          {
            workspace: QUICK_CHAT_WORKSPACE,
            isOwner: true,
            membershipStatus: 'active' as const,
            accessCause: 'membership' as const,
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          },
        ],
      });
      await workspaces.promise;
    });
    await screen.findByRole('heading', { name: 'What can we get done?' });
    const recent = within(screen.getByText('Recent').closest('section')!);
    expect(screen.getByText('Recent')).not.toHaveClass('uppercase');
    await waitFor(() =>
      expect(listConversationNavigation).toHaveBeenCalledWith({
        workspaceId: 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28',
        limit: 50,
      })
    );
    expect(recent.queryByText('Start a chat')).not.toBeInTheDocument();
    expect(recent.getByRole('status', { name: 'Loading' })).toBeInTheDocument();

    await act(async () => {
      navigation.resolve({ items: [] });
      await navigation.promise;
    });
    expect(await recent.findByText('Start a chat')).toBeInTheDocument();
    expect(recent.queryByRole('status', { name: 'Loading' })).not.toBeInTheDocument();
  });

  it.each(['discovery', 'navigation'] as const)(
    'keeps failed %s out of Recent empty and retries its own read',
    async (failure) => {
      const user = userEvent.setup();
      const workspaceResult = {
        items: [
          {
            workspace: QUICK_CHAT_WORKSPACE,
            isOwner: true,
            membershipStatus: 'active' as const,
            accessCause: 'membership' as const,
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          },
        ],
      };
      const listWorkspaces = vi.fn().mockResolvedValue(workspaceResult);
      const listNavigation = vi.fn().mockResolvedValue({ items: [] });
      const failedRead = failure === 'discovery' ? listWorkspaces : listNavigation;
      failedRead.mockRejectedValue(new Error('Read unavailable'));
      renderApp(
        '/new',
        makeClient(
          { 'workspace.list': listWorkspaces },
          { 'conversation.navigation': listNavigation }
        )
      );

      if (failure === 'discovery') {
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent("Couldn't check account access.");
        expect(alert).not.toHaveTextContent('Read unavailable');
        expect(screen.queryByText('Start a chat')).not.toBeInTheDocument();
        expect(
          screen.queryByRole('heading', { name: 'What can we get done?' })
        ).not.toBeInTheDocument();
        expect(listNavigation).not.toHaveBeenCalled();
        const callsBeforeRetry = listWorkspaces.mock.calls.length;
        listWorkspaces.mockResolvedValue(workspaceResult);
        await user.click(within(alert).getByRole('button', { name: 'Try again' }));
        expect(await screen.findByText('Start a chat')).toBeInTheDocument();
        expect(listWorkspaces).toHaveBeenCalledTimes(callsBeforeRetry + 1);
        expect(listNavigation).toHaveBeenCalledWith({
          workspaceId: 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28',
          limit: 50,
        });
        return;
      }

      await screen.findByRole('heading', { name: 'What can we get done?' });
      const recent = within(screen.getByText('Recent').closest('section')!);
      expect(await recent.findByText("Couldn't load recent chats.")).toBeInTheDocument();
      expect(recent.queryByText('Start a chat')).not.toBeInTheDocument();
      const callsBeforeRetry = failedRead.mock.calls.length;
      failedRead.mockResolvedValue({ items: [] });
      await user.click(recent.getByRole('button', { name: 'Try again' }));
      expect(await recent.findByText('Start a chat')).toBeInTheDocument();
      expect(failedRead).toHaveBeenCalledTimes(callsBeforeRetry + 1);
      expect(listNavigation).toHaveBeenCalledWith({
        workspaceId: 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28',
        limit: 50,
      });
    }
  );

  it('loads Recent from actual caller membership without a separate session read', async () => {
    const getSession = vi.fn().mockRejectedValue(new Error('Identity unavailable'));
    const listNavigation = vi.fn().mockResolvedValue({ items: [] });
    const client = makeClient(
      {
        'workspace.list': vi.fn().mockResolvedValue({
          items: [
            'usr_00000000-0000-73d4-904a-d4c4b905df7c',
            'usr_00000000-0000-7000-8000-000000000001',
          ].map((ownerUserId, index) => ({
            membershipStatus: index === 0 ? null : 'active',
            accessCause: 'administrator',
            workspace: {
              ...QUICK_CHAT_WORKSPACE,
              id:
                index === 0
                  ? 'ws_00000000-0000-71f5-922f-6fd42f52f580'
                  : 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28',
            },
            isOwner: index !== 0,
            ownerUserId,
            membershipRevision: index === 0 ? null : 1,
            registryRevision: 1,
          })),
        }),
      },
      { 'conversation.navigation': listNavigation }
    );
    Object.assign(client, { auth: { email: { getSession } } });
    renderApp('/new', client);

    await screen.findByRole('heading', { name: 'What can we get done?' });
    const recent = within(screen.getByText('Recent').closest('section')!);
    expect(await recent.findByText('Start a chat')).toBeInTheDocument();
    expect(getSession).not.toHaveBeenCalled();
    expect(listNavigation).toHaveBeenCalledWith({
      workspaceId: 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28',
      limit: 50,
    });
    expect(listNavigation).not.toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-71f5-922f-6fd42f52f580',
    });
  });

  it('does not present an unavailable Workspace as Recent empty', async () => {
    const listNavigation = vi.fn().mockResolvedValue({ items: [] });
    renderApp(
      '/new',
      makeClient(
        { 'workspace.list': vi.fn().mockResolvedValue({ items: [] }) },
        { 'conversation.navigation': listNavigation }
      )
    );

    await screen.findByRole('heading', { name: 'What can we get done?' });
    const recent = within(screen.getByText('Recent').closest('section')!);
    expect(await recent.findByText('No workspace is available.')).toBeInTheDocument();
    expect(recent.queryByText('Start a chat')).not.toBeInTheDocument();
    expect(listNavigation).not.toHaveBeenCalled();
  });

  it('keeps disconnected Recent in error treatment even after an empty read', async () => {
    renderApp('/new', makeClient({ meta: vi.fn().mockRejectedValue(new Error('Offline')) }));

    await screen.findByRole('heading', { name: 'What can we get done?' });
    const recent = within(screen.getByText('Recent').closest('section')!);
    expect(await recent.findByText("Couldn't reach the local runtime.")).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveAttribute(
      'placeholder',
      'OpenKit needs a connection.'
    );
    expect(recent.queryByText('Start a chat')).not.toBeInTheDocument();
  });

  it('switches the active Workspace from Chat', async () => {
    const user = userEvent.setup();
    const listConversationNavigation = vi.fn().mockResolvedValue({ items: [] });
    renderApp('/new', makeClient({}, { 'conversation.navigation': listConversationNavigation }));

    await screen.findByRole('heading', { name: 'What can we get done?' });
    await switchWorkspace(user, 'Second workspace');

    await waitFor(() =>
      expect(listConversationNavigation).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
        limit: 50,
      })
    );
    expect(useWorkspaceStore.getState().currentWorkspaceId).toBe(
      'ws_00000000-0000-7ec6-8e33-a3b1d758efc6'
    );
  });

  it('lists recent chats in conversation navigation order, not thread creation order', async () => {
    const createdFirst = {
      ...THREAD,
      id: 'th_00000000-0000-74d9-ae98-00c3a0823aba',
      name: 'Created first',
      createdAt: '2026-07-20T00:00:00.000Z',
      updatedAt: '2026-07-20T00:00:00.000Z',
    };
    const activeLater = {
      ...THREAD,
      id: 'th_00000000-0000-732f-81d2-d42066fd8c2b',
      name: 'Active later',
      createdAt: '2026-07-21T00:00:00.000Z',
      updatedAt: '2026-07-22T00:00:00.000Z',
    };
    const listThreads = vi.fn().mockResolvedValue({
      items: [
        createdFirst,
        activeLater,
        { ...THREAD, id: 'th_00000000-0000-7915-b626-0b698e2552dc', name: 'Private chat' },
        {
          ...THREAD,
          id: 'th_00000000-0000-75ac-8cd2-693b43c568a2',
          name: 'Old chat',
          status: 'archived',
        },
      ],
    });
    const listConversationNavigation = vi.fn().mockResolvedValue({
      items: [
        {
          activity: 'chat',
          lastActivityAt: '2026-07-22T00:00:00.000Z',
          state: 'idle',
          thread: { ...activeLater, entryPath: 'conversation', visibility: 'workspace' },
        },
        {
          activity: 'chat',
          lastActivityAt: '2026-07-21T12:00:00.000Z',
          state: 'idle',
          thread: { ...createdFirst, entryPath: 'conversation', visibility: 'workspace' },
        },
      ],
    });
    renderApp(
      '/new',
      makeClient(
        { 'thread.list': listThreads },
        { 'conversation.navigation': listConversationNavigation }
      )
    );

    const recent = (await screen.findByText('Recent')).closest('section');
    expect(recent).not.toBeNull();
    expect(
      await within(recent!).findByRole('button', { name: 'Active later' })
    ).toBeInTheDocument();
    expect(
      within(recent!)
        .getAllByRole('button')
        .map((button) => button.textContent)
    ).toEqual(['Active later', 'Created first']);
    expect(within(recent!).queryByText('Private chat')).not.toBeInTheDocument();
    expect(within(recent!).queryByText('Old chat')).not.toBeInTheDocument();
    expect(listConversationNavigation).toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      limit: 50,
    });
  });

  it.each(['chat', 'it_00000000-0000-7a85-8cdd-896abe379ad8', 'goal'] as const)(
    'opens a Recent %s on its registered route with encoded owner identifiers',
    async (activity) => {
      const user = userEvent.setup();
      const workspaceId = 'ws/space ?#%';
      const thread = {
        ...THREAD,
        owner: { kind: 'workspace' as const, workspaceId },
        id: 'th_00000000-0000-77d5-84f0-993908e56e3f',
        name: 'Encoded conversation',
      };
      const getThread = vi.fn().mockResolvedValue(thread);
      const readGoal = vi
        .fn()
        .mockResolvedValue({ goal: null, cards: [], tasks: [], requests: [] });
      renderApp(
        '/new',
        makeClient(
          {
            'workspace.list': vi.fn().mockResolvedValue({
              items: [{ id: workspaceId, name: 'Encoded workspace', kind: 'general' }].map(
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
            }),
            'thread.read': getThread,
          },
          {
            'goal.read': readGoal,
            'conversation.navigation': vi.fn().mockResolvedValue({
              items: [{ thread, activity, state: 'idle', lastActivityAt: thread.updatedAt }],
            }),
          }
        )
      );
      const recent = (await screen.findByText('Recent')).closest('section')!;
      await user.click(await within(recent).findByRole('button', { name: thread.name }));

      if (activity === 'goal') {
        expect(await screen.findByRole('heading', { name: 'Create Goal' })).toBeInTheDocument();
        expect(readGoal).toHaveBeenCalledWith({ workspaceId, threadId: thread.id });
        expect(getThread).not.toHaveBeenCalled();
      } else {
        expect(await screen.findByRole('heading', { name: thread.name })).toBeInTheDocument();
        expect(getThread).toHaveBeenCalledWith({ workspaceId: workspaceId, threadId: thread.id });
        expect(screen.queryByRole('img', { name: 'Task' })).not.toBeInTheDocument();
        expect(readGoal).not.toHaveBeenCalled();
      }
    }
  );

  it('opens a Recent task on the conversation navigation task route', async () => {
    const user = userEvent.setup();
    const taskThread = {
      ...THREAD,
      id: 'th_00000000-0000-7f4d-8b32-425735d1e383',
      name: 'Worker task',
      preview: 'Worker task',
    };
    const chatThread = {
      ...THREAD,
      id: 'th_00000000-0000-7ac9-b5d3-7c03840e3fbd',
      name: 'Assistant chat',
      preview: 'Assistant chat',
    };
    const getThread = vi
      .fn()
      .mockImplementation(({ threadId }: { workspaceId: string; threadId: string }) =>
        Promise.resolve(
          threadId === 'th_00000000-0000-7f4d-8b32-425735d1e383' ? taskThread : chatThread
        )
      );
    const listConversationNavigation = vi.fn().mockResolvedValue({
      items: [
        {
          activity: 'task',
          lastActivityAt: '2026-07-22T00:00:00.000Z',
          state: 'idle',
          thread: { ...taskThread, entryPath: 'conversation', visibility: 'workspace' },
        },
        {
          activity: 'chat',
          lastActivityAt: '2026-07-21T12:00:00.000Z',
          state: 'idle',
          thread: { ...chatThread, entryPath: 'conversation', visibility: 'workspace' },
        },
      ],
    });
    renderApp(
      '/new',
      makeClient(
        { 'thread.read': getThread },
        { 'conversation.navigation': listConversationNavigation }
      )
    );

    const recent = (await screen.findByText('Recent')).closest('section');
    expect(recent).not.toBeNull();
    expect(await within(recent!).findByRole('button', { name: 'Worker task' })).toBeInTheDocument();
    expect(
      within(recent!)
        .getAllByRole('button')
        .map((button) => button.textContent)
    ).toEqual(['Worker task', 'Assistant chat']);

    await user.click(within(recent!).getByRole('button', { name: 'Worker task' }));
    expect(await screen.findByRole('heading', { name: 'Worker task' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Task' })).toBeInTheDocument();
    expect(getThread).toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      threadId: 'th_00000000-0000-7f4d-8b32-425735d1e383',
    });
  });

  it('creates a thread and opens it from the composer', async () => {
    const user = userEvent.setup();
    const createThread = vi
      .fn()
      .mockResolvedValue({ ...THREAD, id: 'th_00000000-0000-75c2-bada-0a01c17d153e' });
    const getThread = vi
      .fn()
      .mockResolvedValue({ ...THREAD, id: 'th_00000000-0000-75c2-bada-0a01c17d153e' });
    const startTurn = vi.fn();
    const submitConversation = vi.fn().mockResolvedValue(STARTER_CHAT_MODE_RESPONSE);
    const client = makeClient(
      { 'thread.create': createThread, 'thread.read': getThread, 'turn.start': startTurn },
      { 'conversation.submit': submitConversation }
    );
    renderApp('/new', client);
    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'Plan a launch');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() =>
      expect(createThread).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        name: 'Plan a launch',
        requestId: expect.any(String),
      })
    );
    await waitFor(() =>
      expect(submitConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          threadId: 'th_00000000-0000-75c2-bada-0a01c17d153e',
          ...{
            artifactRefs: [],
            input: 'Plan a launch',
            logicalModelId: 'default',
            requestId: expect.any(String),
            targetRef: 'internal-role:assistant',
          },
        })
      )
    );
    expect(createThread.mock.invocationCallOrder[0]).toBeLessThan(
      submitConversation.mock.invocationCallOrder[0] ?? 0
    );
    expect(startTurn).not.toHaveBeenCalled();
    // Navigated into the thread screen (its index toggle is present).
    expect(await screen.findByRole('heading', { level: 1, name: THREAD.name })).toBeInTheDocument();
    expect(getThread).toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      threadId: 'th_00000000-0000-75c2-bada-0a01c17d153e',
    });
    getThread.mockClear();
    await act(async () =>
      useWorkspaceStore.setState({ currentWorkspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' })
    );
    expect(getThread).not.toHaveBeenCalled();
  });

  it('opens a fresh Chat when the Workspace changes from a thread', async () => {
    const user = userEvent.setup();
    const listConversationNavigation = vi.fn().mockResolvedValue({ items: [] });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({}, { 'conversation.navigation': listConversationNavigation })
    );

    await screen.findByRole('heading', { name: 'Competitive teardown' });
    await switchWorkspace(user, 'Second workspace');

    expect(
      await screen.findByRole('heading', { name: 'What can we get done?' })
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(listConversationNavigation).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
        limit: 50,
      })
    );
  });

  it('fails closed when a canonical Thread route names an unavailable Workspace', async () => {
    const getThread = vi.fn();
    renderApp(
      '/w/ws_00000000-0000-7afd-8124-c249cdaf069a/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({ 'thread.read': getThread })
    );

    expect(await screen.findByText('Workspace unavailable')).toBeInTheDocument();
    expect(getThread).not.toHaveBeenCalled();
  });

  it('syncs the primary switcher to the canonical Thread route Workspace', async () => {
    const workspaceBThread = {
      ...THREAD,
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' },
      name: 'Workspace B thread',
      preview: 'Workspace B thread',
    };
    renderApp(
      '/w/ws_00000000-0000-7ec6-8e33-a3b1d758efc6/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({
        'thread.read': vi.fn().mockResolvedValue(workspaceBThread),
        'thread.list': vi.fn().mockImplementation(({ workspaceId }: { workspaceId: string }) =>
          Promise.resolve({
            items: [
              workspaceId === 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' ? workspaceBThread : THREAD,
            ],
          })
        ),
      })
    );

    expect(await screen.findByRole('heading', { name: 'Workspace B thread' })).toBeInTheDocument();
    await waitFor(() =>
      expect(useWorkspaceStore.getState().currentWorkspaceId).toBe(
        'ws_00000000-0000-7ec6-8e33-a3b1d758efc6'
      )
    );
    expect(screen.getByRole('button', { name: 'Second workspace' })).toBeInTheDocument();
  });

  it('keeps Chat starter on the persistent sidebar switcher', async () => {
    renderApp('/new', makeClient());
    expect(await workspaceSelectTrigger()).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Market research' })).toHaveLength(1);
  });

  it('keeps Thread on the persistent sidebar switcher', async () => {
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient()
    );
    expect(
      await screen.findByRole('heading', { name: 'Competitive teardown' })
    ).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Market research' })).toHaveLength(1);
  });

  it('does not preserve a compatibility Chat Thread route without a Workspace segment', async () => {
    renderApp('/chat/th_00000000-0000-70a0-9cde-4561f64881c6', makeClient());
    expect(await screen.findByText(/doesn't exist/i)).toBeInTheDocument();
  });

  it('opens the created Chat and exposes its running Turn before first submission settles', async () => {
    const user = userEvent.setup();
    const started = deferred<typeof STARTER_CHAT_MODE_RESPONSE>();
    const createdThread = {
      ...THREAD,
      id: 'th_00000000-0000-75c2-bada-0a01c17d153e',
      name: 'Pending first Chat',
    };
    const createThread = vi.fn().mockResolvedValue(createdThread);
    const getThread = vi.fn().mockResolvedValue(createdThread);
    const submitConversation = vi.fn().mockReturnValue(started.promise);
    const getThreadDashboard = vi.fn().mockResolvedValue({
      turns: [
        TurnSchema.parse({
          ...ACTIVE_TURN,
          id: 'tu_00000000-0000-7c3d-9396-86f77325ff24',
          threadId: createdThread.id,
        }),
      ],
    });
    renderApp(
      '/new',
      makeClient(
        { 'thread.create': createThread, 'thread.read': getThread },
        { 'thread.dashboard': getThreadDashboard, 'conversation.submit': submitConversation }
      )
    );

    try {
      await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'Story thread');
      await user.click(screen.getByRole('button', { name: 'Send message' }));
      await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));

      expect(await screen.findByRole('button', { name: 'Stop run' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: createdThread.name })).toBeInTheDocument();
      expect(getThread).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        threadId: createdThread.id,
      });
      expect(getThreadDashboard).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        threadId: createdThread.id,
      });
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Story thread');
      expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
      expect(createThread).toHaveBeenCalledTimes(1);
      expect(submitConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          threadId: createdThread.id,
          ...{ input: 'Story thread', targetRef: 'internal-role:assistant' },
        })
      );
    } finally {
      await act(async () => {
        started.resolve(STARTER_CHAT_MODE_RESPONSE);
        await started.promise;
      });
    }
  });

  it.each(['th_00000000-0000-7507-bcfa-25c593615d8d', 'th_00000000-0000-75c2-bada-0a01c17d153e'])(
    'follows the accepted receiving Workspace and Thread %s after a deferred first submit',
    async (receivingThreadId) => {
      const user = userEvent.setup();
      const started = deferred<typeof STARTER_CHAT_MODE_RESPONSE>();
      // The listed origin is the caller's private Assistant Timeline.
      const origin = {
        ...THREAD,
        id: 'th_00000000-0000-75c2-bada-0a01c17d153e',
        name: 'Origin Chat',
        visibility: 'private' as const,
      };
      const destination = {
        ...THREAD,
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' },
        id: receivingThreadId,
        name: 'Receiving Task',
      };
      const getThread = vi
        .fn()
        .mockImplementation(({ workspaceId }: { workspaceId: string; threadId?: string }) =>
          Promise.resolve(
            workspaceId === 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' ? destination : origin
          )
        );
      const createThread = vi.fn().mockResolvedValue(origin);
      const submitConversation = vi.fn().mockReturnValue(started.promise);
      renderApp(
        '/new',
        makeClient(
          {
            'thread.create': createThread,
            'thread.read': getThread,
            'thread.list': vi.fn().mockImplementation(({ workspaceId }: { workspaceId: string }) =>
              Promise.resolve({
                items: [
                  workspaceId === 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' ? destination : origin,
                ],
              })
            ),
          },
          { 'conversation.submit': submitConversation }
        )
      );
      await user.type(
        await screen.findByRole('textbox', { name: 'Message' }),
        'Hand off this work'
      );
      await user.click(screen.getByRole('button', { name: 'Send message' }));
      await act(async () => {
        started.resolve({
          ...STARTER_CHAT_MODE_RESPONSE,
          receivingWorkspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
          receivingThreadId,
        });
        await started.promise;
      });
      // The origin is the Timeline Core's opener returned, not a navigation row.
      expect(createThread).toHaveBeenCalledTimes(1);
      expect(submitConversation).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: origin.id, input: 'Hand off this work' })
      );
      expect(await screen.findByRole('heading', { name: 'Receiving Task' })).toBeInTheDocument();
      expect(getThread).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
        threadId: receivingThreadId,
      });
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('');
      expect(submitConversation).toHaveBeenCalledTimes(1);
      // Revisiting the origin is a history read, not another handoff request.
      await switchToThread(user, 'Second workspace', 'Market research', 'Origin Chat');
      expect(await screen.findByRole('heading', { name: 'Origin Chat' })).toBeInTheDocument();
      expect(submitConversation).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps a late first-submit handoff and draft out of another Workspace with a colliding Thread id', async () => {
    const user = userEvent.setup();
    const started = deferred<typeof STARTER_CHAT_MODE_RESPONSE>();
    const origin = {
      ...THREAD,
      id: 'th_00000000-0000-75c2-bada-0a01c17d153e',
      name: 'Origin Chat',
    };
    const other = {
      ...origin,
      owner: {
        kind: 'workspace' as const,
        workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
      },
      name: 'Other Chat',
    };
    const getThread = vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string; threadId?: string }) =>
        Promise.resolve(workspaceId === 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' ? other : origin)
      );
    const submitConversation = vi.fn().mockReturnValue(started.promise);
    renderApp(
      '/new',
      makeClient(
        {
          'thread.create': vi.fn().mockResolvedValue(origin),
          'thread.read': getThread,
          'thread.list': vi.fn().mockImplementation(({ workspaceId }: { workspaceId: string }) =>
            Promise.resolve({
              items: [workspaceId === 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' ? other : origin],
            })
          ),
        },
        { 'conversation.submit': submitConversation }
      )
    );
    await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'Original draft');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await switchToThread(user, 'Market research', 'Second workspace', 'Other Chat');
    expect(await screen.findByRole('heading', { name: 'Other Chat' })).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Unsent other draft');
    await act(async () => {
      started.resolve({
        ...STARTER_CHAT_MODE_RESPONSE,
        receivingThreadId: 'th_00000000-0000-7507-bcfa-25c593615d8d',
      });
      await started.promise;
    });
    expect(screen.getByRole('heading', { name: 'Other Chat' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Unsent other draft');
    expect(getThread).not.toHaveBeenCalledWith(
      'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      'th_00000000-0000-7507-bcfa-25c593615d8d'
    );
    expect(submitConversation).toHaveBeenCalledTimes(1);
  });

  it('names the administrator route when New uses a listed private Assistant', async () => {
    const user = userEvent.setup();
    const privateAssistant = {
      ...THREAD,
      id: 'th_00000000-0000-75c2-bada-0a01c17d153e',
      name: 'Assistant',
      entryPath: 'conversation' as const,
      visibility: 'private' as const,
      privateOwnerUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
    };
    const createThread = vi.fn().mockResolvedValue(privateAssistant);
    const submitConversation = vi
      .fn()
      .mockRejectedValue(
        await coreFailure(
          403,
          'context_permission_denied',
          'Conversation context permission is unavailable.'
        )
      );
    const client = makeClient(
      {
        'thread.create': createThread,
        'thread.list': vi.fn().mockResolvedValue({ items: [privateAssistant] }),
        'thread.read': vi.fn().mockResolvedValue(privateAssistant),
      },
      { 'conversation.submit': submitConversation }
    );
    renderApp('/new', client);
    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'First private reply');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    expect(
      await screen.findByText(
        "The Policy of this server doesn't let OpenKit answer in this conversation. Sending the message again won't help. An administrator can change the Policy in Settings, Administration."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText("Couldn't send that message. Try again.")).not.toBeInTheDocument();
    expect(
      screen.queryByText('Conversation context permission is unavailable.')
    ).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('First private reply');

    const submitted = structuredClone(submitConversation.mock.calls[0]!);
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(submitted[0].requestId).toEqual(expect.any(String));
    expect(submitConversation.mock.calls[1]).toEqual([
      { ...submitted[0], requestId: expect.any(String) },
    ]);
    expect(submitConversation.mock.calls[1]?.[0].requestId).not.toBe(submitted[0].requestId);
  });

  it('retains the first draft and exact request in the created Thread after a lost reply', async () => {
    const user = userEvent.setup();
    const createThread = vi
      .fn()
      .mockResolvedValue({ ...THREAD, id: 'th_00000000-0000-75c2-bada-0a01c17d153e' });
    const startTurn = vi.fn();
    const submitConversation = vi.fn().mockRejectedValue(new TypeError('Connection lost'));
    const client = makeClient(
      {
        'thread.create': createThread,
        'turn.start': startTurn,
        'thread.read': vi
          .fn()
          .mockResolvedValue({ ...THREAD, id: 'th_00000000-0000-75c2-bada-0a01c17d153e' }),
      },
      { 'conversation.submit': submitConversation }
    );
    renderApp('/new', client);
    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'Story thread');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await screen.findByRole('heading', { level: 1, name: THREAD.name });
    expect(await screen.findByText(unknownOutcome.message)).toBeInTheDocument();
    await waitFor(() =>
      expect(submitConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          threadId: 'th_00000000-0000-75c2-bada-0a01c17d153e',
          ...{
            input: 'Story thread',
            targetRef: 'internal-role:assistant',
          },
        })
      )
    );
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Story thread');
    expect(submitConversation).toHaveBeenCalledTimes(1);
    const original = structuredClone(submitConversation.mock.calls[0]);
    expect(original[0].requestId).toEqual(expect.any(String));
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeDisabled();
    await repeatChange(user);
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
    expect(submitConversation.mock.calls[1]).toEqual(original);
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(startTurn).not.toHaveBeenCalled();
  });

  // A-web-late-answer-P3
  describe('a first message that its new conversation shows', () => {
    const thread = { ...THREAD, id: 'th_00000000-0000-75c2-bada-0a01c17d153e' };
    const message = () => screen.getByRole('textbox', { name: 'Message' });
    const send = () => screen.getByRole('button', { name: 'Send message' });
    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

    async function openWith(user: ReturnType<typeof userEvent.setup>, submit: unknown) {
      renderApp(
        '/new',
        makeClient(
          {
            'thread.create': vi.fn().mockResolvedValue(thread),
            'thread.read': vi.fn().mockResolvedValue(thread),
          },
          { 'conversation.submit': submit }
        ),
        undefined,
        undefined,
        <OpenStarter />
      );
      await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'Story thread');
      const bytes = new Uint8Array([1, 2, 3]);
      const file = new File([bytes], 'story.bin', { type: 'application/octet-stream' });
      Object.defineProperty(file, 'slice', {
        value: () => ({ arrayBuffer: async () => bytes.buffer.slice(0) }),
      });
      await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
      await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, file);
      await user.keyboard('{Escape}');
      await waitFor(() => expect(send()).toBeEnabled());
    }

    async function change(user: ReturnType<typeof userEvent.setup>, edit: string) {
      if (edit === 'one edit') await user.type(message(), ' again');
      if (edit === 'the same text typed again') {
        await user.clear(message());
        await user.type(message(), 'Story thread');
      }
    }

    it.each(['an answer in time', 'nothing', 'one edit', 'the same text typed again'])(
      'is used up there by its own success, and stays after an edit (%s)',
      async (edit) => {
        const user = userEvent.setup();
        const answer = deferred<unknown>();
        const submit = vi.fn().mockReturnValue(answer.promise);
        await openWith(user, submit);
        const passDeadline = holdDeadline();
        await user.click(send());
        await screen.findByRole('heading', { level: 1, name: THREAD.name });
        await waitFor(() => expect(submit).toHaveBeenCalledOnce());
        expect(message()).toHaveValue('Story thread');
        expect(screen.getByText('story.bin')).toBeVisible();
        if (edit !== 'an answer in time') {
          await passDeadline();
          await backToDraft(user);
        }
        await change(user, edit);
        await act(async () => answer.resolve(STARTER_CHAT_MODE_RESPONSE));
        await settle();
        const kept = edit === 'one edit' || edit === 'the same text typed again';
        expect(message()).toHaveValue(
          edit === 'one edit' ? 'Story thread again' : kept ? 'Story thread' : ''
        );
        expect(screen.queryAllByText('story.bin')).toHaveLength(kept ? 1 : 0);
        expect(submit).toHaveBeenCalledOnce();
      }
    );

    it.each(['nothing', 'one edit', 'the same text typed again'])(
      'leaves the start page when the conversation sends it after a refusal, and stays there after an edit (%s)',
      async (edit) => {
        const user = userEvent.setup();
        const submit = vi
          .fn()
          .mockRejectedValueOnce(await coreFailure(409, 'agent_work_paused', 'Work is paused.'))
          .mockResolvedValue(STARTER_CHAT_MODE_RESPONSE);
        await openWith(user, submit);
        await user.click(send());
        await screen.findByRole('heading', { level: 1, name: THREAD.name });
        await waitFor(() => expect(submit).toHaveBeenCalledOnce());
        await waitFor(() => expect(message()).toBeEnabled());
        expect(message()).toHaveValue('Story thread');
        expect(screen.getByText('story.bin')).toBeVisible();
        await change(user, edit);
        await user.click(send());
        await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
        expect(submit.mock.calls[1]![0].requestId).not.toBe(submit.mock.calls[0]![0].requestId);
        await waitFor(() => expect(message()).toHaveValue(''));
        expect(screen.queryByText('story.bin')).toBeNull();
        await user.click(screen.getByRole('button', { name: 'Open the starter' }));
        await screen.findByRole('heading', { name: 'What can we get done?' });
        await settle();
        expect(message()).toHaveValue(edit === 'nothing' ? '' : 'Story thread');
        expect(screen.queryAllByText('story.bin')).toHaveLength(edit === 'nothing' ? 0 : 1);
        expect(submit).toHaveBeenCalledTimes(2);
      }
    );
  });

  it('keeps the Thread list and the second send usable when the first message arrives late', async () => {
    const user = userEvent.setup();
    const first = deferred<typeof CHAT_MODE_RESPONSE>();
    const second = deferred<typeof CHAT_MODE_RESPONSE>();
    const submit = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValue(CHAT_MODE_RESPONSE);
    renderApp(
      `/w/${THREAD.owner.workspaceId}/t/${THREAD.id}`,
      makeClient(
        { 'thread.list': vi.fn().mockResolvedValue({ items: [THREAD] }) },
        { 'conversation.submit': submit }
      ),
      undefined,
      threadRouteState('task')
    );
    const workspace = await workspaceSelectTrigger();
    if (workspace.getAttribute('aria-expanded') !== 'true') await user.click(workspace);
    const send = () => screen.getByRole('button', { name: 'Send message' });
    await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'Same message');
    await waitFor(() => expect(send()).toBeEnabled());
    await pressPastDeadline(send());
    await backToDraft(user);
    const expireSecond = holdDeadline();
    await user.click(send());
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    const again = submit.mock.calls[1]![0];
    expect(again.requestId).not.toBe(submit.mock.calls[0]![0].requestId);
    expect(again).toEqual({ ...submit.mock.calls[0]![0], requestId: again.requestId });

    await act(async () => first.resolve(CHAT_MODE_RESPONSE));
    expect(await screen.findByText(/Waiting for response/)).toBeInTheDocument();
    expect(screen.getByText('Sending')).toBeVisible();
    await expireSecond();
    expect(await screen.findByText(unknownOutcome.message)).toBeVisible();
    await repeatChange(user);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(3));
    expect(submit.mock.calls[2]![0]).toEqual(again);
    await waitFor(() => expect(screen.queryByText(unknownOutcome.message)).toBeNull());
  });

  // A-web-late-answer-D1
  it.each([
    'another text and a file',
    'the same text typed again',
    'the undo of a discarded draft',
    'the sent text untouched',
    'the change not left',
  ])(
    'keeps only what the person wrote after the press when a message arrives late (%s)',
    async (kept) => {
      const user = userEvent.setup();
      const late = deferred<unknown>();
      const submit = vi
        .fn()
        .mockReturnValueOnce(late.promise)
        .mockReturnValue(new Promise(() => {}));
      const path = `/w/${THREAD.owner.workspaceId}/t/${THREAD.id}`;
      renderApp(
        path,
        makeClient({}, { 'conversation.submit': submit }),
        undefined,
        threadRouteState('task'),
        <ShownLocation />
      );
      const message = () => screen.getByRole('textbox', { name: 'Message' });
      const send = () => screen.getByRole('button', { name: 'Send message' });
      const menu = () => screen.getByRole('button', { name: 'Add artifact or upload attachment' });
      await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'First message');
      await waitFor(() => expect(send()).toBeEnabled());
      await pressPastDeadline(send());
      await screen.findByText(unknownOutcome.message);
      if (kept !== 'the change not left') await backToDraft(user);
      if (kept === 'another text and a file') {
        await user.clear(message());
        await user.type(message(), 'Second message');
        await user.click(menu());
        await user.upload(
          document.querySelector('input[type="file"]') as HTMLInputElement,
          new File(['notes'], 'second.txt', { type: 'text/plain' })
        );
      }
      if (kept === 'the same text typed again') {
        await user.clear(message());
        await user.type(message(), 'First message');
      }
      if (kept === 'the undo of a discarded draft') {
        await user.click(menu());
        await user.click(screen.getByRole('button', { name: 'Discard draft' }));
      }

      await act(async () =>
        late.resolve({
          ...CHAT_MODE_RESPONSE,
          receivingThreadId: 'th_00000000-0000-75c2-bada-0a01c17d153e',
        })
      );
      await waitFor(() => expect(screen.queryByText(unknownOutcome.message)).toBeNull());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(screen.getByTestId('shown-location')).toHaveTextContent(path);
      if (kept === 'the undo of a discarded draft')
        await user.click(screen.getByRole('button', { name: 'Undo' }));
      expect(message()).toHaveValue(
        kept === 'another text and a file'
          ? 'Second message'
          : kept === 'the sent text untouched' || kept === 'the change not left'
            ? ''
            : 'First message'
      );
      if (kept === 'another text and a file')
        expect(screen.getByRole('button', { name: 'Remove file second.txt' })).toBeEnabled();
      expect(submit).toHaveBeenCalledTimes(1);
    }
  );

  // A-web-late-answer-D8
  it('warns before Leave it that another press could create a second conversation', async () => {
    renderApp(
      '/new',
      makeClient({ 'thread.create': vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) })
    );
    const user = userEvent.setup();
    await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'Plan the launch');
    const send = screen.getByRole('button', { name: 'Send message' });
    await waitFor(() => expect(send).toBeEnabled());
    await user.click(send);
    expect(await screen.findByRole('button', { name: leaveLabel })).toBeEnabled();
    expect(
      screen.getByText('If the first request arrives, another press could create two.')
    ).toBeVisible();
  });

  // A-web-late-answer-D2
  it.each(['the wait ended', 'Leave it', 'another page'])(
    'does not send the first message by itself when its conversation is created after %s',
    async (when) => {
      const user = userEvent.setup();
      const late = deferred<typeof THREAD>();
      const create = vi.fn().mockReturnValue(late.promise);
      const submit = vi.fn().mockReturnValue(new Promise(() => {}));
      renderApp(
        '/new',
        makeClient({ 'thread.create': create }, { 'conversation.submit': submit }),
        undefined,
        undefined,
        <>
          <ShownLocation />
          <OpenChatRoute path="/needs-you" />
          <OpenStarter />
        </>
      );
      const send = () => screen.getByRole('button', { name: 'Send message' });
      await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'Plan the launch');
      await waitFor(() => expect(send()).toBeEnabled());
      if (when === 'another page') {
        await user.click(send());
        await waitFor(() => expect(create).toHaveBeenCalledOnce());
        await user.click(screen.getByRole('button', { name: 'Open the other thread' }));
        expect(screen.getByTestId('shown-location')).toHaveTextContent('/needs-you');
      } else {
        await pressPastDeadline(send());
        await screen.findByText(/^We don't know if the chat was created/);
        if (when === 'Leave it') await leaveChange(user);
      }
      const place = screen.getByTestId('shown-location').textContent;
      await act(async () =>
        late.resolve({ ...THREAD, id: 'th_00000000-0000-75c2-bada-0a01c17d153e' })
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(submit).not.toHaveBeenCalled();
      expect(screen.getByTestId('shown-location').textContent).toBe(place);

      if (when === 'another page')
        await user.click(screen.getByRole('button', { name: 'Open the starter' }));
      expect(await screen.findByText(/conversation was created/i)).toBeVisible();
      expect(screen.getByText(/message was not sent/i)).toBeVisible();
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Plan the launch');
      expect(create).toHaveBeenCalledOnce();
    }
  );

  // A-web-late-answer-D2
  it('neither sends nor opens anything when a conversation is created after the switch to another Workspace', async () => {
    const user = userEvent.setup();
    const pressedIn = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
    const switchedTo = 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6';
    const threadId = 'th_00000000-0000-75c2-bada-0a01c17d153e';
    const created = deferred<typeof THREAD>();
    const createThread = vi.fn().mockReturnValue(created.promise);
    const getThread = vi.fn();
    const saved: (typeof THREAD)[] = [];
    const listThreads = vi.fn(async (input: { workspaceId: string }) => ({
      items: input.workspaceId === pressedIn ? [...saved] : [],
    }));
    const submitConversation = vi.fn().mockReturnValue(new Promise(() => {}));
    const client = makeClient(
      { 'thread.create': createThread, 'thread.read': getThread, 'thread.list': listThreads },
      { 'conversation.submit': submitConversation }
    );
    const queryClient = renderApp(
      '/new',
      client,
      undefined,
      undefined,
      <ListedConversations workspaceId={pressedIn} />
    );
    const switchWorkspace = (currentWorkspaceId: string) =>
      act(async () => useWorkspaceStore.setState({ currentWorkspaceId }));

    await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'Plan for A');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(createThread).toHaveBeenCalledTimes(1));
    await switchWorkspace(switchedTo);
    saved.push({ ...THREAD, id: threadId });
    await act(async () => created.resolve({ ...THREAD, id: threadId }));
    await waitFor(() =>
      expect(screen.getByTestId('listed-conversations')).toHaveTextContent(threadId)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(submitConversation).not.toHaveBeenCalled();
    expect(getThread).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(chatKeys.thread(switchedTo, threadId))).toBeUndefined();
    expect(screen.getByRole('heading', { name: 'What can we get done?' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('');

    await switchWorkspace(pressedIn);
    expect(await screen.findByText(/conversation was created/i)).toBeVisible();
    expect(screen.getByText(/message was not sent/i)).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Plan for A');
    expect(submitConversation).not.toHaveBeenCalled();
    expect(createThread).toHaveBeenCalledTimes(1);
  });

  it('disables the composer with a reason when the runtime is unreachable', async () => {
    const client = makeClient({ meta: vi.fn().mockRejectedValue(new Error('down')) });
    renderApp('/new', client);
    // useConnection retries once, so disconnection settles after ~1s.
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeDisabled(), {
      timeout: 3000,
    });
  });
});

describe('chat thread (boards 02/03)', () => {
  it('renders the item stream: messages and an inline approval card', async () => {
    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
      },
      {
        'thread.dashboard': vi.fn().mockResolvedValue({
          pendingRequests: [
            {
              requestId: 'ap1',
              canRespond: true,
              approvalEffect: {
                status: 'available',
                summary: 'Summary: Approval',
                detail: '{"effect":{"amount":5}}',
              },
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
          turns: [APPROVAL_TURN],
        }),
      }
    );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );
    expect(
      await screen.findByRole('heading', { name: 'Competitive teardown' })
    ).toBeInTheDocument();
    expect(await screen.findByText('Draft a competitive teardown.')).toBeInTheDocument();
    expect(screen.getByText('On it — gathering the details.')).toBeInTheDocument();
    expect(screen.getByText('Approve $5 spend')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
  });

  it('hides grant for unavailable exact detail while retaining authorized denial and withdrawal', async () => {
    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
        'pending-request.withdraw': vi.fn().mockResolvedValue({}),
        'attention.list': pendingActions('approval'),
      },
      {
        'thread.dashboard': vi.fn().mockResolvedValue({
          turns: [APPROVAL_TURN],
          pendingRequests: [
            {
              requestId: 'ap1',
              state: 'pending',
              canRespond: true,
              approvalEffect: {
                status: 'unavailable',
                reason: 'Complete detail exceeds the limit.',
              },
            },
          ],
        }),
      }
    );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );
    expect(
      await screen.findByText(/Exact effect unavailable; approval disabled/)
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Withdraw' }));
    expect(client.operations['pending-request.withdraw']).toHaveBeenCalledWith(
      expect.objectContaining({
        pendingRequestId: 'ap1',
        ...{
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
        },
      })
    );
  });

  it('responds to an inline approval', async () => {
    const user = userEvent.setup();
    const respondApproval = vi.fn().mockResolvedValue({});
    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
        'approval.respond': respondApproval,
      },
      {
        'thread.dashboard': vi.fn().mockResolvedValue({
          pendingRequests: [
            {
              requestId: 'ap1',
              canRespond: true,
              approvalEffect: {
                status: 'available',
                summary: 'Summary: Approval',
                detail: '{"effect":{"amount":5}}',
              },
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
          turns: [APPROVAL_TURN],
        }),
      }
    );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(respondApproval).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('button', { name: 'Confirm approval' }));
    expect(respondApproval).toHaveBeenCalledWith({
      approvalRequestId: 'ap1',
      ...{
        workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
        turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
        decision: 'granted',
        requestId: expect.any(String),
      },
    });
  });

  it('explains a closed approval and never offers another decision', async () => {
    const decision = ItemSchema.parse({
      id: 'it_00000000-0000-7858-8a3b-5f4791bf9c4a',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
      turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
      type: 'approval-decision',
      status: 'completed',
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      causationId: 'it_00000000-0000-7570-9913-dd37f2bda2fe',
      approvalRequestId: 'ap1',
      decision: 'denied',
      decidedAt: '2026-07-21T00:00:03.000Z',
      createdAt: '2026-07-21T00:00:03.000Z',
      completedAt: '2026-07-21T00:00:03.000Z',
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({
        'thread.items': vi
          .fn()
          .mockResolvedValue({ items: [...ITEMS, decision], nextCursor: null }),
      })
    );
    expect(await screen.findByText('Denied. This approval is closed.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  const approvedThread =
    '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6';

  it.each([
    ['ran', 'completed', 'The approved call ran.'],
    ['failed', 'failed', 'The approved call failed.'],
    ['is not known', 'failed', 'It is not known whether the approved call took effect.'],
  ])(
    'tells beside the request and beside the decision that the end of an approved call %s',
    async (_name, status, end) => {
      // Core writes both Items on a later run, after the call ended.
      const later = {
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
        threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
        turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215f',
        causationId: 'it_00000000-0000-7570-9913-dd37f2bda2fe',
        createdAt: '2026-07-21T00:00:03.000Z',
        completedAt: '2026-07-21T00:00:03.000Z',
      };
      const decision = ItemSchema.parse({
        ...later,
        id: 'it_00000000-0000-7858-8a3b-5f4791bf9c4a',
        type: 'approval-decision',
        status: 'completed',
        actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        approvalRequestId: 'ap1',
        decision: 'granted',
        decidedAt: '2026-07-21T00:00:03.000Z',
      });
      const call = ItemSchema.parse({
        ...later,
        id: 'it_00000000-0000-7858-8a3b-5f4791bf9c4b',
        type: 'tool-call',
        status,
        tool: 'action_call',
        server: 'openkit-generative',
        arguments: null,
        result: status === 'completed' ? end : null,
        error: status === 'completed' ? null : end,
        durationMs: null,
      });
      renderApp(
        approvedThread,
        makeClient({
          'thread.items': vi
            .fn()
            .mockResolvedValue({ items: [...ITEMS, decision, call], nextCursor: null }),
        })
      );
      expect(await screen.findByText(`Approved. ${end}`)).toBeInTheDocument();
      expect(screen.getByText(`Result: ${end}`)).toBeInTheDocument();
    }
  );

  it.each([
    ['approved-executed', 'Approved. The approved call ran.'],
    ['execution-error', 'Approved. The approved call failed.'],
    ['outcome-unknown', 'Approved. It is not known whether the approved call took effect.'],
    [null, 'This request is resolved.'],
  ])(
    'tells the end %s of an approved call while its run still goes on',
    async (disposition, words) => {
      renderApp(
        approvedThread,
        makeClient(
          { 'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }) },
          {
            'thread.dashboard': vi.fn().mockResolvedValue({
              turns: [APPROVAL_TURN],
              pendingRequests: [
                {
                  requestId: 'ap1',
                  canRespond: false,
                  state: 'resolved',
                  resolution: 'granted',
                  ending: null,
                  disposition,
                },
              ],
            }),
          }
        )
      );
      expect(await screen.findByText(words)).toBeInTheDocument();
    }
  );

  it('a decision without an answer can be left after its row is gone', async () => {
    advanceAccountGeneration();
    const user = userEvent.setup();
    const answer = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    const open = pendingActions('question');
    const items = vi.fn(async () => ({
      items: answer.mock.calls.length ? [] : USER_INPUT_ITEMS,
      nextCursor: null,
    }));
    const dashboard = vi.fn(async () => ({
      turns: [APPROVAL_TURN],
      pendingRequests: answer.mock.calls.length
        ? []
        : [
            {
              requestId: 'uir1',
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
    }));
    const client = makeClient(
      {
        'thread.items': items,
        'question.answer': answer,
        'attention.list': async () => (answer.mock.calls.length ? { items: [] } : open()),
      },
      { 'thread.dashboard': dashboard }
    );
    const queryClient = renderApp(`/w/${THREAD.owner.workspaceId}/t/${THREAD.id}`, client);
    await user.type(await screen.findByRole('textbox', { name: 'Audience' }), 'Operators');
    await user.click(screen.getByRole('radio', { name: 'Concise' }));
    const reads = dashboard.mock.calls.length;
    const pages = items.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Submit answers' }));
    await screen.findByText(unknownOutcome.answers);
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await waitFor(() => {
      expect(dashboard.mock.calls.length).toBeGreaterThan(reads);
      expect(items.mock.calls.length).toBeGreaterThan(pages);
      expect(screen.queryByRole('textbox', { name: 'Audience' })).toBeNull();
    });
    expect(await screen.findByText(unknownOutcome.answers)).toBeVisible();
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    expect(screen.queryByText(/Answers submitted|Decision recorded/i)).toBeNull();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
    await leaveChange(user);
    expect(screen.queryByText(unknownOutcome.answers)).toBeNull();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
    expect(answer).toHaveBeenCalledOnce();
  });

  it('keeps an unanswered approval actionable after its raising Turn ends', async () => {
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        { 'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }) },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            pendingRequests: [
              {
                requestId: 'ap1',
                canRespond: true,
                approvalEffect: {
                  status: 'available',
                  summary: 'Summary: Approval',
                  detail: '{"effect":{"amount":5}}',
                },
                state: 'pending',
                resolution: null,
                ending: null,
                disposition: null,
              },
            ],
            turns: [COMPLETED_TURN],
          }),
        }
      )
    );
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeEnabled();
  });

  it('tells why an approval ended with its Turn and hides decision controls', async () => {
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        { 'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }) },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            pendingRequests: [
              {
                requestId: 'ap1',
                canRespond: false,
                state: 'ended',
                resolution: 'denied',
                ending: 'invalidated',
                invalidatingEvent: 'turn_ended',
                disposition: 'denied-not-executed',
              },
            ],
            turns: [COMPLETED_TURN],
          }),
        }
      )
    );
    expect(await screen.findByText('This request ended with its Turn.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Withdraw' })).not.toBeInTheDocument();
  });

  it('shows why an ended approval ended from its published status Item on a later run', async () => {
    const ending = ItemSchema.parse({
      id: 'it_00000000-0000-7999-a3e2-be317d999ead',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
      turnId: 'tu_00000000-0000-7e19-a9ee-94030e5f5d04',
      type: 'status',
      level: 'info',
      status: 'completed',
      causationId: ITEMS[2].id,
      title: 'Request ended',
      summary:
        'Approve $5 spend: Its Turn ended before it was answered. Ended by system system:turn-ending at 2026-07-21T00:00:05.000Z.',
      createdAt: '2026-07-21T00:00:06.000Z',
      completedAt: '2026-07-21T00:00:06.000Z',
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        {
          'thread.items': vi
            .fn()
            .mockResolvedValue({ items: [...ITEMS, ending], nextCursor: null }),
        },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            pendingRequests: [],
            turns: [{ ...COMPLETED_TURN, id: 'tu_00000000-0000-7e19-a9ee-94030e5f5d04' }],
          }),
        }
      )
    );
    expect(await screen.findAllByText(/Its Turn ended before it was answered\./)).not.toHaveLength(
      0
    );
    expect(screen.queryByText(/Request status is unavailable/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
  });

  it('shows pending approval and retries a failed decision with the same request identity', async () => {
    const pending = deferred<unknown>();
    const respondApproval = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({});
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
          'approval.respond': respondApproval,
        },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            pendingRequests: [
              {
                requestId: 'ap1',
                canRespond: true,
                approvalEffect: {
                  status: 'available',
                  summary: 'Summary: Approval',
                  detail: '{"effect":{"amount":5}}',
                },
                state: 'pending',
                resolution: null,
                ending: null,
                disposition: null,
              },
            ],
            turns: [APPROVAL_TURN],
          }),
        }
      )
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(respondApproval).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm approval' }));
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(screen.getByText('Approving…')).toBeInTheDocument();
    const first = structuredClone(respondApproval.mock.calls[0]);
    pending.reject(new TypeError('Response lost'));
    expect(await screen.findByText(unknownOutcome.approval)).toBeVisible();
    await repeatChange(userEvent);
    await waitFor(() => expect(respondApproval).toHaveBeenCalledTimes(2));
    expect(respondApproval.mock.calls[0]?.[0].requestId).toEqual(expect.any(String));
    expect(respondApproval.mock.calls[1]).toEqual(first);
  });

  it('waits for authoritative task status before exposing approval actions', async () => {
    const dashboard = deferred<Pick<ThreadDashboardResponse, 'turns' | 'pendingRequests'>>();
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        { 'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }) },
        { 'thread.dashboard': vi.fn().mockReturnValue(dashboard.promise) }
      )
    );
    expect(await screen.findByText('Checking approval status…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    await act(async () =>
      dashboard.resolve({
        pendingRequests: [
          {
            requestId: 'ap1',
            canRespond: true,
            approvalEffect: {
              status: 'available',
              summary: 'Summary: Approval',
              detail: '{"effect":{"amount":5}}',
            },
            state: 'pending',
            resolution: null,
            ending: null,
            disposition: null,
          },
        ],
        turns: [COMPLETED_TURN],
      })
    );
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeEnabled();
  });

  it('keeps an undecided approval decidable while its raising Turn is still running', async () => {
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
          subscribeTurnEvents: vi.fn().mockReturnValue({
            [Symbol.asyncIterator]() {
              return { next: () => new Promise(() => {}) };
            },
          }),
        },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            pendingRequests: [
              {
                requestId: 'ap1',
                canRespond: true,
                approvalEffect: {
                  status: 'available',
                  summary: 'Summary: Approval',
                  detail: '{"effect":{"amount":5}}',
                },
                state: 'pending',
                resolution: null,
                ending: null,
                disposition: null,
              },
            ],
            turns: [ACTIVE_TURN],
          }),
        }
      )
    );
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeEnabled();
  });

  it('keeps an undecided approval available when another approval on the Turn is already decided', async () => {
    const turn = TurnSchema.parse({
      ...APPROVAL_TURN,
      items: ItemSchema.array().parse([
        ...ITEMS,
        {
          id: 'it_00000000-0000-78b1-834e-a8dc49f35819',
          owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
          threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
          turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
          type: 'approval-decision',
          status: 'completed',
          actor: { kind: 'user', id: 'usr_00000000-0000-7a12-a95f-975ecdd21953' },
          causationId: 'req_other',
          approvalRequestId: 'another-approval',
          decision: 'denied',
          decidedAt: '2026-07-21T00:00:03.000Z',
          createdAt: '2026-07-21T00:00:03.000Z',
          completedAt: '2026-07-21T00:00:03.000Z',
        },
      ]),
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        { 'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }) },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            pendingRequests: [
              {
                requestId: 'ap1',
                canRespond: true,
                approvalEffect: {
                  status: 'available',
                  summary: 'Summary: Approval',
                  detail: '{"effect":{"amount":5}}',
                },
                state: 'pending',
                resolution: null,
                ending: null,
                disposition: null,
              },
            ],
            turns: [turn],
          }),
        }
      )
    );
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeEnabled();
  });

  it('keeps a resolved approval request and decision legible without response controls', async () => {
    const resolvedItems = ItemSchema.array().parse([
      ...ITEMS,
      {
        id: 'it_00000000-0000-7db6-8b5a-6d048ddcb778',
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
        threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
        turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
        type: 'approval-decision',
        status: 'completed',
        actor: { kind: 'user', id: 'usr_00000000-0000-7a12-a95f-975ecdd21953' },
        causationId: 'req_approval',
        approvalRequestId: 'ap1',
        decision: 'granted',
        decidedAt: '2026-07-21T00:00:03.000Z',
        createdAt: '2026-07-21T00:00:03.000Z',
        completedAt: '2026-07-21T00:00:03.000Z',
      },
    ]);
    const client = makeClient({
      'thread.items': vi.fn().mockResolvedValue({ items: resolvedItems, nextCursor: null }),
    });

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    expect(await screen.findByText('Approve $5 spend')).toBeInTheDocument();
    expect(screen.getByText('Approved')).toBeInTheDocument();
    expect(screen.getByText('by usr_00000000-0000-7a12-a95f-975ecdd21953')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
  });

  it('renders every non-secret Gate question and submits one complete answer map', async () => {
    const user = userEvent.setup();
    const answerUserInput = vi.fn().mockResolvedValue({
      requestId: 'uir1',
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
      state: 'resolved',
      resolution: 'answered',
      ending: null,
    });
    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: USER_INPUT_ITEMS, nextCursor: null }),
        'question.answer': answerUserInput,
        'attention.list': pendingActions('question'),
      },
      {
        'thread.dashboard': vi.fn().mockResolvedValue({
          pendingRequests: [
            {
              requestId: 'uir1',
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
          viewerUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
          turns: [
            {
              ...APPROVAL_TURN,
              items: USER_INPUT_ITEMS,
            },
          ],
        }),
      }
    );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    expect(await screen.findByRole('status', { name: 'Needs your input' })).toBeInTheDocument();
    await user.type(await screen.findByRole('textbox', { name: 'Audience' }), 'Operators');
    await user.click(screen.getByRole('radio', { name: 'Concise' }));
    await user.click(screen.getByRole('button', { name: 'Submit answers' }));

    await waitFor(() =>
      expect(answerUserInput).toHaveBeenCalledWith(
        expect.objectContaining({
          userInputRequestId: 'uir1',
          ...{
            workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
            threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
            answers: { audience: ['Operators'], tone: ['Concise'] },
            requestId: expect.any(String),
          },
        })
      )
    );
  });

  it('keeps option choices and submits one free-form Other answer under the same question id', async () => {
    const userInputItem = USER_INPUT_ITEMS.find((item) => item.type === 'user-input-request');
    if (!userInputItem) {
      throw new Error('The Gate fixture must contain one user-input request.');
    }
    const toneQuestion = userInputItem.questions.find((question) => question.id === 'tone');
    if (!toneQuestion) {
      throw new Error('The Gate fixture must contain the option question.');
    }
    const otherItems = ItemSchema.array().parse([
      {
        ...userInputItem,
        prompt: toneQuestion.question,
        questions: [{ ...toneQuestion, isOther: true }],
      },
    ]);
    const user = userEvent.setup();
    const answerUserInput = vi.fn().mockResolvedValue({
      requestId: 'uir1',
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
      state: 'resolved',
      resolution: 'answered',
      ending: null,
    });
    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: otherItems, nextCursor: null }),
        'question.answer': answerUserInput,
        'attention.list': pendingActions('question'),
      },
      {
        'thread.dashboard': vi.fn().mockResolvedValue({
          turns: [APPROVAL_TURN],
          pendingRequests: [
            {
              requestId: 'uir1',
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
        }),
      }
    );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    expect(await screen.findByRole('radio', { name: 'Concise' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Detailed' })).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Other' }), 'Warm and direct');
    await user.click(screen.getByRole('button', { name: 'Submit answers' }));

    await waitFor(() =>
      expect(answerUserInput).toHaveBeenCalledWith(
        expect.objectContaining({
          userInputRequestId: 'uir1',
          ...{
            workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
            threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
            answers: { tone: ['Warm and direct'] },
            requestId: expect.any(String),
          },
        })
      )
    );
  });

  it('keeps Gate answers pending, exposes failure, and retries the same complete map', async () => {
    const user = userEvent.setup();
    const pending = deferred<unknown>();
    const answerUserInput = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce({
      requestId: 'uir1',
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
      state: 'resolved',
      resolution: 'answered',
      ending: null,
    });
    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: USER_INPUT_ITEMS, nextCursor: null }),
        'question.answer': answerUserInput,
        'attention.list': pendingActions('question'),
      },
      {
        'thread.dashboard': vi.fn().mockResolvedValue({
          turns: [APPROVAL_TURN],
          pendingRequests: [
            {
              requestId: 'uir1',
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
        }),
      }
    );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    await user.type(await screen.findByRole('textbox', { name: 'Audience' }), 'Operators');
    await user.click(screen.getByRole('radio', { name: 'Concise' }));
    await user.click(screen.getByRole('button', { name: 'Submit answers' }));
    expect(screen.getByRole('button', { name: 'Submitting answers' })).toBeDisabled();
    const first = structuredClone(answerUserInput.mock.calls[0]);
    expect(first[0]).toMatchObject({ userInputRequestId: 'uir1', requestId: expect.any(String) });
    expect(first[0].requestId).not.toBe(first[0].userInputRequestId);
    pending.reject(new TypeError('Response lost'));
    expect(await screen.findByText(unknownOutcome.answers)).toBeVisible();
    await repeatChange(user);
    await waitFor(() => expect(answerUserInput).toHaveBeenCalledTimes(2));
    expect(answerUserInput.mock.calls[1]).toEqual(first);
  });

  it('correlates an answered request with its response on a later Turn', async () => {
    const userInputItem = USER_INPUT_ITEMS.find((item) => item.type === 'user-input-request');
    if (!userInputItem) {
      throw new Error('The Gate fixture must contain one user-input request.');
    }
    const client = makeClient({
      'thread.items': vi.fn().mockResolvedValue({
        items: ItemSchema.array().parse([
          userInputItem,
          {
            id: 'it_00000000-0000-72f2-914f-1f9755fa60c1',
            owner: {
              kind: 'workspace',
              workspaceId:
                userInputItem.owner.kind === 'workspace' ? userInputItem.owner.workspaceId : '',
            },
            threadId: userInputItem.threadId,
            turnId: 'tu_00000000-0000-7553-9195-34d7d80353d5',
            type: 'user-input-response',
            status: 'completed',
            actor: { kind: 'user', id: 'usr_00000000-0000-7580-8c3b-db9da7a361ae' },
            causationId: 'req_user_input_response',
            userInputRequestId: userInputItem.userInputRequestId,
            answers: { audience: ['Operators'], tone: ['Concise'] },
            answeredAt: '2026-07-21T00:00:03.000Z',
            createdAt: '2026-07-21T00:00:03.000Z',
            completedAt: '2026-07-21T00:00:03.000Z',
          },
        ]),
        nextCursor: null,
      }),
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    expect(await screen.findByText('Answered')).toBeInTheDocument();
    expect(screen.queryByText('You answered')).not.toBeInTheDocument();
    expect(screen.getByText(/usr_00000000-0000-7580-8c3b-db9da7a361ae/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Audience' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Concise' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Submit answers' })).not.toBeInTheDocument();
  });

  it.each([
    { disconnected: false, secret: true, posture: 'secret-bearing' },
    { disconnected: true, secret: false, posture: 'disconnected' },
  ])('keeps a $posture Gate visible but read-only', async ({ disconnected, secret }) => {
    const userInputItem = USER_INPUT_ITEMS.find((item) => item.type === 'user-input-request');
    if (!userInputItem) {
      throw new Error('The Gate fixture must contain one user-input request.');
    }
    const secretItems = ItemSchema.array().parse([
      {
        ...userInputItem,
        questions: userInputItem.questions.map((question, index) => ({
          ...question,
          isSecret: secret && index === 0,
        })),
      },
    ]);
    const startTurn = vi.fn();
    const client = makeClient({
      ...(disconnected ? { meta: vi.fn().mockRejectedValue(new Error('down')) } : {}),
      'thread.items': vi.fn().mockResolvedValue({ items: secretItems, nextCursor: null }),
      'turn.start': startTurn,
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    expect(await screen.findByText('Who should receive the release?')).toBeInTheDocument();
    expect(screen.getByText('Which tone should the release use?')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Submit answers' })).not.toBeInTheDocument();
    expect(startTurn).not.toHaveBeenCalled();
  });

  it('sends a follow-up turn', async () => {
    const user = userEvent.setup();
    const startTurn = vi.fn();
    const submitConversation = vi.fn().mockResolvedValue(CHAT_MODE_RESPONSE);
    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
        'turn.start': startTurn,
      },
      { 'conversation.submit': submitConversation }
    );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );
    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'Add a pricing table');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() =>
      expect(submitConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
          ...{
            input: 'Add a pricing table',
            targetRef: 'internal-role:assistant',
          },
        })
      )
    );
    expect(startTurn).not.toHaveBeenCalled();
  });

  it('shows a skeleton while the stream loads', async () => {
    const client = makeClient({ 'thread.items': vi.fn().mockReturnValue(new Promise(() => {})) });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );
    await waitFor(() => expect(screen.getAllByLabelText('Loading').length).toBeGreaterThan(0));
  });

  it('shows an inline error when the stream fails', async () => {
    const client = makeClient({ 'thread.items': vi.fn().mockRejectedValue(new Error('boom')) });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );
    expect(await screen.findByText(/Couldn't load this thread\./i)).toBeInTheDocument();
  });

  it.each(['resolved', 'ended', 'inspect-only', 'invalidated'] as const)(
    'hides controls for an authoritative %s request before publication',
    async (state) => {
      const client = makeClient(
        {
          subscribeTurnEvents: vi.fn().mockReturnValue({
            [Symbol.asyncIterator]() {
              return {
                next: () => new Promise(() => {}),
                return: async () => ({ done: true, value: undefined }),
              };
            },
          }),
          'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
        },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            turns: [
              APPROVAL_TURN,
              { ...ACTIVE_TURN, id: 'tu_00000000-0000-7e19-a9ee-94030e5f5d04' },
            ],
            pendingRequests: [
              {
                requestId: 'ap1',
                canRespond: true,
                approvalEffect: {
                  status: 'available',
                  summary: 'Summary: Approval',
                  detail: '{"effect":{"amount":5}}',
                },
                state: state === 'invalidated' ? 'ended' : state,
                resolution: state === 'resolved' ? 'granted' : null,
                ending:
                  state === 'ended' ? 'withdrawn' : state === 'invalidated' ? 'invalidated' : null,
                disposition: null,
              },
            ],
          }),
        }
      );
      renderApp(
        '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
        client
      );
      await screen.findByText('Approve $5 spend');
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument()
      );
      expect(screen.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
    }
  );

  it.each(['resolved', 'withdrawn', 'invalidated', 'inspect-only'] as const)(
    'hides input controls for authoritative %s input during unrelated work',
    async (state) => {
      const client = makeClient(
        {
          subscribeTurnEvents: vi.fn().mockReturnValue({
            [Symbol.asyncIterator]() {
              return {
                next: () => new Promise(() => {}),
                return: async () => ({ done: true, value: undefined }),
              };
            },
          }),
          'thread.items': vi.fn().mockResolvedValue({ items: USER_INPUT_ITEMS, nextCursor: null }),
        },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            turns: [ACTIVE_TURN],
            pendingRequests: [
              {
                requestId: 'uir1',
                state: state === 'withdrawn' || state === 'invalidated' ? 'ended' : state,
                resolution: state === 'resolved' ? 'answered' : null,
                ending: state === 'withdrawn' || state === 'invalidated' ? state : null,
                disposition: null,
              },
            ],
          }),
        }
      );
      renderApp(
        '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
        client
      );
      expect(await screen.findByRole('textbox', { name: 'Audience' })).toBeDisabled();
      expect(screen.queryByRole('button', { name: 'Submit answers' })).not.toBeInTheDocument();
    }
  );

  it('makes approvals read-only and disables the composer when disconnected', async () => {
    const client = makeClient({
      meta: vi.fn().mockRejectedValue(new Error('down')),
      'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );
    await screen.findByText('Approve $5 spend');
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeDisabled(), {
      timeout: 3000,
    });
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveAttribute(
      'placeholder',
      'OpenKit needs a connection.'
    );
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });
});

describe('thread lifecycle and attribution (S7)', () => {
  it.each(['usr_00000000-0000-7609-aed5-db4b5c95e76c', 'usr_00000000-0000-73d4-904a-d4c4b905df7c'])(
    'attributes people and agents for viewer %s',
    async (viewerUserId) => {
      const messages = ItemSchema.array().parse([
        ITEMS[0],
        {
          ...ITEMS[0],
          id: 'it_00000000-0000-7670-93ab-28e0c439d4f7',
          actor: { kind: 'user', id: 'usr_00000000-0000-73d4-904a-d4c4b905df7c' },
          text: 'Other person.',
        },
        {
          ...ITEMS[0],
          id: 'it_00000000-0000-7a85-8cdd-896abe379ad8',
          actor: { kind: 'user', id: 'usr_00000000-0000-7838-b1bf-3222f1a8d6a7' },
          text: 'Unknown person.',
        },
        {
          ...ITEMS[0],
          id: 'it_00000000-0000-78cd-bf21-01c4693d8efa',
          actor: {
            kind: 'automation',
            id: 'auto_00000000-0000-7db2-8081-9e80c1ee615a',
            responsibleUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
          },
          text: 'Scheduled input.',
        },
        ITEMS[1],
        {
          ...ITEMS[1],
          id: 'it_00000000-0000-72dd-9e78-ec589912dbf1',
          turnId: 'tu_00000000-0000-7229-8099-120c4bdc703e',
          text: 'Internal reply.',
        },
      ]);
      const client = makeClient(
        { 'thread.items': vi.fn().mockResolvedValue({ items: messages, nextCursor: null }) },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            viewerUserId,
            participants: [
              {
                kind: 'user',
                id: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
                displayName: 'Simon',
              },
              { kind: 'user', id: 'usr_00000000-0000-73d4-904a-d4c4b905df7c', displayName: 'Alex' },
              { kind: 'agent', id: 'agent_codex_host', displayName: 'Codex Agent' },
            ],
            turns: [{ ...COMPLETED_TURN, agentId: 'agent_codex_host' }],
          }),
        }
      );
      renderApp(
        '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
        client
      );
      const own = await screen.findByRole('article', {
        name: `Message from Simon${viewerUserId === 'usr_00000000-0000-7609-aed5-db4b5c95e76c' ? ' (You)' : ''}`,
      });
      expect(own).toHaveClass(
        viewerUserId === 'usr_00000000-0000-7609-aed5-db4b5c95e76c' ? 'items-end' : 'items-start'
      );
      expect(within(own).getByRole('img', { name: 'Simon' })).toHaveClass('rounded-full');
      const other = screen.getByRole('article', {
        name: `Message from Alex${viewerUserId === 'usr_00000000-0000-73d4-904a-d4c4b905df7c' ? ' (You)' : ''}`,
      });
      expect(other).toHaveClass(
        viewerUserId === 'usr_00000000-0000-73d4-904a-d4c4b905df7c' ? 'items-end' : 'items-start'
      );
      expect(within(other).getByRole('img', { name: 'Alex' })).toHaveClass('rounded-full');
      expect(
        screen.getByRole('article', {
          name: 'Message from Someone',
        })
      ).toHaveClass('items-start');
      const worker = screen.getByRole('article', { name: 'Message from Codex Agent' });
      expect(within(worker).getByRole('img', { name: 'Codex Agent' })).toHaveClass('rounded-ok');
      expect(
        within(screen.getByRole('article', { name: 'Message from Agent' })).getByText(
          'Internal reply.'
        )
      ).toBeInTheDocument();
      expect(
        within(
          screen.getByRole('article', {
            name: 'Message from Automation',
          })
        ).getByText('Scheduled input.')
      ).toBeInTheDocument();
    }
  );

  it('keeps the current title until a new Save confirms the name after an unanswered rename', async () => {
    const user = userEvent.setup();
    const firstRename = deferred<typeof THREAD>();
    const read = vi.fn().mockResolvedValue(THREAD);
    const updateThread = vi
      .fn()
      .mockReturnValueOnce(firstRename.promise)
      .mockImplementationOnce(async () => {
        const renamed = { ...THREAD, name: 'Market map' };
        read.mockResolvedValue(renamed);
        return renamed;
      });
    const client = makeClient({ 'thread.update': updateThread, 'thread.read': read });

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    await chooseFromMore(user, 'Rename thread');
    const name = screen.getByRole('textbox', { name: 'Thread name' });
    await user.clear(name);
    await user.type(name, 'Market map');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(updateThread).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
        name: 'Market map',
        requestId: expect.any(String),
      })
    );
    expect(screen.getByRole('heading', { name: 'Competitive teardown' })).toBeInTheDocument();

    const original = updateThread.mock.calls[0][0].requestId;
    firstRename.reject(new TypeError('Response lost'));
    await screen.findByText(unknownOutcome.rename);
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    const reads = read.mock.calls.length;
    await lookAgain(user);
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(reads));
    expect(screen.getByRole('heading', { name: 'Competitive teardown' })).toBeVisible();
    expect(updateThread).toHaveBeenCalledTimes(1);
    await leaveChange(user);
    await saveNewName(user, 'Market map');
    expect(await screen.findByRole('heading', { name: 'Market map' })).toBeInTheDocument();
    expect(updateThread).toHaveBeenCalledTimes(2);
    expect(updateThread.mock.calls[1][0]).toMatchObject({
      name: 'Market map',
      requestId: expect.any(String),
    });
    expect(updateThread.mock.calls[1][0].requestId).not.toBe(original);
  });

  it('returns focus to More when the rename bar is cancelled', async () => {
    const user = userEvent.setup();
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient()
    );
    await chooseFromMore(user, 'Rename thread');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'More' })).toHaveFocus());
  });

  it('does not project an archive until Core returns the archived thread', async () => {
    const user = userEvent.setup();
    const archiveResult = deferred<typeof THREAD>();
    const read = vi.fn().mockResolvedValue(THREAD);
    const archiveThread = vi.fn(async () => {
      const archived = await archiveResult.promise;
      read.mockResolvedValue(archived);
      return archived;
    });
    const client = makeClient({ 'thread.archive': archiveThread, 'thread.read': read });

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    await chooseFromMore(user, 'Archive thread');
    expect(archiveThread).toHaveBeenCalledWith({
      requestId: expect.any(String),
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
    });
    expect(screen.queryByText('Archived')).not.toBeInTheDocument();

    await act(async () => archiveResult.resolve({ ...THREAD, status: 'archived' }));
    expect(await screen.findByText('Archived')).toBeInTheDocument();
  });

  it('asks before it stops a run, and never stops a later run with the answer for an earlier one', async () => {
    const user = userEvent.setup();
    const interruptTurn = vi.fn().mockReturnValue(new Promise(() => {}));
    let turn: typeof ACTIVE_TURN = ACTIVE_TURN;
    const client = makeClient(
      { 'turn.interrupt': interruptTurn },
      { 'thread.dashboard': vi.fn(async () => ({ turns: [turn] })) }
    );
    const queryClient = renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    await user.click(await screen.findByRole('button', { name: 'Stop run' }));
    const question = await screen.findByRole('dialog', { name: 'Stop this run?' });
    expect(question).toHaveTextContent(
      'Finished steps and their effects stay. The step in progress is cut short.'
    );
    await user.click(within(question).getByRole('button', { name: 'Keep running' }));
    await waitFor(() => expect(question).not.toBeInTheDocument());
    expect(interruptTurn).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Stop run' }));
    expect(await screen.findByRole('dialog', { name: 'Stop this run?' })).toBeVisible();
    turn = { ...ACTIVE_TURN, id: 'tu_00000000-0000-7da3-a7fc-80982f9b2999' };
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Stop this run?' })).not.toBeInTheDocument()
    );
    expect(interruptTurn).not.toHaveBeenCalled();

    await stopTheRun(user);
    expect(interruptTurn).toHaveBeenCalledOnce();
    expect(interruptTurn.mock.calls[0]?.[0]).toMatchObject({ turnId: turn.id });
  });

  it('does not project interruption until Core returns the interrupted turn', async () => {
    const user = userEvent.setup();
    const interruptResult = deferred<typeof ACTIVE_TURN>();
    let turn = ACTIVE_TURN;
    const interruptTurn = vi.fn(async () => {
      turn = await interruptResult.promise;
      return turn;
    });
    const subscribeTurnEvents = vi.fn().mockReturnValue({
      [Symbol.asyncIterator]() {
        return { next: vi.fn().mockResolvedValue({ value: undefined, done: true }) };
      },
    });
    const client = makeClient(
      { 'turn.interrupt': interruptTurn, subscribeTurnEvents },
      {
        'thread.dashboard': vi.fn(async () => ({
          pendingRequests: [
            {
              requestId: 'ap1',
              canRespond: true,
              approvalEffect: {
                status: 'available',
                summary: 'Summary: Approval',
                detail: '{"effect":{"amount":5}}',
              },
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
          turns: [turn],
        })),
      }
    );

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    await stopTheRun(user);
    expect(interruptTurn).toHaveBeenCalledWith({
      requestId: expect.any(String),
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
      turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
    });
    expect(screen.queryByText('Interrupted')).not.toBeInTheDocument();

    await act(async () =>
      interruptResult.resolve(
        TurnSchema.parse({
          ...ACTIVE_TURN,
          status: 'interrupted',
          completedAt: '2026-07-21T00:00:03.000Z',
          durationMs: 3_000,
        })
      )
    );
    expect(await screen.findByText('Interrupted')).toBeInTheDocument();
  });

  it.each(['rename', 'archive', 'interrupt'] as const)(
    'keeps a pending %s command bound to its original workspace owner',
    async (command) => {
      const user = userEvent.setup();
      const pending = deferred<unknown>();
      const mutation = vi.fn().mockReturnValue(pending.promise);
      const workspaceBThread = {
        ...THREAD,
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' },
        name: 'Workspace B teardown',
        preview: 'Workspace B teardown',
      };
      const workspaceBTurn = TurnSchema.parse({
        ...ACTIVE_TURN,
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' },
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7e1a-82fc-aa295bc43d6c' },
      });
      const subscribeTurnEvents = vi.fn().mockReturnValue({
        [Symbol.asyncIterator]() {
          return { next: vi.fn().mockResolvedValue({ value: undefined, done: true }) };
        },
      });
      const method =
        command === 'rename'
          ? 'thread.update'
          : command === 'archive'
            ? 'thread.archive'
            : 'turn.interrupt';
      const client = makeClient(
        {
          [method]: mutation,
          'thread.read': vi
            .fn()
            .mockImplementation(({ workspaceId }: { workspaceId: string; threadId?: string }) =>
              Promise.resolve(
                workspaceId === 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6'
                  ? workspaceBThread
                  : THREAD
              )
            ),
          'thread.list': vi.fn().mockImplementation(({ workspaceId }: { workspaceId: string }) =>
            Promise.resolve({
              items: [
                workspaceId === 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6'
                  ? workspaceBThread
                  : THREAD,
              ],
            })
          ),
          'thread.items': vi
            .fn()
            .mockImplementation(({ workspaceId }: { workspaceId: string; threadId?: string }) =>
              Promise.resolve({
                items: workspaceId === 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' ? [] : ITEMS,
                nextCursor: null,
              })
            ),
          subscribeTurnEvents,
        },
        {
          'thread.dashboard': vi
            .fn()
            .mockImplementation(({ workspaceId }: { workspaceId: string; threadId?: string }) =>
              Promise.resolve({
                turns: [
                  workspaceId === 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6'
                    ? workspaceBTurn
                    : ACTIVE_TURN,
                ],
              })
            ),
        }
      );
      const queryClient = renderApp(
        '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
        client
      );

      if (command === 'rename') {
        await chooseFromMore(user, 'Rename thread');
        const name = screen.getByRole('textbox', { name: 'Thread name' });
        await user.clear(name);
        await user.type(name, 'Workspace A renamed');
        await user.click(screen.getByRole('button', { name: 'Save' }));
      } else if (command === 'archive') {
        await chooseFromMore(user, 'Archive thread');
      } else {
        await stopTheRun(user);
      }

      const expectedArgs =
        command === 'rename'
          ? {
              workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
              threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
              name: 'Workspace A renamed',
            }
          : command === 'archive'
            ? {
                workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
                threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
              }
            : {
                workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
                threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
                turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
              };
      await waitFor(() =>
        expect(mutation).toHaveBeenCalledWith({ ...expectedArgs, requestId: expect.any(String) })
      );

      await switchToThread(user, 'Market research', 'Second workspace', 'Workspace B teardown');
      expect(
        await screen.findByRole('heading', { name: 'Workspace B teardown' })
      ).toBeInTheDocument();

      const workspaceAResult =
        command === 'rename'
          ? { ...THREAD, name: 'Workspace A renamed' }
          : command === 'archive'
            ? { ...THREAD, status: 'archived' }
            : TurnSchema.parse({
                ...ACTIVE_TURN,
                status: 'interrupted',
                completedAt: '2026-07-21T00:00:03.000Z',
                durationMs: 3_000,
              });
      await act(async () => {
        pending.resolve(workspaceAResult);
        await pending.promise;
      });

      if (command === 'interrupt') {
        expect(
          queryClient.getQueryData<{ turns: (typeof workspaceBTurn)[] }>(
            chatKeys.dashboard(
              'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
              'th_00000000-0000-70a0-9cde-4561f64881c6'
            )
          )?.turns[0]
        ).toEqual(workspaceBTurn);
        expect(screen.queryByText('Interrupted')).not.toBeInTheDocument();
      } else {
        expect(
          queryClient.getQueryData(
            chatKeys.thread(
              'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
              'th_00000000-0000-70a0-9cde-4561f64881c6'
            )
          )
        ).toEqual(workspaceBThread);
        expect(screen.queryByText('Archived')).not.toBeInTheDocument();
      }
      expect(screen.getByRole('heading', { name: 'Workspace B teardown' })).toBeInTheDocument();
    }
  );

  it.each([
    ['rename', 'before'],
    ['rename', 'after'],
    ['archive', 'before'],
    ['archive', 'after'],
    ['interrupt', 'before'],
    ['interrupt', 'after'],
  ] as const)(
    'keeps each %s with its own Workspace when B settles %s the next action in A',
    async (command, workspaceBSettlement) => {
      // Null delay skips the per-keystroke timer. A loaded runner otherwise spends the 10s test
      // budget on those waits before the owner-bound retry is reached.
      const user = userEvent.setup({ delay: null });
      const workspaceARequest = deferred<unknown>();
      const workspaceBRequest = deferred<unknown>();
      const workspaceBThread = {
        ...THREAD,
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' },
        name: 'Workspace B teardown',
        preview: 'Workspace B teardown',
      };
      const workspaceBTurn = TurnSchema.parse({
        ...ACTIVE_TURN,
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' },
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7e1a-82fc-aa295bc43d6c' },
      });
      const workspaceAResult =
        command === 'rename'
          ? { ...THREAD, name: 'Workspace A renamed' }
          : command === 'archive'
            ? { ...THREAD, status: 'archived' }
            : TurnSchema.parse({
                ...ACTIVE_TURN,
                status: 'interrupted',
                completedAt: '2026-07-21T00:00:03.000Z',
                durationMs: 3_000,
              });
      const workspaceBResult =
        command === 'rename'
          ? { ...workspaceBThread, name: 'Workspace B renamed' }
          : command === 'archive'
            ? { ...workspaceBThread, status: 'archived' }
            : TurnSchema.parse({
                ...workspaceBTurn,
                status: 'interrupted',
                completedAt: '2026-07-21T00:00:03.000Z',
                durationMs: 3_000,
              });
      let workspaceACallCount = 0;
      const settled = new Set<string>();
      const mutation = vi.fn(async (input: { workspaceId: string; requestId: string }) => {
        const result =
          input.workspaceId === workspaceBThread.owner.workspaceId
            ? await workspaceBRequest.promise
            : ++workspaceACallCount === 1
              ? await workspaceARequest.promise
              : workspaceAResult;
        settled.add(input.workspaceId);
        return result;
      });
      function thread(workspaceId: string) {
        const second = workspaceId === workspaceBThread.owner.workspaceId;
        if (command !== 'interrupt' && settled.has(workspaceId))
          return second ? workspaceBResult : workspaceAResult;
        return second ? workspaceBThread : THREAD;
      }
      const subscribeTurnEvents = vi.fn().mockReturnValue({
        [Symbol.asyncIterator]() {
          return { next: vi.fn().mockResolvedValue({ value: undefined, done: true }) };
        },
      });
      const method =
        command === 'rename'
          ? 'thread.update'
          : command === 'archive'
            ? 'thread.archive'
            : 'turn.interrupt';
      const client = makeClient(
        {
          [method]: mutation,
          'thread.read': vi.fn(async ({ workspaceId }: { workspaceId: string }) =>
            thread(workspaceId)
          ),
          'thread.list': vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
            items: [thread(workspaceId)],
          })),
          'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
          subscribeTurnEvents,
        },
        {
          'thread.dashboard': vi.fn(async ({ workspaceId }: { workspaceId: string }) => {
            const second = workspaceId === workspaceBThread.owner.workspaceId;
            const turn =
              command === 'interrupt' && settled.has(workspaceId)
                ? second
                  ? workspaceBResult
                  : workspaceAResult
                : second
                  ? workspaceBTurn
                  : ACTIVE_TURN;
            return { turns: [turn] };
          }),
        }
      );

      renderApp(
        '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
        client
      );

      if (command === 'rename') {
        await chooseFromMore(user, 'Rename thread');
        const name = screen.getByRole('textbox', { name: 'Thread name' });
        await user.clear(name);
        await user.type(name, 'Workspace A renamed');
        await user.click(screen.getByRole('button', { name: 'Save' }));
      } else if (command === 'archive') {
        await chooseFromMore(user, 'Archive thread');
      } else {
        await stopTheRun(user);
      }

      const workspaceAArgs =
        command === 'rename'
          ? {
              workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
              threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
              name: 'Workspace A renamed',
            }
          : command === 'archive'
            ? {
                workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
                threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
              }
            : {
                workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
                threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
                turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
              };
      await waitFor(() =>
        expect(mutation).toHaveBeenCalledWith({ ...workspaceAArgs, requestId: expect.any(String) })
      );
      const first = structuredClone(mutation.mock.calls[0]!);

      await switchToThread(user, 'Market research', 'Second workspace', 'Workspace B teardown');
      expect(
        await screen.findByRole('heading', { name: 'Workspace B teardown' })
      ).toBeInTheDocument();

      if (command === 'rename') {
        await chooseFromMore(user, 'Rename thread');
        const name = screen.getByRole('textbox', { name: 'Thread name' });
        await user.clear(name);
        await user.type(name, 'Workspace B renamed');
        await user.click(screen.getByRole('button', { name: 'Save' }));
      } else if (command === 'archive') {
        await chooseFromMore(user, 'Archive thread');
      } else {
        await stopTheRun(user);
      }

      const workspaceBArgs =
        command === 'rename'
          ? {
              workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
              threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
              name: 'Workspace B renamed',
            }
          : command === 'archive'
            ? {
                workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
                threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
              }
            : {
                workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
                threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
                turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
              };
      await waitFor(() =>
        expect(mutation).toHaveBeenCalledWith({ ...workspaceBArgs, requestId: expect.any(String) })
      );
      const second = structuredClone(mutation.mock.calls[1]!);

      await act(async () => {
        workspaceARequest.reject(new TypeError('Connection lost'));
        await workspaceARequest.promise.catch(() => undefined);
      });
      if (workspaceBSettlement === 'before') {
        await act(async () => {
          workspaceBRequest.resolve(workspaceBResult);
          await workspaceBRequest.promise;
        });
        if (command === 'rename') {
          expect(await screen.findByRole('heading', { name: 'Workspace B renamed' })).toBeVisible();
        } else if (command === 'archive') {
          expect(await screen.findByText('Archived')).toBeInTheDocument();
        } else {
          expect(await screen.findByText('Interrupted')).toBeInTheDocument();
        }
      }
      await switchToThread(user, 'Second workspace', 'Market research', 'Competitive teardown');
      expect(
        await screen.findByRole('heading', { name: 'Competitive teardown' })
      ).toBeInTheDocument();

      await screen.findByText(unknownOutcome[command]);
      if (command === 'rename') {
        expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
        await leaveChange(user);
        await saveNewName(user, 'Workspace A renamed');
      } else await repeatChange(user);
      await waitFor(() => expect(mutation).toHaveBeenCalledTimes(3));
      expect(mutation.mock.calls[0]).toEqual(first);
      expect(mutation.mock.calls[1]).toEqual(second);
      if (command === 'rename') {
        expect(mutation.mock.calls[2]).toEqual([
          { ...workspaceAArgs, requestId: expect.any(String) },
        ]);
        expect(mutation.mock.calls[2]![0].requestId).not.toBe(first[0].requestId);
      } else expect(mutation.mock.calls[2]).toEqual(first);
      await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());

      if (command === 'rename') {
        expect(await screen.findByRole('heading', { name: 'Workspace A renamed' })).toBeVisible();
      } else if (command === 'archive') {
        expect(await screen.findByText('Archived')).toBeInTheDocument();
      } else {
        expect(await screen.findByText('Interrupted')).toBeInTheDocument();
      }

      if (workspaceBSettlement === 'after') {
        await switchToThread(user, 'Market research', 'Second workspace', 'Workspace B teardown');
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        if (command === 'archive') {
          await user.click(await screen.findByRole('button', { name: 'More' }));
          const archive = await screen.findByRole('menuitem', { name: 'Archive thread' });
          expect(archive).toHaveAttribute('aria-disabled', 'true');
          await user.keyboard('{Escape}');
        } else if (command === 'interrupt') {
          expect(await screen.findByRole('button', { name: 'Stop run' })).toBeDisabled();
        }

        await act(async () => {
          workspaceBRequest.resolve(workspaceBResult);
          await workspaceBRequest.promise;
        });
        if (command === 'rename') {
          expect(await screen.findByRole('heading', { name: 'Workspace B renamed' })).toBeVisible();
        } else if (command === 'archive') {
          expect(await screen.findByText('Archived')).toBeInTheDocument();
        } else {
          expect(await screen.findByText('Interrupted')).toBeInTheDocument();
        }
      }
    }
  );

  it('does not attach an unanswered stop to a newer active turn', async () => {
    advanceAccountGeneration();
    const user = userEvent.setup();
    const secondInterrupt = deferred<unknown>();
    const interruptTurn = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockReturnValueOnce(secondInterrupt.promise);
    const secondActiveTurn = TurnSchema.parse({
      ...ACTIVE_TURN,
      id: 'tu_00000000-0000-7229-8099-120c4bdc703e',
      startedAt: '2026-07-21T00:00:04.000Z',
    });
    const subscribeTurnEvents = vi.fn().mockReturnValue({
      [Symbol.asyncIterator]() {
        return { next: vi.fn().mockResolvedValue({ value: undefined, done: true }) };
      },
    });
    let nextRun = false;
    const client = makeClient(
      { 'turn.interrupt': interruptTurn, subscribeTurnEvents },
      {
        'thread.dashboard': vi.fn(async () => ({
          turns: nextRun ? [COMPLETED_TURN, secondActiveTurn] : [ACTIVE_TURN],
          pendingRequests: [],
        })),
      }
    );
    const queryClient = renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    await stopTheRun(user);
    expect(await screen.findByRole('alert')).toHaveTextContent(unknownOutcome.interrupt);
    expect(interruptTurn).toHaveBeenNthCalledWith(1, {
      requestId: expect.any(String),
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
      turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
    });
    const firstId = interruptTurn.mock.calls[0]?.[0].requestId;

    nextRun = true;
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: chatKeys.dashboard(THREAD.owner.workspaceId, THREAD.id),
      });
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stop run' })).toBeEnabled());
    expect(screen.getByRole('alert')).toHaveTextContent(unknownOutcome.interrupt);
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    await stopTheRun(user);
    expect(interruptTurn).toHaveBeenNthCalledWith(2, {
      requestId: expect.any(String),
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
      turnId: 'tu_00000000-0000-7229-8099-120c4bdc703e',
    });
    expect(interruptTurn.mock.calls[1]?.[0].requestId).not.toBe(firstId);
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
    await leaveChange(user);
    expect(screen.queryByText(unknownOutcome.interrupt)).toBeNull();
    await act(async () => secondInterrupt.resolve({}));
    await waitFor(() =>
      expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
    );
    expect(interruptTurn).toHaveBeenCalledTimes(2);
  });

  it('never submits a rename draft to a newly selected workspace owner', async () => {
    const user = userEvent.setup();
    const updateThread = vi.fn().mockResolvedValue(THREAD);
    const workspaceBThread = {
      ...THREAD,
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' },
      name: 'Workspace B teardown',
      preview: 'Workspace B teardown',
    };
    const client = makeClient({
      'thread.update': updateThread,
      'thread.read': vi
        .fn()
        .mockImplementation(({ workspaceId }: { workspaceId: string; threadId?: string }) =>
          Promise.resolve(
            workspaceId === 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' ? workspaceBThread : THREAD
          )
        ),
    });

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );
    await chooseFromMore(user, 'Rename thread');
    const name = screen.getByRole('textbox', { name: 'Thread name' });
    await user.clear(name);
    await user.type(name, 'Workspace A draft');

    await switchWorkspace(user, 'Second workspace');
    expect(
      await screen.findByRole('heading', { name: 'What can we get done?' })
    ).toBeInTheDocument();

    const save = screen.queryByRole('button', { name: 'Save' });
    if (save) await user.click(save);
    expect(updateThread).not.toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
      name: 'Workspace A draft',
    });
    expect(updateThread).not.toHaveBeenCalled();
  });

  it('keeps the Thread active and offers no repeat after a refused archive', async () => {
    const user = userEvent.setup();
    const archiveThread = vi
      .fn()
      .mockRejectedValue(
        await coreFailure(403, 'workspace_access_denied', 'Workspace access denied.')
      );
    const client = makeClient({ 'thread.archive': archiveThread });

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );
    await chooseFromMore(user, 'Archive thread');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Workspace access denied.');
    expect(screen.getByRole('heading', { name: 'Competitive teardown' })).toBeInTheDocument();
    expect(screen.queryByText('Archived')).not.toBeInTheDocument();

    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(archiveThread).toHaveBeenCalledTimes(1);
  });

  it('keeps the active thread visible and retries the exact unanswered archive command', async () => {
    const user = userEvent.setup();
    const read = vi.fn().mockResolvedValue(THREAD);
    const archiveThread = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Connection lost'))
      .mockImplementationOnce(async () => {
        const archived = { ...THREAD, status: 'archived' };
        read.mockResolvedValue(archived);
        return archived;
      });
    const client = makeClient({ 'thread.archive': archiveThread, 'thread.read': read });

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );
    await chooseFromMore(user, 'Archive thread');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(unknownOutcome.archive);
    expect(screen.getByRole('heading', { name: 'Competitive teardown' })).toBeInTheDocument();
    expect(screen.queryByText('Archived')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'More' }));
    expect(await screen.findByRole('menuitem', { name: 'Rename thread' })).toBeEnabled();
    await user.keyboard('{Escape}');

    const first = structuredClone(archiveThread.mock.calls[0]);
    await repeatChange(user);
    await waitFor(() => expect(archiveThread).toHaveBeenCalledTimes(2));
    expect(archiveThread).toHaveBeenNthCalledWith(1, {
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
      requestId: expect.any(String),
    });
    expect(archiveThread.mock.calls[1]).toEqual(first);
    expect(await screen.findByText('Archived')).toBeInTheDocument();
  });

  it('keeps the running Turn visible and repeats the exact unanswered interrupt command', async () => {
    const user = userEvent.setup();
    const interruptedTurn = TurnSchema.parse({
      ...ACTIVE_TURN,
      status: 'interrupted',
      completedAt: '2026-07-21T00:00:03.000Z',
      durationMs: 3_000,
    });
    let turn = ACTIVE_TURN;
    const interruptTurn = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Response lost'))
      .mockImplementationOnce(async () => {
        turn = interruptedTurn;
        return turn;
      });
    const subscribeTurnEvents = vi.fn().mockReturnValue({
      [Symbol.asyncIterator]() {
        return { next: vi.fn().mockResolvedValue({ value: undefined, done: true }) };
      },
    });
    const client = makeClient(
      { 'turn.interrupt': interruptTurn, subscribeTurnEvents },
      {
        'thread.dashboard': vi.fn(async () => ({
          pendingRequests: [
            {
              requestId: 'ap1',
              canRespond: true,
              approvalEffect: {
                status: 'available',
                summary: 'Summary: Approval',
                detail: '{"effect":{"amount":5}}',
              },
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
          turns: [turn],
        })),
      }
    );

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );
    await stopTheRun(user);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(unknownOutcome.interrupt);
    expect(screen.getByRole('button', { name: 'Stop run' })).toBeInTheDocument();
    expect(screen.queryByText('Interrupted')).not.toBeInTheDocument();

    const first = structuredClone(interruptTurn.mock.calls[0]);
    await repeatChange(user);
    await waitFor(() => expect(interruptTurn).toHaveBeenCalledTimes(2));
    const args = {
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
      turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
      requestId: expect.any(String),
    };
    expect(interruptTurn).toHaveBeenNthCalledWith(1, args);
    expect(interruptTurn.mock.calls[1]).toEqual(first);
    expect(await screen.findByText('Interrupted')).toBeInTheDocument();
  });

  it.each([
    ['local', 'usr_00000000-0000-7000-8000-000000000001'],
    ['server', 'usr_00000000-0000-7c6a-be9d-0973844c8526'],
  ])(
    'renders the exact %s user-message actor without deployment-mode probing',
    async (_, actorId) => {
      const user = userEvent.setup();
      const setupDiagnosticsOperation = vi.fn().mockRejectedValue(new Error('must not be called'));
      const client = makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({
            items: [{ ...ITEMS[0], actor: { kind: 'user', id: actorId } }],
            nextCursor: null,
          }),
        },
        { 'diagnostics.setup': setupDiagnosticsOperation }
      );

      renderApp(
        '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
        client
      );

      await screen.findByRole('button', { name: 'Details' });
      const work = document.querySelector('[data-timeline-scroll]');
      expect(work).not.toBeNull();
      expect(work?.textContent).not.toContain(actorId);
      await user.click(screen.getByRole('button', { name: 'Details' }));
      const inspector = await screen.findByRole('complementary', { name: 'Run details' });
      expect(within(inspector).getByText(actorId)).toBeInTheDocument();
      expect(setupDiagnosticsOperation).not.toHaveBeenCalled();
    }
  );

  it('renders the exact actors on approval decisions and user-input responses', async () => {
    const client = makeClient({
      'thread.items': vi.fn().mockResolvedValue({
        items: ItemSchema.array().parse([
          {
            id: 'it_00000000-0000-799d-8511-6b79b6446a1d',
            owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
            threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
            type: 'approval-decision',
            turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
            status: 'completed',
            actor: { kind: 'user', id: 'usr_00000000-0000-7a12-a95f-975ecdd21953' },
            causationId: 'req_approval',
            approvalRequestId: 'ap1',
            decision: 'granted',
            decidedAt: '2026-07-21T00:00:03.000Z',
            createdAt: '2026-07-21T00:00:03.000Z',
            completedAt: '2026-07-21T00:00:03.000Z',
          },
          {
            id: 'it_00000000-0000-7ac7-8058-2f2d482b7437',
            owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
            threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
            type: 'user-input-response',
            turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
            status: 'completed',
            actor: { kind: 'user', id: 'usr_00000000-0000-7580-8c3b-db9da7a361ae' },
            causationId: 'req_response',
            userInputRequestId: 'input1',
            answers: { question1: ['Yes'] },
            answeredAt: '2026-07-21T00:00:04.000Z',
            createdAt: '2026-07-21T00:00:04.000Z',
            completedAt: '2026-07-21T00:00:04.000Z',
          },
        ]),
        nextCursor: null,
      }),
    });

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    expect(
      await screen.findByText('by usr_00000000-0000-7a12-a95f-975ecdd21953')
    ).toBeInTheDocument();
    expect(screen.getByText(/usr_00000000-0000-7580-8c3b-db9da7a361ae/)).toBeInTheDocument();
  });

  it.each([
    {
      label: 'matching viewer',
      triggerActor: { kind: 'user' as const, id: 'usr_00000000-0000-768a-8658-44c33d82c1f5' },
      expected: 'Triggered by Administrator (You)',
      unexpected: ['usr_00000000-0000-768a-8658-44c33d82c1f5'],
    },
    {
      label: 'automation sharing a User UUID body',
      triggerActor: {
        kind: 'automation' as const,
        id: 'auto_00000000-0000-768a-8658-44c33d82c1f5',
        responsibleUserId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
      },
      expected: 'Triggered by Automation',
      unexpected: ['auto_00000000-0000-768a-8658-44c33d82c1f5', 'Administrator', '\\(You\\)'],
    },
    {
      label: 'automation with a name',
      triggerActor: {
        kind: 'automation' as const,
        id: 'auto_00000000-0000-77df-8c37-4f4fdb2227b8',
        responsibleUserId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
      },
      expected: 'Triggered by Nightly check',
      unexpected: ['auto_00000000-0000-77df-8c37-4f4fdb2227b8', '\\(You\\)'],
    },
    {
      label: 'Goal Coordinator handing off a Goal Task',
      triggerActor: {
        kind: 'agent' as const,
        id: 'goal-coordinator',
        responsibleUserId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
      },
      expected: 'Triggered by Coordinator',
      unexpected: ['goal-coordinator', '\\(You\\)'],
    },
  ])(
    'tells in the details of the run who triggered it ($label), without borrowing another kind',
    async ({ triggerActor, expected, unexpected }) => {
      const subscribeTurnEvents = vi.fn().mockReturnValue({
        [Symbol.asyncIterator]() {
          return { next: vi.fn().mockResolvedValue({ value: undefined, done: true }) };
        },
      });
      const client = makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
          subscribeTurnEvents,
        },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            pendingRequests: [
              {
                requestId: 'uir1',
                state: 'pending',
                resolution: null,
                ending: null,
                disposition: null,
              },
            ],
            viewerUserId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
            participants: [
              {
                kind: 'user',
                id: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
                displayName: 'Administrator',
              },
              {
                kind: 'agent',
                id: 'goal-coordinator',
                displayName: 'Coordinator',
              },
              {
                kind: 'automation',
                id: 'auto_00000000-0000-77df-8c37-4f4fdb2227b8',
                displayName: 'Nightly check',
              },
            ],
            turns: [TurnSchema.parse({ ...ACTIVE_TURN, triggerActor })],
          }),
        }
      );

      renderApp(
        '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
        client,
        undefined,
        threadRouteState('task')
      );

      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: 'More' }));
      expect(
        await screen.findByRole('menuitem', { name: 'Details of the run' })
      ).toHaveAccessibleDescription(expected);
      for (const value of unexpected) {
        expect(screen.queryByText(new RegExp(value))).not.toBeInTheDocument();
      }
    }
  );

  it('leaves an intentionally actorless assistant item without an inferred actor label', async () => {
    const client = makeClient({
      'thread.items': vi.fn().mockResolvedValue({ items: [ITEMS[1]], nextCursor: null }),
    });

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    await waitFor(() => {
      expect(screen.getByText('On it — gathering the details.')).toBeInTheDocument();
    });
    expect(screen.queryByText(/^by\s/)).not.toBeInTheDocument();
  });
});

describe('live turn subscription (S6)', () => {
  it('refreshes a newly arriving author even with a cached dashboard', async () => {
    const dashboard = {
      viewerUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
      participants: [],
      pendingRequests: [
        {
          requestId: 'ap1',
          canRespond: true,
          approvalEffect: {
            status: 'available',
            summary: 'Summary: Approval',
            detail: '{"effect":{"amount":5}}',
          },
          state: 'pending',
          resolution: null,
          ending: null,
          disposition: null,
        },
      ],
      turns: [ACTIVE_TURN],
    };
    const getThreadDashboard = vi
      .fn()
      .mockResolvedValueOnce(dashboard)
      .mockResolvedValue({
        ...dashboard,
        participants: [
          { kind: 'user', id: 'usr_00000000-0000-73d4-904a-d4c4b905df7c', displayName: 'Alex' },
        ],
      });
    async function* stream() {
      yield turnStreamEvent(1, 'item.created', {
        type: 'item-created',
        item: {
          ...ITEMS[0],
          id: 'it_00000000-0000-71e7-aa1f-57ab2b827ff6',
          actor: { kind: 'user', id: 'usr_00000000-0000-73d4-904a-d4c4b905df7c' },
          text: 'New participant.',
        },
      });
    }
    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
        subscribeTurnEvents: vi.fn().mockReturnValue(stream()),
      },
      { 'thread.dashboard': getThreadDashboard }
    );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );
    const message = await screen.findByRole('article', { name: 'Message from Alex' });
    expect(message).toHaveClass('items-start');
    expect(within(message).getByText('New participant.')).toBeInTheDocument();
    expect(getThreadDashboard).toHaveBeenCalledTimes(2);
  });

  it.each(['send', 'approval'] as const)(
    'refreshes the dashboard and subscribes once after a successful %s command',
    async (command) => {
      const user = userEvent.setup();
      const submitConversation = vi.fn().mockResolvedValue(CHAT_MODE_RESPONSE);
      const respondApproval = vi.fn().mockResolvedValue({});
      const getThreadDashboard = vi
        .fn()
        .mockResolvedValueOnce({
          pendingRequests: [
            {
              requestId: 'ap1',
              canRespond: true,
              approvalEffect: {
                status: 'available',
                summary: 'Summary: Approval',
                detail: '{"effect":{"amount":5}}',
              },
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
          turns: command === 'approval' ? [APPROVAL_TURN] : [],
        })
        .mockResolvedValue({
          pendingRequests: [
            {
              requestId: 'ap1',
              canRespond: true,
              approvalEffect: {
                status: 'available',
                summary: 'Summary: Approval',
                detail: '{"effect":{"amount":5}}',
              },
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
          turns: [ACTIVE_TURN],
        });
      const subscribeTurnEvents = vi.fn().mockReturnValue({
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise(() => {}),
            return: vi.fn().mockResolvedValue({ value: undefined, done: true }),
          };
        },
      });
      const client = makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
          'approval.respond': respondApproval,
          subscribeTurnEvents,
        },
        { 'thread.dashboard': getThreadDashboard, 'conversation.submit': submitConversation }
      );

      renderApp(
        '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
        client
      );
      await waitFor(() => expect(getThreadDashboard).toHaveBeenCalledTimes(1));

      if (command === 'send') {
        await user.type(
          await screen.findByRole('textbox', { name: 'Message' }),
          'Start fresh work'
        );
        await user.click(screen.getByRole('button', { name: 'Send message' }));
        await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
      } else {
        await user.click(await screen.findByRole('button', { name: 'Approve' }));
        expect(respondApproval).not.toHaveBeenCalled();
        await user.click(await screen.findByRole('button', { name: 'Confirm approval' }));
        await waitFor(() => expect(respondApproval).toHaveBeenCalledTimes(1));
      }

      await waitFor(() => expect(getThreadDashboard).toHaveBeenCalledTimes(2));
      await waitFor(() =>
        expect(subscribeTurnEvents).toHaveBeenCalledWith({
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
          turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
        })
      );
      expect(subscribeTurnEvents).toHaveBeenCalledTimes(1);
    }
  );

  it('folds an already-running turn into the thread cache without refetching', async () => {
    let releaseDelta!: () => void;
    let releaseCompletion!: () => void;
    const waitForDelta = new Promise<void>((resolve) => {
      releaseDelta = resolve;
    });
    const waitForCompletion = new Promise<void>((resolve) => {
      releaseCompletion = resolve;
    });
    async function* stream() {
      yield turnStreamEvent(1, 'item.created', {
        type: 'item-created',
        item: STREAMING_ITEM,
      });
      await waitForDelta;
      yield turnStreamEvent(2, 'item.delta', {
        type: 'item-delta',
        itemId: STREAMING_ITEM.id,
        itemType: STREAMING_ITEM.type,
        deltaKind: 'text-delta',
        delta: 'Streaming live',
      });
      await waitForCompletion;
      yield turnStreamEvent(3, 'item.completed', {
        type: 'item-completed',
        itemId: STREAMING_ITEM.id,
        item: {
          ...STREAMING_ITEM,
          status: 'completed',
          text: 'Authoritative final',
          completedAt: '2026-07-21T00:00:02.000Z',
        },
      });
      yield turnStreamEvent(4, 'turn.completed', {
        type: 'turn-completed',
        stopReason: 'completed',
        turn: { ...ACTIVE_TURN, status: 'completed' },
      });
    }

    const listThreadItems = vi.fn().mockResolvedValue({
      items: [ITEMS[0]],
      nextCursor: null,
    });
    const subscribeTurnEvents = vi.fn().mockReturnValue(stream());
    const client = makeClient(
      { 'thread.items': listThreadItems, subscribeTurnEvents },
      {
        'thread.dashboard': vi.fn().mockResolvedValue({
          pendingRequests: [
            {
              requestId: 'ap1',
              canRespond: true,
              approvalEffect: {
                status: 'available',
                summary: 'Summary: Approval',
                detail: '{"effect":{"amount":5}}',
              },
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
          turns: [ACTIVE_TURN],
        }),
      }
    );

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    await waitFor(() =>
      expect(subscribeTurnEvents).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
          turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
        })
      )
    );
    releaseDelta();
    expect(await screen.findByText('Streaming live')).toBeInTheDocument();

    releaseCompletion();
    expect(await screen.findByText('Authoritative final')).toBeInTheDocument();
    expect(screen.queryByText('Streaming live')).not.toBeInTheDocument();
    expect(screen.getAllByText('Authoritative final')).toHaveLength(1);
    expect(listThreadItems).toHaveBeenCalledTimes(1);
  });

  it('projects authoritative turn completion into active controls', async () => {
    const completion = deferred<void>();
    async function* stream() {
      await completion.promise;
      yield turnStreamEvent(1, 'turn.completed', {
        type: 'turn-completed',
        stopReason: 'completed',
        turn: COMPLETED_TURN,
      });
    }

    const subscribeTurnEvents = vi.fn().mockReturnValue(stream());
    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
        subscribeTurnEvents,
      },
      {
        'thread.dashboard': vi.fn().mockResolvedValue({
          pendingRequests: [
            {
              requestId: 'ap1',
              canRespond: true,
              approvalEffect: {
                status: 'available',
                summary: 'Summary: Approval',
                detail: '{"effect":{"amount":5}}',
              },
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
          turns: [ACTIVE_TURN],
        }),
      }
    );
    const queryClient = renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    expect(await screen.findByRole('button', { name: 'Stop run' })).toBeInTheDocument();
    await waitFor(() => expect(subscribeTurnEvents).toHaveBeenCalledTimes(1));
    await act(async () => completion.resolve());

    await waitFor(() =>
      expect(
        queryClient.getQueryData<Pick<ThreadDashboardResponse, 'turns' | 'pendingRequests'>>(
          chatKeys.dashboard(
            'ws_00000000-0000-7b10-9af8-12fd37a880e0',
            'th_00000000-0000-70a0-9cde-4561f64881c6'
          )
        )?.turns
      ).toEqual([COMPLETED_TURN])
    );
    expect(screen.queryByRole('button', { name: 'Stop run' })).not.toBeInTheDocument();
  });

  it.each([
    ['completed', 'completed'],
    ['interrupted', 'aborted'],
    ['cancelled', 'aborted'],
    ['failed', 'error'],
  ] as const)(
    'projects an authoritative %s Turn without touching the items cache',
    async (status, stopReason) => {
      const release = deferred<void>();
      const processed = deferred<void>();
      const terminalTurn = TurnSchema.parse({ ...COMPLETED_TURN, status });
      async function* stream() {
        await release.promise;
        yield turnStreamEvent(1, 'turn.completed', {
          type: 'turn-completed',
          stopReason,
          turn: terminalTurn,
        });
        processed.resolve();
      }

      const subscribeTurnEvents = vi.fn().mockReturnValue(stream());
      const client = makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
          subscribeTurnEvents,
        },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            pendingRequests: [
              {
                requestId: 'ap1',
                canRespond: true,
                approvalEffect: {
                  status: 'available',
                  summary: 'Summary: Approval',
                  detail: '{"effect":{"amount":5}}',
                },
                state: 'pending',
                resolution: null,
                ending: null,
                disposition: null,
              },
            ],
            turns: [ACTIVE_TURN],
          }),
        }
      );
      const itemsKey = chatKeys.items(
        'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        'th_00000000-0000-70a0-9cde-4561f64881c6'
      );
      const dashboardKey = chatKeys.dashboard(
        'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        'th_00000000-0000-70a0-9cde-4561f64881c6'
      );
      const queryClient = renderApp(
        '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
        client,
        (cache) => {
          cache.setQueryDefaults(itemsKey, { staleTime: Number.POSITIVE_INFINITY });
          cache.setQueryData(itemsKey, ITEMS, { updatedAt: 1 });
        }
      );

      expect(await screen.findByRole('button', { name: 'Stop run' })).toBeInTheDocument();
      await waitFor(() => expect(subscribeTurnEvents).toHaveBeenCalledTimes(1));
      const initialItems = queryClient.getQueryData(itemsKey);
      const initialItemsUpdatedAt = queryClient.getQueryState(itemsKey)?.dataUpdatedAt;
      const cancelQueries = vi.spyOn(queryClient, 'cancelQueries');

      await act(async () => {
        release.resolve();
        await processed.promise;
      });

      expect.soft(queryClient.getQueryData(dashboardKey)).toEqual({
        pendingRequests: [
          {
            requestId: 'ap1',
            canRespond: true,
            approvalEffect: {
              status: 'available',
              summary: 'Summary: Approval',
              detail: '{"effect":{"amount":5}}',
            },
            state: 'pending',
            resolution: null,
            ending: null,
            disposition: null,
          },
        ],
        turns: [terminalTurn],
      });
      expect.soft(cancelQueries).toHaveBeenCalledTimes(1);
      expect.soft(cancelQueries).toHaveBeenCalledWith({ queryKey: dashboardKey, exact: true });
      expect.soft(cancelQueries).not.toHaveBeenCalledWith({ queryKey: itemsKey, exact: true });
      expect.soft(queryClient.getQueryData(itemsKey)).toEqual(initialItems);
      expect.soft(queryClient.getQueryState(itemsKey)?.dataUpdatedAt).toBe(initialItemsUpdatedAt);
    }
  );

  it('streams over a fresh authoritative cache without starting a baseline refetch', async () => {
    let releaseCompletion!: () => void;
    const waitForCompletion = new Promise<void>((resolve) => {
      releaseCompletion = resolve;
    });
    async function* stream() {
      yield turnStreamEvent(1, 'item.created', {
        type: 'item-created',
        item: STREAMING_ITEM,
      });
      yield turnStreamEvent(2, 'item.delta', {
        type: 'item-delta',
        itemId: STREAMING_ITEM.id,
        itemType: STREAMING_ITEM.type,
        deltaKind: 'text-delta',
        delta: 'Fresh-cache live text',
      });
      await waitForCompletion;
      yield turnStreamEvent(3, 'item.completed', {
        type: 'item-completed',
        itemId: STREAMING_ITEM.id,
        item: {
          ...STREAMING_ITEM,
          status: 'completed',
          text: 'Authoritative fresh-cache result',
          completedAt: '2026-07-21T00:00:02.000Z',
        },
      });
    }

    const listThreadItems = vi.fn().mockResolvedValue({ items: [], nextCursor: null });
    const subscribeTurnEvents = vi.fn().mockReturnValue(stream());
    const client = makeClient(
      { 'thread.items': listThreadItems, subscribeTurnEvents },
      {
        'thread.dashboard': vi.fn().mockResolvedValue({
          pendingRequests: [
            {
              requestId: 'ap1',
              canRespond: true,
              approvalEffect: {
                status: 'available',
                summary: 'Summary: Approval',
                detail: '{"effect":{"amount":5}}',
              },
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
          turns: [ACTIVE_TURN],
        }),
      }
    );

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client,
      (queryClient) => {
        queryClient.setQueryDefaults(
          chatKeys.items(
            'ws_00000000-0000-7b10-9af8-12fd37a880e0',
            'th_00000000-0000-70a0-9cde-4561f64881c6'
          ),
          { staleTime: 5_000 }
        );
        queryClient.setQueryData(
          chatKeys.items(
            'ws_00000000-0000-7b10-9af8-12fd37a880e0',
            'th_00000000-0000-70a0-9cde-4561f64881c6'
          ),
          [ITEMS[0]]
        );
      }
    );

    expect(await screen.findByText('Draft a competitive teardown.')).toBeInTheDocument();
    expect(listThreadItems).not.toHaveBeenCalled();
    await waitFor(() => expect(subscribeTurnEvents).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Fresh-cache live text')).toBeInTheDocument();

    releaseCompletion();
    expect(await screen.findByText('Authoritative fresh-cache result')).toBeInTheDocument();
    expect(screen.queryByText('Fresh-cache live text')).not.toBeInTheDocument();
    expect(listThreadItems).not.toHaveBeenCalled();
    expect(subscribeTurnEvents).toHaveBeenCalledTimes(1);
  });

  it('keeps the fresh-cache stream alive while a command refetch catches up', async () => {
    const user = userEvent.setup();
    let resolveStaleItems!: (value: { items: typeof ITEMS; nextCursor: null }) => void;
    let releaseStream!: () => void;
    const staleItems = new Promise<{ items: typeof ITEMS; nextCursor: null }>((resolve) => {
      resolveStaleItems = resolve;
    });
    const streamReady = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    /** Emit one completed Item only after the command-owned refetch is in flight. */
    async function* streamDuringRefetch() {
      await streamReady;
      yield turnStreamEvent(1, 'item.created', {
        type: 'item-created',
        item: STREAMING_ITEM,
      });
      yield turnStreamEvent(2, 'item.delta', {
        type: 'item-delta',
        itemId: STREAMING_ITEM.id,
        itemType: STREAMING_ITEM.type,
        deltaKind: 'text-delta',
        delta: 'Command-refetch live text',
      });
      yield turnStreamEvent(3, 'item.completed', {
        type: 'item-completed',
        itemId: STREAMING_ITEM.id,
        item: {
          ...STREAMING_ITEM,
          status: 'completed',
          text: 'Authoritative command-refetch result',
          completedAt: '2026-07-21T00:00:02.000Z',
        },
      });
      await new Promise(() => {});
    }

    const iterator = streamDuringRefetch();
    const returnStream = vi.spyOn(iterator, 'return');
    const listThreadItems = vi.fn().mockReturnValue(staleItems);
    const subscribeTurnEvents = vi.fn().mockReturnValue({
      [Symbol.asyncIterator]: () => iterator,
    });
    const submitConversation = vi.fn().mockResolvedValue(CHAT_MODE_RESPONSE);
    const client = makeClient(
      { 'thread.items': listThreadItems, subscribeTurnEvents },
      {
        'thread.dashboard': vi.fn().mockResolvedValue({
          pendingRequests: [
            {
              requestId: 'ap1',
              canRespond: true,
              approvalEffect: {
                status: 'available',
                summary: 'Summary: Approval',
                detail: '{"effect":{"amount":5}}',
              },
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
          turns: [ACTIVE_TURN],
        }),
        'conversation.submit': submitConversation,
      }
    );
    const queryClient = renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client,
      (cache) => {
        cache.setQueryDefaults(
          chatKeys.items(
            'ws_00000000-0000-7b10-9af8-12fd37a880e0',
            'th_00000000-0000-70a0-9cde-4561f64881c6'
          ),
          { staleTime: 5_000 }
        );
        cache.setQueryData(
          chatKeys.items(
            'ws_00000000-0000-7b10-9af8-12fd37a880e0',
            'th_00000000-0000-70a0-9cde-4561f64881c6'
          ),
          ITEMS
        );
      }
    );

    expect(await screen.findByText('Draft a competitive teardown.')).toBeInTheDocument();
    expect(listThreadItems).not.toHaveBeenCalled();
    await waitFor(() => expect(subscribeTurnEvents).toHaveBeenCalledTimes(1));

    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Start fresh work');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(listThreadItems).toHaveBeenCalledTimes(1));
    expect(
      queryClient.getQueryState(
        chatKeys.items(
          'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          'th_00000000-0000-70a0-9cde-4561f64881c6'
        )
      )?.fetchStatus
    ).toBe('fetching');
    expect(returnStream).not.toHaveBeenCalled();
    expect(subscribeTurnEvents).toHaveBeenCalledTimes(1);

    releaseStream();
    expect(await screen.findByText('Authoritative command-refetch result')).toBeInTheDocument();
    expect(screen.getAllByText('Authoritative command-refetch result')).toHaveLength(1);

    await act(async () => {
      resolveStaleItems({ items: ITEMS, nextCursor: null });
      await staleItems;
    });
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    expect(screen.getAllByText('Authoritative command-refetch result')).toHaveLength(1);
    expect(
      queryClient
        .getQueryData<{ id: string }[]>(
          chatKeys.items(
            'ws_00000000-0000-7b10-9af8-12fd37a880e0',
            'th_00000000-0000-70a0-9cde-4561f64881c6'
          )
        )
        ?.filter((item) => item.id === STREAMING_ITEM.id)
    ).toHaveLength(1);
    expect(returnStream).not.toHaveBeenCalled();
    expect(subscribeTurnEvents).toHaveBeenCalledTimes(1);
  });

  it('keeps a completed streamed item when an older command refetch settles after the stream', async () => {
    const user = userEvent.setup();
    let resolveStaleItems!: (value: { items: typeof ITEMS; nextCursor: null }) => void;
    const staleItems = new Promise<{ items: typeof ITEMS; nextCursor: null }>((resolve) => {
      resolveStaleItems = resolve;
    });
    const listThreadItems = vi
      .fn()
      .mockResolvedValueOnce({ items: ITEMS, nextCursor: null })
      .mockReturnValueOnce(staleItems);
    const getThreadDashboard = vi
      .fn()
      .mockResolvedValueOnce({ turns: [] })
      .mockResolvedValue({
        pendingRequests: [
          {
            requestId: 'ap1',
            canRespond: true,
            approvalEffect: {
              status: 'available',
              summary: 'Summary: Approval',
              detail: '{"effect":{"amount":5}}',
            },
            state: 'pending',
            resolution: null,
            ending: null,
            disposition: null,
          },
        ],
        turns: [ACTIVE_TURN],
      });
    async function* streamThenDrop() {
      yield turnStreamEvent(1, 'item.created', {
        type: 'item-created',
        item: STREAMING_ITEM,
      });
      yield turnStreamEvent(2, 'item.delta', {
        type: 'item-delta',
        itemId: STREAMING_ITEM.id,
        itemType: STREAMING_ITEM.type,
        deltaKind: 'text-delta',
        delta: 'Interleaved live text',
      });
      yield turnStreamEvent(3, 'item.completed', {
        type: 'item-completed',
        itemId: STREAMING_ITEM.id,
        item: {
          ...STREAMING_ITEM,
          status: 'completed',
          text: 'Authoritative interleaved result',
          completedAt: '2026-07-21T00:00:02.000Z',
        },
      });
      throw new Error('stream dropped');
    }
    const subscribeTurnEvents = vi.fn().mockReturnValue(streamThenDrop());
    const client = makeClient(
      {
        'thread.items': listThreadItems,
        subscribeTurnEvents,
      },
      {
        'thread.dashboard': getThreadDashboard,
        'conversation.submit': vi.fn().mockResolvedValue(CHAT_MODE_RESPONSE),
      }
    );

    const queryClient = renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );
    await screen.findByText('Draft a competitive teardown.');
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Start interleaved work');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() => expect(listThreadItems).toHaveBeenCalledTimes(2));
    // Stream-drop rendering can replace Markdown nodes; assert the current DOM in the query's turn.
    await waitFor(() =>
      expect(screen.getByText('Authoritative interleaved result')).toBeInTheDocument()
    );
    expect(await screen.findByText('Live updates paused · reconnecting')).toBeInTheDocument();

    await act(async () => {
      resolveStaleItems({ items: ITEMS, nextCursor: null });
      await staleItems;
    });
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    expect(screen.getByText('Draft a competitive teardown.')).toBeInTheDocument();
    expect(screen.getAllByText('Authoritative interleaved result')).toHaveLength(1);
    expect(listThreadItems).toHaveBeenCalledTimes(2);
    expect(subscribeTurnEvents).toHaveBeenCalledTimes(1);
  });

  it('settles the first authoritative remount baseline before starting the stream', async () => {
    const serverOnlyItem = {
      ...STREAMING_ITEM,
      id: 'it_00000000-0000-7e64-9e62-31f9c01e3e1b',
      status: 'completed',
      text: 'Authoritative server-only item',
      completedAt: '2026-07-21T00:00:01.500Z',
    };
    let resolveBaseline!: (value: { items: (typeof serverOnlyItem)[]; nextCursor: null }) => void;
    let resolveDashboard!: (
      value: Pick<ThreadDashboardResponse, 'turns' | 'pendingRequests'>
    ) => void;
    let releaseStream!: () => void;
    const baseline = new Promise<{ items: (typeof serverOnlyItem)[]; nextCursor: null }>(
      (resolve) => {
        resolveBaseline = resolve;
      }
    );
    const dashboard = new Promise<Pick<ThreadDashboardResponse, 'turns' | 'pendingRequests'>>(
      (resolve) => {
        resolveDashboard = resolve;
      }
    );
    const streamReady = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    async function* streamDuringBaseline() {
      await streamReady;
      yield turnStreamEvent(1, 'item.created', {
        type: 'item-created',
        item: STREAMING_ITEM,
      });
      yield turnStreamEvent(2, 'item.delta', {
        type: 'item-delta',
        itemId: STREAMING_ITEM.id,
        itemType: STREAMING_ITEM.type,
        deltaKind: 'text-delta',
        delta: 'Remount live text',
      });
      yield turnStreamEvent(3, 'item.completed', {
        type: 'item-completed',
        itemId: STREAMING_ITEM.id,
        item: {
          ...STREAMING_ITEM,
          status: 'completed',
          text: 'Authoritative remount stream item',
          completedAt: '2026-07-21T00:00:02.000Z',
        },
      });
      yield turnStreamEvent(4, 'turn.completed', {
        type: 'turn-completed',
        stopReason: 'completed',
        turn: { ...ACTIVE_TURN, status: 'completed' },
      });
    }

    const listThreadItems = vi.fn().mockReturnValue(baseline);
    const subscribeTurnEvents = vi.fn().mockReturnValue(streamDuringBaseline());
    const client = makeClient(
      { 'thread.items': listThreadItems, subscribeTurnEvents },
      { 'thread.dashboard': vi.fn().mockReturnValue(dashboard) }
    );
    const queryClient = renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client,
      (cache) => {
        cache.setQueryData(
          chatKeys.items(
            'ws_00000000-0000-7b10-9af8-12fd37a880e0',
            'th_00000000-0000-70a0-9cde-4561f64881c6'
          ),
          [ITEMS[0]]
        );
      }
    );

    await waitFor(() => expect(listThreadItems).toHaveBeenCalledTimes(1));
    await act(async () => {
      resolveDashboard({
        pendingRequests: [
          {
            requestId: 'ap1',
            canRespond: true,
            approvalEffect: {
              status: 'available',
              summary: 'Summary: Approval',
              detail: '{"effect":{"amount":5}}',
            },
            state: 'pending',
            resolution: null,
            ending: null,
            disposition: null,
          },
        ],
        turns: [ACTIVE_TURN],
      });
      await dashboard;
    });
    await waitFor(() =>
      expect(
        queryClient.getQueryState(
          chatKeys.dashboard(
            'ws_00000000-0000-7b10-9af8-12fd37a880e0',
            'th_00000000-0000-70a0-9cde-4561f64881c6'
          )
        )?.status
      ).toBe('success')
    );
    expect(subscribeTurnEvents).not.toHaveBeenCalled();

    await act(async () => {
      resolveBaseline({ items: [serverOnlyItem], nextCursor: null });
      await baseline;
    });
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(await screen.findByText('Authoritative server-only item')).toBeInTheDocument();
    await waitFor(() => expect(subscribeTurnEvents).toHaveBeenCalledTimes(1));

    releaseStream();
    expect(await screen.findByText('Authoritative remount stream item')).toBeInTheDocument();
    expect(screen.getAllByText('Authoritative remount stream item')).toHaveLength(1);
    const finalItems = queryClient.getQueryData<{ id: string }[]>(
      chatKeys.items(
        'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        'th_00000000-0000-70a0-9cde-4561f64881c6'
      )
    );
    expect(finalItems?.filter((item) => item.id === serverOnlyItem.id)).toHaveLength(1);
    expect(finalItems?.filter((item) => item.id === STREAMING_ITEM.id)).toHaveLength(1);
  });

  it('surfaces a dropped stream and retries only through the existing affordance', async () => {
    const user = userEvent.setup();
    const droppedStream = {
      [Symbol.asyncIterator]() {
        return { next: vi.fn().mockRejectedValue(new Error('stream dropped')) };
      },
    };
    async function* reconnectedStream() {
      yield turnStreamEvent(1, 'item.completed', {
        type: 'item-completed',
        itemId: STREAMING_ITEM.id,
        item: {
          ...STREAMING_ITEM,
          status: 'completed',
          text: 'Reconnected result',
          completedAt: '2026-07-21T00:00:02.000Z',
        },
      });
      yield turnStreamEvent(2, 'turn.completed', {
        type: 'turn-completed',
        stopReason: 'completed',
        turn: { ...ACTIVE_TURN, status: 'completed' },
      });
    }

    const subscribeTurnEvents = vi
      .fn()
      .mockReturnValueOnce(droppedStream)
      .mockReturnValueOnce(reconnectedStream());
    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
        subscribeTurnEvents,
      },
      {
        'thread.dashboard': vi.fn().mockResolvedValue({
          pendingRequests: [
            {
              requestId: 'ap1',
              canRespond: true,
              approvalEffect: {
                status: 'available',
                summary: 'Summary: Approval',
                detail: '{"effect":{"amount":5}}',
              },
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
          turns: [ACTIVE_TURN],
        }),
      }
    );

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    expect(await screen.findByText('Live updates paused · reconnecting')).toBeInTheDocument();
    expect(subscribeTurnEvents).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('Reconnected result')).toBeInTheDocument();
    await waitFor(() => expect(subscribeTurnEvents).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByText('Live updates paused · reconnecting')).not.toBeInTheDocument()
    );
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled();
  });

  it('clears the disconnected posture when retry receives terminal empty replay', async () => {
    const user = userEvent.setup();
    const droppedStream = {
      [Symbol.asyncIterator]() {
        return { next: vi.fn().mockRejectedValue(new Error('stream dropped')) };
      },
    };
    const terminalEmptyReplay = {
      [Symbol.asyncIterator]() {
        return {
          next: vi.fn().mockResolvedValue({ value: undefined, done: true }),
        };
      },
    };

    const subscribeTurnEvents = vi
      .fn()
      .mockReturnValueOnce(droppedStream)
      .mockReturnValueOnce(terminalEmptyReplay);
    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
        subscribeTurnEvents,
      },
      {
        'thread.dashboard': vi.fn().mockResolvedValue({
          pendingRequests: [
            {
              requestId: 'ap1',
              canRespond: true,
              approvalEffect: {
                status: 'available',
                summary: 'Summary: Approval',
                detail: '{"effect":{"amount":5}}',
              },
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
          turns: [ACTIVE_TURN],
        }),
      }
    );

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    expect(await screen.findByText('Live updates paused · reconnecting')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(subscribeTurnEvents).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByText('Live updates paused · reconnecting')).not.toBeInTheDocument()
    );
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
  });

  it('preserves an authoritative completed item across replayed creation and a drop', async () => {
    let releaseReplay!: () => void;
    const waitForReplay = new Promise<void>((resolve) => {
      releaseReplay = resolve;
    });
    const completedItem = {
      ...STREAMING_ITEM,
      status: 'completed',
      text: 'Already authoritative',
      completedAt: '2026-07-21T00:00:02.000Z',
    };
    async function* replayThenDrop() {
      await waitForReplay;
      yield turnStreamEvent(1, 'item.created', {
        type: 'item-created',
        item: STREAMING_ITEM,
      });
      throw new Error('stream dropped');
    }

    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: [completedItem], nextCursor: null }),
        subscribeTurnEvents: vi.fn().mockReturnValue(replayThenDrop()),
      },
      {
        'thread.dashboard': vi.fn().mockResolvedValue({
          pendingRequests: [
            {
              requestId: 'ap1',
              canRespond: true,
              approvalEffect: {
                status: 'available',
                summary: 'Summary: Approval',
                detail: '{"effect":{"amount":5}}',
              },
              state: 'pending',
              resolution: null,
              ending: null,
              disposition: null,
            },
          ],
          turns: [ACTIVE_TURN],
        }),
      }
    );

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );

    await waitFor(() => {
      expect(screen.getByText('Already authoritative')).toBeInTheDocument();
    });
    releaseReplay();
    expect(await screen.findByText('Live updates paused · reconnecting')).toBeInTheDocument();
    expect(screen.getByText('Already authoritative')).toBeInTheDocument();
  });
});

describe('open thread external activity', () => {
  const idleTurn = COMPLETED_TURN;
  const laterItem = ItemSchema.parse({
    id: 'it_00000000-0000-7025-9336-d2c7c3d76ac2',
    owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
    threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
    turnId: 'tu_00000000-0000-7e0f-94c8-e1078c4837c1',
    type: 'assistant-message',
    status: 'completed',
    text: 'CATALOG_OK_GROK',
    createdAt: '2026-07-21T00:01:00.000Z',
    completedAt: '2026-07-21T00:01:00.000Z',
  });

  function navigationItem(
    thread: typeof THREAD,
    lastActivityAt: string
  ): {
    activity: 'chat';
    lastActivityAt: string;
    state: 'idle';
    thread: typeof THREAD & { entryPath: 'conversation'; visibility: 'workspace' };
  } {
    return {
      activity: 'chat',
      lastActivityAt,
      state: 'idle',
      thread: {
        ...thread,
        entryPath: 'conversation',
        visibility: 'workspace',
      },
    };
  }

  function laterDashboard() {
    return {
      turns: [
        idleTurn,
        TurnSchema.parse({
          ...idleTurn,
          id: 'tu_00000000-0000-7e0f-94c8-e1078c4837c1',
          startedAt: '2026-07-21T00:01:00.000Z',
          completedAt: '2026-07-21T00:01:00.000Z',
        }),
      ],
    };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['SSE terminal refresh', 'idle dashboard poll', 'first completed Turn poll'] as const)(
    'makes the current Worker selectable after %s without reloading',
    async (path) => {
      const user = userEvent.setup();
      let completed = false;
      const getConversationTargets = vi.fn(
        async ({ workspaceId, threadId }: { workspaceId: string; threadId?: string }) => ({
          ...CONVERSATION_TARGET,
          workspaceId,
          threadId: threadId ?? null,
          targets: [
            ...CONVERSATION_TARGET.targets,
            {
              ...CONVERSATION_TARGET.targets[1]!,
              targetRef: 'running-worker:th_00000000-0000-70a0-9cde-4561f64881c6',
              kind: 'running-worker' as const,
              label: 'Current Worker',
              threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
              availability: completed ? ('available' as const) : ('unavailable' as const),
              unavailableReason: completed ? null : 'Worker is busy.',
            },
          ],
        })
      );
      const completion = deferred<void>();
      async function* stream() {
        await completion.promise;
        yield turnStreamEvent(1, 'turn.completed', {
          type: 'turn-completed',
          stopReason: 'completed',
          turn: COMPLETED_TURN,
        });
      }
      const subscribeTurnEvents = vi.fn().mockReturnValue(stream());
      const getThreadDashboard = vi.fn(async () =>
        path === 'first completed Turn poll'
          ? { turns: [] }
          : path === 'idle dashboard poll'
            ? { turns: [idleTurn] }
            : {
                pendingRequests: [
                  {
                    requestId: 'ap1',
                    canRespond: true,
                    approvalEffect: {
                      status: 'available',
                      summary: 'Summary: Approval',
                      detail: '{"effect":{"amount":5}}',
                    },
                    state: 'pending',
                    resolution: null,
                    ending: null,
                    disposition: null,
                  },
                ],
                turns: [ACTIVE_TURN],
              }
      );
      if (path !== 'SSE terminal refresh') {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      }
      renderApp(
        '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
        makeClient(
          {
            'thread.items': vi.fn(async () => ({ items: ITEMS, nextCursor: null })),
            subscribeTurnEvents,
          },
          { 'conversation.targets': getConversationTargets, 'thread.dashboard': getThreadDashboard }
        ),
        undefined,
        threadRouteState('task')
      );
      await user.click(await screen.findByRole('button', { name: /Conversation agent/ }));
      expect(await screen.findByRole('option', { name: /Current Worker/ })).toHaveAttribute(
        'aria-disabled',
        'true'
      );
      await user.keyboard('{Escape}');
      completed = true;
      if (path === 'SSE terminal refresh') {
        await waitFor(() => expect(subscribeTurnEvents).toHaveBeenCalledTimes(1));
        await act(async () => completion.resolve());
      } else {
        getThreadDashboard.mockResolvedValue(laterDashboard());
        await act(async () => {
          await vi.advanceTimersByTimeAsync(15_000);
        });
      }
      await user.click(await screen.findByRole('button', { name: /Conversation agent/ }));
      await waitFor(() =>
        expect(screen.getByRole('option', { name: /Current Worker/ })).not.toHaveAttribute(
          'aria-disabled',
          'true'
        )
      );
      await user.click(screen.getByRole('option', { name: /Current Worker/ }));
      expect(
        screen.getByRole('button', { name: /Current Worker.*Conversation agent/ })
      ).toBeInTheDocument();
      expect(
        getConversationTargets.mock.calls.every(
          ([{ workspaceId, threadId }]) =>
            workspaceId === 'ws_00000000-0000-7b10-9af8-12fd37a880e0' &&
            (threadId === 'th_00000000-0000-70a0-9cde-4561f64881c6' || threadId == null)
        )
      ).toBe(true);
    }
  );

  it('refetches idle items once when the dashboard signature gains a Turn', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let items = ITEMS;
    const listThreadItems = vi.fn(async () => ({ items, nextCursor: null }));
    const getThreadDashboard = vi.fn(async () => ({ turns: [idleTurn] }));
    const listThreads = vi.fn(async () => ({ items: [THREAD] }));
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        { 'thread.items': listThreadItems, 'thread.list': listThreads },
        { 'thread.dashboard': getThreadDashboard }
      )
    );
    await waitFor(() => {
      expect(screen.getByText('On it — gathering the details.')).toBeInTheDocument();
    });
    expect(screen.queryByText('CATALOG_OK_GROK')).not.toBeInTheDocument();
    const itemCallsAfterBaseline = listThreadItems.mock.calls.length;
    const dashboardCallsAfterBaseline = getThreadDashboard.mock.calls.length;

    items = [...ITEMS, laterItem];
    getThreadDashboard.mockResolvedValue(laterDashboard());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });

    await waitFor(() => expect(screen.getByText('CATALOG_OK_GROK')).toBeInTheDocument());
    expect(listThreadItems.mock.calls.length).toBe(itemCallsAfterBaseline + 1);
    expect(getThreadDashboard.mock.calls.length).toBeGreaterThan(dashboardCallsAfterBaseline);
  });

  it.each(
    [500, 401, 403].flatMap((status) => [true, false].map((hasItems) => ({ status, hasItems })))
  )(
    'says that the state cannot be read after a $status refresh with Items=$hasItems until retry succeeds',
    async ({ status, hasItems }) => {
      const user = userEvent.setup();
      const initialDashboard = {
        pendingRequests: [
          {
            requestId: 'ap1',
            canRespond: true,
            approvalEffect: {
              status: 'available',
              summary: 'Summary: Approval',
              detail: '{"effect":{"amount":5}}',
            },
            state: 'pending',
            resolution: null,
            ending: null,
            disposition: null,
          },
        ],
        turns: [hasItems ? APPROVAL_TURN : { ...idleTurn, items: [] }],
      };
      const getThreadDashboard = vi.fn().mockResolvedValue(initialDashboard);
      const queryClient = renderApp(
        '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
        makeClient(
          {
            'thread.items': vi
              .fn()
              .mockResolvedValue({ items: hasItems ? ITEMS : [], nextCursor: null }),
          },
          { 'thread.dashboard': getThreadDashboard }
        )
      );
      expect(
        await (hasItems
          ? screen.findByRole('button', { name: 'Approve' })
          : screen.findByText("This conversation hasn't started yet."))
      ).toBeInTheDocument();
      expect(screen.queryByText(STATE_UNKNOWN)).not.toBeInTheDocument();

      getThreadDashboard.mockRejectedValue(new ApiCallError(status, 'Private refresh diagnostic'));
      await act(async () => {
        await queryClient.refetchQueries({
          queryKey: chatKeys.dashboard(
            'ws_00000000-0000-7b10-9af8-12fd37a880e0',
            'th_00000000-0000-70a0-9cde-4561f64881c6'
          ),
          exact: true,
        });
      });
      expect(
        queryClient.getQueryState(
          chatKeys.dashboard(
            'ws_00000000-0000-7b10-9af8-12fd37a880e0',
            'th_00000000-0000-70a0-9cde-4561f64881c6'
          )
        )?.status
      ).toBe('error');
      expect(
        queryClient.getQueryData(
          chatKeys.dashboard(
            'ws_00000000-0000-7b10-9af8-12fd37a880e0',
            'th_00000000-0000-70a0-9cde-4561f64881c6'
          )
        )
      ).toEqual(initialDashboard);
      expect(await screen.findByText(STATE_UNKNOWN)).toBeInTheDocument();
      expect(screen.queryByText('Private refresh diagnostic')).not.toBeInTheDocument();
      if (hasItems) {
        expect(screen.getByText('Draft a competitive teardown.')).toBeInTheDocument();
        expect(screen.getByText('Approve $5 spend')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
      }

      const recovery = deferred<typeof initialDashboard>();
      getThreadDashboard.mockImplementation(() => recovery.promise);
      await user.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() =>
        expect(
          queryClient.getQueryState(
            chatKeys.dashboard(
              'ws_00000000-0000-7b10-9af8-12fd37a880e0',
              'th_00000000-0000-70a0-9cde-4561f64881c6'
            )
          )?.fetchStatus
        ).toBe('fetching')
      );
      await act(async () => {
        recovery.resolve(initialDashboard);
      });
      await waitFor(() => expect(screen.queryByText(STATE_UNKNOWN)).not.toBeInTheDocument());
      if (hasItems) expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    }
  );

  it('does not refetch idle items over five minutes while the dashboard keeps polling', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let items = ITEMS;
    const listThreadItems = vi.fn(async () => ({ items, nextCursor: null }));
    const getThreadDashboard = vi.fn(async () => ({ turns: [idleTurn] }));
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({ 'thread.items': listThreadItems }, { 'thread.dashboard': getThreadDashboard })
    );
    await waitFor(() => {
      expect(screen.getByText('On it — gathering the details.')).toBeInTheDocument();
    });
    const itemCallsAfterBaseline = listThreadItems.mock.calls.length;
    const dashboardCallsAfterBaseline = getThreadDashboard.mock.calls.length;

    items = [...ITEMS, laterItem];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60 * 1_000);
    });

    expect(screen.queryByText('CATALOG_OK_GROK')).not.toBeInTheDocument();
    expect(listThreadItems.mock.calls.length).toBe(itemCallsAfterBaseline);
    expect(getThreadDashboard.mock.calls.length).toBeGreaterThan(dashboardCallsAfterBaseline);
  });

  it('refreshes verified request summaries while running without polling streamed items', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const requestText = '{"schemaVersion":1,"objective":"raw-input"}';
    const objective = 'Verified maintenance request';
    const item = ItemSchema.parse({ ...ITEMS[0], text: requestText });
    let verified = false;
    const getThreadDashboard = vi.fn(async (_input: { workspaceId: string; threadId: string }) => ({
      pendingRequests: [
        {
          requestId: 'ap1',
          canRespond: true,
          approvalEffect: {
            status: 'available',
            summary: 'Summary: Approval',
            detail: '{"effect":{"amount":5}}',
          },
          state: 'pending',
          resolution: null,
          ending: null,
          disposition: null,
        },
      ],
      turns: [ACTIVE_TURN],
      taskInputs: verified ? [{ itemId: item.id, objective }] : [],
    }));
    const listThreadItems = vi.fn(async () => ({ items: [item], nextCursor: null }));
    const completed = deferred<void>();
    async function* stream() {
      await completed.promise;
      yield turnStreamEvent(1, 'turn.completed', {
        type: 'turn-completed',
        stopReason: 'completed',
        turn: COMPLETED_TURN,
      });
    }
    const subscribeTurnEvents = vi.fn().mockReturnValue(stream());
    const queryClient = renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        { 'thread.items': listThreadItems, subscribeTurnEvents },
        { 'thread.dashboard': getThreadDashboard }
      ),
      undefined,
      threadRouteState('task')
    );
    expect(await screen.findByRole('button', { name: 'Stop run' })).toBeInTheDocument();
    expect(screen.getByText('raw-input')).toBeVisible();
    expect(screen.queryByText(requestText)).not.toBeInTheDocument();
    const itemCalls = listThreadItems.mock.calls.length;
    await waitFor(() => expect(subscribeTurnEvents).toHaveBeenCalledTimes(1));

    verified = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });

    expect(await screen.findByText(objective)).toBeVisible();
    expect(screen.queryByText(requestText)).not.toBeInTheDocument();
    expect(listThreadItems.mock.calls.length).toBe(itemCalls);
    expect(subscribeTurnEvents).toHaveBeenCalledTimes(1);
    expect(
      getThreadDashboard.mock.calls.every(
        ([{ workspaceId, threadId }]) =>
          workspaceId === 'ws_00000000-0000-7b10-9af8-12fd37a880e0' &&
          threadId === 'th_00000000-0000-70a0-9cde-4561f64881c6'
      )
    ).toBe(true);
    expect(screen.getByRole('button', { name: 'Stop run' })).toBeInTheDocument();

    const late = deferred<Awaited<ReturnType<typeof getThreadDashboard>>>();
    getThreadDashboard.mockImplementationOnce(() => late.promise);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(
      queryClient.getQueryState(
        chatKeys.dashboard(
          'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          'th_00000000-0000-70a0-9cde-4561f64881c6'
        )
      )?.fetchStatus
    ).toBe('fetching');
    await act(async () => {
      completed.resolve();
    });
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Stop run' })).not.toBeInTheDocument()
    );
    await act(async () => {
      late.resolve({
        pendingRequests: [
          {
            requestId: 'ap1',
            canRespond: true,
            approvalEffect: {
              status: 'available',
              summary: 'Summary: Approval',
              detail: '{"effect":{"amount":5}}',
            },
            state: 'pending',
            resolution: null,
            ending: null,
            disposition: null,
          },
        ],
        turns: [ACTIVE_TURN],
        taskInputs: [],
      });
    });
    expect(
      queryClient.getQueryData<{ turns: Array<{ status: string }> }>(
        chatKeys.dashboard(
          'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          'th_00000000-0000-70a0-9cde-4561f64881c6'
        )
      )?.turns[0]?.status
    ).toBe('completed');
  });

  it('reads stale items once when an idle dashboard already embeds a newer Item', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const listThreadItems = vi
      .fn()
      .mockResolvedValueOnce({ items: ITEMS, nextCursor: null })
      .mockResolvedValue({ items: [...ITEMS, laterItem], nextCursor: null });
    const getThreadDashboard = vi.fn(async () => ({
      turns: [
        idleTurn,
        TurnSchema.parse({ ...idleTurn, id: laterItem.turnId, items: [laterItem] }),
      ],
    }));
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({ 'thread.items': listThreadItems }, { 'thread.dashboard': getThreadDashboard })
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(await screen.findByText('CATALOG_OK_GROK')).toBeInTheDocument();
    const itemCalls = listThreadItems.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60 * 1_000);
    });
    expect(listThreadItems.mock.calls.length).toBe(itemCalls);
  });

  it('reads items once when a polled dashboard ends the run before its stream delivers the last Item', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const finalItem = ItemSchema.parse({ ...laterItem, turnId: ACTIVE_TURN.id });
    let items = ITEMS;
    const listThreadItems = vi.fn(async () => ({ items, nextCursor: null }));
    const getThreadDashboard = vi.fn().mockResolvedValue({ turns: [ACTIVE_TURN] });
    async function* hang() {
      await new Promise(() => undefined);
    }
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        { 'thread.items': listThreadItems, subscribeTurnEvents: vi.fn().mockReturnValue(hang()) },
        { 'thread.dashboard': getThreadDashboard }
      )
    );
    expect(await screen.findByRole('button', { name: 'Stop run' })).toBeInTheDocument();

    items = [...ITEMS, finalItem];
    getThreadDashboard.mockResolvedValue({
      turns: [TurnSchema.parse({ ...COMPLETED_TURN, items: [finalItem] })],
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(await screen.findByText('CATALOG_OK_GROK')).toBeInTheDocument();
    const itemCalls = listThreadItems.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60 * 1_000);
    });
    expect(listThreadItems.mock.calls.length).toBe(itemCalls);
  });

  it('keeps a running Turn on today item refetch: no extra thread.items polls', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const listThreadItems = vi.fn(async () => ({ items: ITEMS, nextCursor: null }));
    const getThreadDashboard = vi.fn().mockResolvedValue({
      turns: [ACTIVE_TURN],
    });
    async function* hang() {
      await new Promise(() => undefined);
    }
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        { 'thread.items': listThreadItems, subscribeTurnEvents: vi.fn().mockReturnValue(hang()) },
        { 'thread.dashboard': getThreadDashboard }
      )
    );
    expect(await screen.findByRole('button', { name: 'Stop run' })).toBeInTheDocument();
    const itemCalls = listThreadItems.mock.calls.length;
    const dashboardCalls = getThreadDashboard.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(listThreadItems.mock.calls.length).toBe(itemCalls);
    expect(getThreadDashboard.mock.calls.length).toBeGreaterThan(dashboardCalls);
  });

  it('keeps loaded earlier pages when a dashboard signature change refetches items', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const user = userEvent.setup();
    const earlierItem = ItemSchema.parse({
      ...laterItem,
      id: 'it_00000000-0000-7a11-8c2d-111111111111',
      turnId: idleTurn.id,
      text: 'EARLIER_PAGE_GROK',
      createdAt: '2026-07-20T00:00:00.000Z',
      completedAt: '2026-07-20T00:00:00.000Z',
    });
    let newest = ITEMS;
    const listThreadItems = vi.fn(async (input: { cursor?: string }) =>
      input.cursor
        ? { items: [earlierItem], nextCursor: null }
        : { items: newest, nextCursor: '50' }
    );
    const getThreadDashboard = vi.fn(async () => ({ turns: [idleTurn] }));
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({ 'thread.items': listThreadItems }, { 'thread.dashboard': getThreadDashboard })
    );
    await user.click(await screen.findByRole('button', { name: 'Load earlier' }));
    expect(await screen.findByText('EARLIER_PAGE_GROK')).toBeInTheDocument();
    expect(screen.getByText('On it — gathering the details.')).toBeInTheDocument();
    const scroller = screen.getByText('EARLIER_PAGE_GROK').closest('.overflow-y-auto');
    expect(scroller).toBeInstanceOf(HTMLElement);
    if (!(scroller instanceof HTMLElement)) throw new Error('missing scroller');
    scroller.scrollTop = 48;
    const unpaged = () =>
      listThreadItems.mock.calls.filter((call) => {
        const input = call[0] as { cursor?: string };
        return input.cursor === undefined;
      }).length;
    const unpagedAfterEarlier = unpaged();

    newest = [...ITEMS, laterItem];
    getThreadDashboard.mockResolvedValue(laterDashboard());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });

    expect(await screen.findByText('CATALOG_OK_GROK')).toBeInTheDocument();
    expect(screen.getByText('EARLIER_PAGE_GROK')).toBeInTheDocument();
    expect(screen.getByText('On it — gathering the details.')).toBeInTheDocument();
    expect(screen.queryByRole('status', { busy: true })).not.toBeInTheDocument();
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    expect(scroller.scrollTop).toBe(48);
    expect(unpaged()).toBe(unpagedAfterEarlier + 1);
  });

  it('does not fetch unrelated Thread items when switching workspace', async () => {
    const user = userEvent.setup();
    const otherThread = {
      ...THREAD,
      id: 'th_00000000-0000-7c00-b9fc-382312fdf476',
      name: 'Workspace B teardown',
      preview: 'Workspace B teardown',
    };
    const listConversationNavigation = vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
      items:
        workspaceId === 'ws_00000000-0000-7b10-9af8-12fd37a880e0'
          ? [
              navigationItem(THREAD, '2026-07-21T00:00:02.000Z'),
              navigationItem(otherThread, '2026-07-21T00:00:00.000Z'),
            ]
          : [
              navigationItem(
                {
                  ...otherThread,
                  owner: {
                    kind: 'workspace',
                    workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
                  },
                  name: 'Second workspace thread',
                },
                '2026-07-21T00:00:00.000Z'
              ),
            ],
    }));
    const listThreadItems = vi.fn(
      async ({ workspaceId, threadId }: { workspaceId: string; threadId: string }) => ({
        items:
          threadId === 'th_00000000-0000-7c00-b9fc-382312fdf476'
            ? [
                ItemSchema.parse({
                  ...ITEMS[0],
                  id: 'it_00000000-0000-7b75-87ae-cd4800676a62',
                  owner: { kind: 'workspace', workspaceId },
                  threadId: 'th_00000000-0000-7c00-b9fc-382312fdf476',
                  text: 'Other thread baseline.',
                }),
              ]
            : ITEMS,
        nextCursor: null,
      })
    );
    const getThread = vi.fn(
      async ({ workspaceId, threadId }: { workspaceId: string; threadId: string }) =>
        threadId === 'th_00000000-0000-7c00-b9fc-382312fdf476'
          ? {
              ...otherThread,
              owner: { kind: 'workspace', workspaceId },
              name:
                workspaceId === 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6'
                  ? 'Second workspace thread'
                  : otherThread.name,
            }
          : THREAD
    );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        {
          'thread.read': getThread,
          'thread.items': listThreadItems,
          'thread.list': vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
            items:
              workspaceId === 'ws_00000000-0000-7b10-9af8-12fd37a880e0'
                ? [THREAD, otherThread]
                : [otherThread],
          })),
        },
        {
          'conversation.navigation': listConversationNavigation,
          'thread.dashboard': vi.fn(async () => ({ turns: [idleTurn] })),
        }
      ),
      undefined,
      undefined,
      <OpenChatRoute path="/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-7c00-b9fc-382312fdf476" />
    );

    await waitFor(() => {
      expect(screen.getByText('On it — gathering the details.')).toBeInTheDocument();
    });
    const th1ItemCalls = listThreadItems.mock.calls.filter(
      ([{ threadId }]) => threadId === 'th_00000000-0000-70a0-9cde-4561f64881c6'
    ).length;
    await user.click(screen.getByRole('button', { name: 'Open the other thread' }));
    expect(await screen.findByText('Other thread baseline.')).toBeInTheDocument();
    expect(
      listThreadItems.mock.calls.filter(
        ([{ threadId }]) => threadId === 'th_00000000-0000-7c00-b9fc-382312fdf476'
      )
    ).toHaveLength(1);
    expect(
      listThreadItems.mock.calls.filter(
        ([{ threadId }]) => threadId === 'th_00000000-0000-70a0-9cde-4561f64881c6'
      ).length
    ).toBe(th1ItemCalls);

    await switchWorkspace(user, 'Second workspace');
    expect(
      await screen.findByRole('heading', { name: 'What can we get done?' })
    ).toBeInTheDocument();
    expect(
      listThreadItems.mock.calls.filter(
        ([{ workspaceId }]) => workspaceId === 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6'
      )
    ).toHaveLength(0);
  });
});

describe('task thread (board 04)', () => {
  it('frames the thread as a task and shows the inline approval-card pattern', async () => {
    const client = makeClient({
      'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client,
      undefined,
      threadRouteState('task')
    );
    expect(await screen.findByRole('img', { name: 'Task' })).toBeInTheDocument();
    expect(await screen.findByText('Approve $5 spend')).toBeInTheDocument();
  });

  it('dispatches the task Composer through the reusable warm Worker target', async () => {
    const user = userEvent.setup();
    const startTurn = vi.fn();
    const startTaskMode = vi.fn().mockResolvedValue(TASK_MODE_RESPONSE);
    const submitConversation = vi.fn().mockResolvedValue({
      ...CHAT_MODE_RESPONSE,
      targetRef: 'warm-worker:agent_codex_host:default',
    });
    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
        'turn.start': startTurn,
      },
      {
        'conversation.submit': submitConversation,
        'task.start': startTaskMode,
      }
    );

    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client,
      undefined,
      threadRouteState('task')
    );
    await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'Ship the fix');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() =>
      expect(submitConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
          ...{
            input: 'Ship the fix',
            targetRef: 'warm-worker:agent_codex_host:default',
          },
        })
      )
    );
    expect(startTaskMode).not.toHaveBeenCalled();
    expect(startTurn).not.toHaveBeenCalled();
  });

  const INITIATING_REQUEST_TEXT =
    '{"schemaVersion":1,"objective":"raw-input","acceptanceCriteria":["done"]}';
  const INITIATING_OBJECTIVE = 'Ship the bounded Task request.';

  it('projects a matching initiating-request objective and keeps exact bytes in closed details', async () => {
    const user = userEvent.setup();
    const item = ItemSchema.parse({
      ...ITEMS[0],
      id: 'it_00000000-0000-7fab-86e7-3930c0df3025',
      text: INITIATING_REQUEST_TEXT,
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        { 'thread.items': vi.fn().mockResolvedValue({ items: [item], nextCursor: null }) },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            pendingRequests: [
              {
                requestId: 'uir1',
                state: 'pending',
                resolution: null,
                ending: null,
                disposition: null,
              },
            ],
            viewerUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
            turns: [],
            taskInputs: [{ itemId: item.id, objective: INITIATING_OBJECTIVE }],
          }),
        }
      ),
      undefined,
      threadRouteState('task')
    );

    const article = await screen.findByRole('article', {
      name: 'Message from You (You)',
    });
    expect(within(article).getByText(INITIATING_OBJECTIVE)).toBeVisible();
    expect(within(article).queryByText(INITIATING_REQUEST_TEXT)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Details' }));
    const inspector = await screen.findByRole('complementary', { name: 'Run details' });
    const preview = [...inspector.querySelectorAll('pre')].find(
      (node) => node.textContent === INITIATING_REQUEST_TEXT
    );
    expect(preview).toBeTruthy();
    expect(preview?.textContent).toBe(INITIATING_REQUEST_TEXT);
  });

  it('leaves ordinary human JSON verbatim when the initiating-request summary is absent or mismatched', async () => {
    const matched = ItemSchema.parse({
      ...ITEMS[0],
      id: 'it_00000000-0000-7763-afd7-6bec90791ac5',
      text: INITIATING_REQUEST_TEXT,
    });
    const unmatched = ItemSchema.parse({
      ...ITEMS[0],
      id: 'it_00000000-0000-7d02-bceb-2e3812d855a2',
      actor: { kind: 'user', id: 'usr_00000000-0000-73d4-904a-d4c4b905df7c' },
      text: '{"schemaVersion":1,"objective":"leave-verbatim"}',
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        {
          'thread.items': vi
            .fn()
            .mockResolvedValue({ items: [matched, unmatched], nextCursor: null }),
        },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            pendingRequests: [
              {
                requestId: 'uir1',
                state: 'pending',
                resolution: null,
                ending: null,
                disposition: null,
              },
            ],
            viewerUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
            turns: [],
            taskInputs: [
              {
                itemId: 'it_00000000-0000-792a-b057-1c9184591714',
                objective: INITIATING_OBJECTIVE,
              },
            ],
          }),
        }
      ),
      undefined,
      threadRouteState('task')
    );

    const self = await screen.findByRole('article', {
      name: 'Message from You (You)',
    });
    const other = screen.getByRole('article', {
      name: 'Message from Someone',
    });
    expect(within(self).getByText(INITIATING_REQUEST_TEXT)).toBeVisible();
    expect(
      within(other).getByText('{"schemaVersion":1,"objective":"leave-verbatim"}')
    ).toBeVisible();
    expect(screen.queryByText(INITIATING_OBJECTIVE)).not.toBeInTheDocument();
    expect(screen.queryByText('View request details')).not.toBeInTheDocument();
  });

  it('keeps Core-authored frozen outcome input out of the conversation while showing the answer', async () => {
    const envelope = JSON.stringify({
      triggerInput: 'Receive pending request outcomes.',
      pendingOutcomes: [{ request: { question: 'Which summary tone should the simulator use?' } }],
    });
    const input = ItemSchema.parse({
      ...ITEMS[0],
      id: 'it_00000000-0000-7b3e-a44b-d9b7370dfd90',
      actor: {
        kind: 'system',
        id: 'nanocore-pending-request',
        responsibleUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
      },
      text: envelope,
    });
    const answer = ItemSchema.parse({
      ...ITEMS[0],
      id: 'it_00000000-0000-7e9b-99cc-a5622f956ef0',
      type: 'user-input-response',
      causationId: 'it_00000000-0000-7552-bffa-5f2e0a67b337',
      userInputRequestId: 'uir1',
      answers: { tone: ['Concise'] },
      answeredAt: ITEMS[0]!.createdAt,
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({
        'thread.dashboard': vi.fn().mockResolvedValue({
          viewerUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
          turns: [],
        }),
        'thread.items': vi
          .fn()
          .mockResolvedValue({ items: [ITEMS[0], input, answer], nextCursor: null }),
      })
    );
    expect(await screen.findByText('You answered')).toBeVisible();
    expect(screen.getByText('Draft a competitive teardown.')).toBeVisible();
    expect(screen.queryByText(envelope)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('article', { name: 'Message from nanocore-pending-request' })
    ).not.toBeInTheDocument();
  });

  it('applies the same initiating-request projection to self and agent user-message wrappers', async () => {
    const user = userEvent.setup();
    const selfItem = ItemSchema.parse({
      ...ITEMS[0],
      id: 'it_00000000-0000-70b0-bdba-a70f39b377d6',
      text: INITIATING_REQUEST_TEXT,
    });
    const agentItem = ItemSchema.parse({
      ...ITEMS[0],
      id: 'it_00000000-0000-7cbd-897f-c447aa35c4cb',
      actor: {
        kind: 'agent',
        id: 'agent_codex_host',
        responsibleUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
      },
      text: `${INITIATING_REQUEST_TEXT}\n`,
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        {
          'thread.items': vi
            .fn()
            .mockResolvedValue({ items: [selfItem, agentItem], nextCursor: null }),
        },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            pendingRequests: [
              {
                requestId: 'uir1',
                state: 'pending',
                resolution: null,
                ending: null,
                disposition: null,
              },
            ],
            viewerUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
            participants: [{ kind: 'agent', id: 'agent_codex_host', displayName: 'Codex Agent' }],
            turns: [],
            taskInputs: [
              { itemId: selfItem.id, objective: INITIATING_OBJECTIVE },
              { itemId: agentItem.id, objective: INITIATING_OBJECTIVE },
            ],
          }),
        }
      ),
      undefined,
      threadRouteState('task')
    );

    const self = await screen.findByRole('article', {
      name: 'Message from You (You)',
    });
    const agent = screen.getByRole('article', { name: 'Message from Codex Agent' });
    expect(self).toHaveClass('items-end');
    expect(agent).toHaveClass('items-start');
    expect(within(self).getByText(INITIATING_OBJECTIVE)).toBeVisible();
    expect(within(agent).getByText(INITIATING_OBJECTIVE)).toBeVisible();
    expect(within(self).queryByText(INITIATING_REQUEST_TEXT)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Details' }));
    const inspector = await screen.findByRole('complementary', { name: 'Run details' });
    const bodies = [...inspector.querySelectorAll('pre')].map((node) => node.textContent);
    expect(bodies).toContain(INITIATING_REQUEST_TEXT);
    expect(bodies).toContain(`${INITIATING_REQUEST_TEXT}\n`);
  });
});

describe('mode entry and feedback (S8)', () => {
  it('uses the ordinary Chat Mode path for the built-in Quick Chat workspace', async () => {
    const user = userEvent.setup();
    const startTurn = vi.fn();
    const submitConversation = vi.fn().mockResolvedValue(QUICK_CHAT_MODE_RESPONSE);
    const startTaskMode = vi.fn();
    const client = makeClient(
      {
        'thread.read': vi.fn().mockResolvedValue({
          ...THREAD,
          owner: { kind: 'workspace', workspaceId: QUICK_CHAT_WORKSPACE.id },
        }),
        'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
        'workspace.list': vi.fn().mockResolvedValue({
          items: [QUICK_CHAT_WORKSPACE].map((workspace) => ({
            membershipStatus: 'active' as const,
            accessCause: 'membership' as const,
            workspace,
            isOwner: true,
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          })),
        }),
        'turn.start': startTurn,
      },
      {
        'conversation.submit': submitConversation,
        'task.start': startTaskMode,
      }
    );

    renderApp(
      '/w/ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );
    await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'Answer directly');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() =>
      expect(submitConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28',
          threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
          ...{
            input: 'Answer directly',
            targetRef: 'internal-role:assistant',
          },
        })
      )
    );
    expect(startTaskMode).not.toHaveBeenCalled();
    expect(startTurn).not.toHaveBeenCalled();
  });

  it('refreshes only the submitted composer owner after a workspace switch', async () => {
    const user = userEvent.setup();
    const started = deferred<typeof CHAT_MODE_RESPONSE>();
    const submitConversation = vi.fn().mockReturnValue(started.promise);
    const workspaceBThread = {
      ...THREAD,
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' },
      name: 'Workspace B teardown',
      preview: 'Workspace B teardown',
    };
    const workspaceBItem = ItemSchema.parse({
      ...ITEMS[0],
      id: 'it_00000000-0000-7dc6-b838-1e3fce692665',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' },
      turnId: 'tu_00000000-0000-7135-a7d9-4aa63b405497',
      text: 'Workspace B stays authoritative.',
    });
    let accepted = false;
    const sentItem = ItemSchema.parse({
      ...ITEMS[0],
      id: 'it_00000000-0000-7dc6-b838-1e3fce692666',
      turnId: 'tu_00000000-0000-7135-a7d9-4aa63b405498',
      text: 'Continue A',
    });
    const client = makeClient(
      {
        'thread.read': vi
          .fn()
          .mockImplementation(({ workspaceId }: { workspaceId: string; threadId?: string }) =>
            Promise.resolve(
              workspaceId === 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' ? workspaceBThread : THREAD
            )
          ),
        'thread.list': vi.fn().mockImplementation(({ workspaceId }: { workspaceId: string }) =>
          Promise.resolve({
            items: [
              workspaceId === 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6' ? workspaceBThread : THREAD,
            ],
          })
        ),
        'thread.items': vi
          .fn()
          .mockImplementation(({ workspaceId }: { workspaceId: string; threadId?: string }) =>
            Promise.resolve({
              items:
                workspaceId === 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6'
                  ? [workspaceBItem]
                  : accepted
                    ? [...ITEMS, sentItem]
                    : ITEMS,
              nextCursor: null,
            })
          ),
      },
      { 'conversation.submit': submitConversation }
    );
    const queryClient = renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client
    );
    const reads = (op: 'thread.items' | 'thread.dashboard', workspaceId: string) =>
      vi
        .mocked(client.operations[op])
        .mock.calls.filter(
          ([input]) => input.workspaceId === workspaceId && input.threadId === THREAD.id
        ).length;

    await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'Continue A');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() =>
      expect(submitConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
          ...{ input: 'Continue A', targetRef: 'internal-role:assistant' },
        })
      )
    );

    await switchToThread(user, 'Market research', 'Second workspace', 'Workspace B teardown');
    expect(await screen.findByText('Workspace B stays authoritative.')).toBeInTheDocument();
    const a = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
    const b = workspaceBThread.owner.workspaceId;
    const itemsB = reads('thread.items', b);
    const dashboardB = reads('thread.dashboard', b);
    await act(async () => {
      accepted = true;
      started.resolve(CHAT_MODE_RESPONSE);
      await started.promise;
    });

    expect(reads('thread.items', b)).toBe(itemsB);
    expect(reads('thread.dashboard', b)).toBe(dashboardB);
    expect(
      queryClient.getQueryData(
        chatKeys.items(
          'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
          'th_00000000-0000-70a0-9cde-4561f64881c6'
        )
      )
    ).toEqual([workspaceBItem]);
    expect(screen.queryByText("Couldn't send that message. Try again.")).not.toBeInTheDocument();

    const itemsA = reads('thread.items', a);
    await switchToThread(user, 'Second workspace', 'Market research', 'Competitive teardown');
    expect(await screen.findByText('Continue A')).toBeInTheDocument();
    expect(reads('thread.items', a)).toBeGreaterThan(itemsA);
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('');
    expect(submitConversation).toHaveBeenCalledOnce();
  });
});

describe('conversation artifact inspection', () => {
  const reference = ArtifactReferenceItemSchema.parse({
    ...ITEMS[0],
    type: 'artifact-reference',
    id: 'it_00000000-0000-757c-bc4f-599212addef5',
    artifactId: 'ar_00000000-0000-7494-9abc-bc7b8306139b',
    artifactVersion: 1,
    lastMutationRequestId: 'req-artifact',
    title: 'Workspace changes ready for review',
    summary: '1 changed path staged for human review.',
  });
  const artifact = ArtifactSchema.parse({
    id: 'ar_00000000-0000-7494-9abc-bc7b8306139b',
    workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
    threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
    turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
    kind: 'diff',
    title: reference.title,
    status: 'ready',
    summary: reference.summary,
    version: 1,
    content: { format: 'text', body: 'diff --git a/example.txt b/example.txt\n+Reviewed content' },
    contentDigest: `sha256:${'a'.repeat(64)}`,
    lastMutationRequestId: 'req-artifact',
    origin: {
      kind: 'turn-output',
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
      turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
      requestId: 'req-artifact',
    },
    createdAt: reference.createdAt,
    updatedAt: reference.createdAt,
  });

  function retainedVersion(value: typeof artifact) {
    return {
      artifact: value,
      version: {
        workspaceId: value.workspaceId,
        artifactId: value.id,
        artifactVersion: value.version,
        contentDigest: value.contentDigest,
      },
    };
  }

  it('distinguishes saved outputs from file-change records in the side panel and stream', async () => {
    const user = userEvent.setup();
    const path = `src/${'long_file_name_'.repeat(12)}.ts`;
    const file = ItemSchema.parse({
      ...ITEMS[0],
      id: 'it_00000000-0000-7f8f-9ccf-39fc6fcf8be8',
      type: 'file-change',
      path,
      changeKind: 'modified',
    });
    const duplicate = ArtifactReferenceItemSchema.parse({
      ...reference,
      id: 'it_00000000-0000-7ebc-9433-5c60d4670618',
      lastMutationRequestId: 'req-artifact-again',
    });
    const laterVersion = ArtifactReferenceItemSchema.parse({
      ...reference,
      id: 'it_00000000-0000-7696-a90c-ad8b3e75d0d1',
      artifactVersion: 2,
      title: 'Workspace changes after revision',
      lastMutationRequestId: 'req-artifact-v2',
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({
        'thread.items': vi.fn().mockResolvedValue({
          items: [reference, duplicate, laterVersion, file],
          nextCursor: null,
        }),
      })
    );
    await user.click(await screen.findByRole('button', { name: 'Details' }));
    const panel = await screen.findByRole('complementary', { name: 'Run details' });
    expect(await within(panel).findByText('Saved output · Version 1')).toBeInTheDocument();
    expect(within(panel).getAllByText('Saved output · Version 1')).toHaveLength(1);
    expect(within(panel).getAllByText('Saved output · Version 2')).toHaveLength(1);
    expect(within(panel).getByText('File change · modified')).toBeInTheDocument();
    expect(within(panel).getByText(reference.title)).toBeVisible();
    expect(within(panel).getByText(laterVersion.title)).toBeVisible();
    expect(within(panel).getByText(path)).toBeVisible();
    expect(screen.getAllByText('Saved output · Version 1')).toHaveLength(3);
    expect(screen.getAllByText('Saved output · Version 2')).toHaveLength(2);
    expect(screen.getAllByText('File change · modified')).toHaveLength(1);
  });

  it('opens the referenced content from both the stream and side panel only on demand', async () => {
    const user = userEvent.setup();
    const readVersion = vi.fn().mockResolvedValue(retainedVersion(artifact));
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({
        'thread.items': vi.fn().mockResolvedValue({ items: [reference], nextCursor: null }),
        'artifact.version-read': readVersion,
      })
    );
    await screen.findAllByText(reference.title);
    expect(readVersion).not.toHaveBeenCalled();
    await user.click(screen.getAllByRole('button', { name: 'View content' })[0]);
    const dialog = await screen.findByRole('dialog', { name: reference.title });
    expect(await within(dialog).findByText(/Reviewed content/)).toBeInTheDocument();
    expect(readVersion).toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      artifactId: 'ar_00000000-0000-7494-9abc-bc7b8306139b',
      artifactVersion: 1,
    });
    expect(within(dialog).getByText('Version 1')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await user.click(screen.getByRole('button', { name: 'Details' }));
    await user.click(
      within(screen.getByRole('complementary', { name: 'Run details' })).getByRole('button', {
        name: 'View content',
      })
    );
    expect(await screen.findByRole('dialog', { name: reference.title })).toBeInTheDocument();
  });

  it('shows load failure with retry and a version list when that version is not retained', async () => {
    const user = userEvent.setup();
    const readVersion = vi
      .fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockRejectedValueOnce(new ApiCallError(404, 'not retained'));
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({
        'thread.items': vi.fn().mockResolvedValue({ items: [reference], nextCursor: null }),
        'artifact.version-read': readVersion,
        'artifact.read': vi.fn().mockResolvedValue({
          ...artifact,
          version: 2,
          content: { format: 'text', body: 'Newer head only' },
        }),
      })
    );
    await user.click((await screen.findAllByRole('button', { name: 'View content' }))[0]);
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText("Couldn't load that artifact.")).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: /Try again/i }));
    expect(
      await within(dialog).findByRole('link', { name: "Open the output's version list" })
    ).toHaveAttribute(
      'href',
      '/artifacts?workspaceId=ws_00000000-0000-7b10-9af8-12fd37a880e0&artifact=ar_00000000-0000-7494-9abc-bc7b8306139b'
    );
    expect(within(dialog).queryByText(/Reviewed content/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/Newer head only/)).not.toBeInTheDocument();
  });

  it('opens the retained exact version when the artifact head has moved on', async () => {
    const user = userEvent.setup();
    const historical = {
      ...artifact,
      version: 1,
      content: { format: 'text' as const, body: 'Exact retained version' },
    };
    const readVersion = vi.fn().mockResolvedValue(retainedVersion(historical));
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({
        'thread.items': vi.fn().mockResolvedValue({ items: [reference], nextCursor: null }),
        'artifact.version-read': readVersion,
        'artifact.read': vi.fn().mockResolvedValue({
          ...artifact,
          version: 2,
          content: { format: 'text', body: 'Newer head only' },
        }),
      })
    );
    await user.click((await screen.findAllByRole('button', { name: 'View content' }))[0]);
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Exact retained version')).toBeInTheDocument();
    expect(within(dialog).queryByText('Newer head only')).not.toBeInTheDocument();
    expect(readVersion).toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      artifactId: artifact.id,
      artifactVersion: 1,
    });
  });
  it('opens the exact result link and sends a text follow-up from the same task thread', async () => {
    const user = userEvent.setup();
    const submit = vi.fn().mockResolvedValue(CHAT_MODE_RESPONSE);
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({ items: [reference], nextCursor: null }),
        },
        { 'conversation.submit': submit }
      ),
      undefined,
      { threadActivity: 'task' }
    );
    await screen.findByText(reference.title);
    expect(screen.getByRole('link', { name: 'Open version 1' })).toHaveAttribute(
      'href',
      '/artifacts?workspaceId=ws_00000000-0000-7b10-9af8-12fd37a880e0&artifact=ar_00000000-0000-7494-9abc-bc7b8306139b&version=1'
    );
    await user.click(screen.getByRole('button', { name: 'Follow up' }));
    const message = screen.getByRole('textbox', { name: 'Message' });
    expect(message).toHaveFocus();
    await user.type(message, 'The diff misses the error case.');
    const sendButton = screen.getByRole('button', { name: 'Send message' });
    await waitFor(() => expect(sendButton).toBeEnabled());
    await user.click(sendButton);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
        input: 'The diff misses the error case.',
        targetRef: 'warm-worker:agent_codex_host:default',
        artifactRefs: [],
      })
    );
  });

  it('uses the composer unavailable reason for follow-up and restores the action on reconnect', async () => {
    const user = userEvent.setup();
    const meta = vi.fn().mockRejectedValue(new Error('down'));
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({
        meta,
        'thread.items': vi.fn().mockResolvedValue({ items: [reference], nextCursor: null }),
      }),
      undefined,
      { threadActivity: 'task' }
    );
    await screen.findByText(reference.title);
    const message = screen.getByRole('textbox', { name: 'Message' });
    await waitFor(() => expect(message).toBeDisabled(), { timeout: 3000 });
    const followUp = screen.getByRole('button', { name: 'Follow up' });
    expect(followUp).toBeDisabled();
    const reasonId = followUp.getAttribute('aria-describedby');
    expect(reasonId).toBeTruthy();
    expect(document.getElementById(reasonId as string)).toHaveTextContent(
      'OpenKit needs a connection.'
    );
    expect(screen.getByRole('link', { name: 'Open version 1' })).toBeInTheDocument();
    await user.click(followUp);
    expect(message).not.toHaveFocus();

    meta.mockResolvedValue({});
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(message).toBeEnabled(), { timeout: 3000 });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Follow up' })).toBeEnabled());
    expect(screen.queryByText('OpenKit needs a connection.')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Follow up' }));
    expect(message).toHaveFocus();
  });

  /** The recorded patch of files that Core compared with an empty directory. */
  const CONTENT_PATCH = 'diff --git a/example.txt b/example.txt\n@@ -0,0 +1 @@\n+new line\n';
  const CONTENT_PATHS = [{ path: 'example.txt', status: 'added' as const, binary: false }];

  it.each([
    ['since_last_accepted', ORDINARY_DIFF, ORDINARY_DIFF_PATHS],
    ['accepted_unknown', CONTENT_PATCH, CONTENT_PATHS],
    ['no answer', ORDINARY_DIFF, ORDINARY_DIFF_PATHS],
  ])(
    'makes recorded workspace paths and patch readable without treating the snapshot as a current decision (%s)',
    async (scope, recordedPatch, changedPaths) => {
      const user = userEvent.setup();
      const readReview = vi.fn().mockResolvedValue({
        comparisonScope: scope === 'no answer' ? 'since_last_accepted' : scope,
      });
      if (scope === 'no answer') readReview.mockRejectedValueOnce(new Error('down'));
      const body = JSON.stringify({
        changeSet: {
          id: 'cs1',
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          resourceId: 'default',
          materializationRecordId: 'mat1',
          inputSnapshotId: 'snap1',
          strategy: 'git',
          base: { commit: 'abc', contentDigest: null },
          head: { commit: 'def', contentDigest: null },
          changedPaths,
          patch: { ref: 'artifact://patch', digest: 'sha256:patch', bytes: 8 },
          bundle: null,
          artifactIds: ['ar_00000000-0000-7494-9abc-bc7b8306139b'],
          evidenceRefs: [],
          redaction: { status: 'redacted', notes: [] },
          createdAt: reference.createdAt,
        },
        patchPayload: {
          mediaType: 'text/x-diff',
          text: recordedPatch,
          bytes: recordedPatch.length,
          digest: 'sha256:patch',
        },
        review: {
          id: 'review1',
          changeSetId: 'cs1',
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          status: 'pending',
          staging: { strategy: 'git_worktree', ref: 'staging://review1', branch: null },
          diffSummary: { filesChanged: 1, additions: 1, deletions: 0 },
          riskSummary: 'One changed path.',
          validation: [],
          actionCenterRowId: 'ws_00000000-0000-760b-95ac-b784a71280a8:review1',
          createdAt: reference.createdAt,
          updatedAt: reference.createdAt,
        },
      });
      renderApp(
        '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
        makeClient({
          'thread.items': vi.fn().mockResolvedValue({ items: [reference], nextCursor: null }),
          'artifact.version-read': vi
            .fn()
            .mockResolvedValue(retainedVersion({ ...artifact, content: { format: 'json', body } })),
          'sync.review-read': readReview,
        })
      );
      await user.click((await screen.findAllByRole('button', { name: 'View content' }))[0]);
      const dialog = await screen.findByRole('dialog');
      const patchAsRecorded = () =>
        within(dialog).findByText(
          (_, node) => node?.tagName === 'PRE' && node.textContent === recordedPatch
        );
      if (scope === 'no answer') {
        expect(await within(dialog).findByText('Recorded patch')).toBeInTheDocument();
        expect(await patchAsRecorded()).toBeInTheDocument();
        expect(within(dialog).getByText('docs/gone.md')).toBeInTheDocument();
        expect(dialog).toHaveTextContent(
          'OpenKit cannot say here what these files were compared with'
        );
        expect(dialog).not.toHaveTextContent('here now');
        expect(within(dialog).queryByText('deleted')).not.toBeInTheDocument();
        await user.click(within(dialog).getByRole('button', { name: 'Try again' }));
      }
      if (scope === 'accepted_unknown') {
        const content = await within(dialog).findByRole('list', {
          name: 'Content of the files here now',
        });
        expect(content).toHaveTextContent('example.txtnew line');
        expect(within(dialog).queryByText('added')).not.toBeInTheDocument();
      } else {
        expect(
          await within(dialog).findByText('Changes since the last accepted state.')
        ).toBeInTheDocument();
        expect(within(dialog).getByText('deleted')).toBeInTheDocument();
        expect(await patchAsRecorded()).toBeInTheDocument();
      }
      expect(within(dialog).getByText('Type: Workspace change review')).toBeInTheDocument();
      expect(
        within(dialog).getByText(/Current review decisions are available in Workspace changes/)
      ).toBeInTheDocument();
      expect(within(dialog).queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument();
    }
  );
});

describe('approval decision evidence', () => {
  const decision = ItemSchema.parse({
    ...ITEMS[0],
    id: 'it_00000000-0000-7e60-a164-5c61d0b124bc',
    type: 'approval-decision',
    actor: { kind: 'user', id: 'usr_00000000-0000-7706-800d-9f6504ae7325' },
    approvalRequestId: 'ap1',
    causationId: 'it_00000000-0000-7570-9913-dd37f2bda2fe',
    decision: 'denied',
    decidedAt: '2026-07-21T00:00:03.000Z',
  });

  it('uses the recorded human identity and time without guessing a reason or client', async () => {
    const human = ItemSchema.parse({
      ...decision,
      actor: { kind: 'user', id: 'usr_00000000-0000-7706-800d-9f6504ae7325' },
      causationId: 'req-denial',
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({ items: [...ITEMS, human], nextCursor: null }),
        },
        {
          'thread.dashboard': vi.fn().mockResolvedValue({
            turns: [],
            pendingRequests: [
              {
                requestId: 'uir1',
                state: 'pending',
                resolution: null,
                ending: null,
                disposition: null,
              },
            ],
            viewerUserId: 'usr_00000000-0000-7ae3-81c6-235923895900',
            participants: [
              {
                kind: 'user',
                id: 'usr_00000000-0000-7706-800d-9f6504ae7325',
                displayName: 'Alex Chen',
              },
            ],
          }),
        }
      )
    );
    expect(await screen.findByText('by Alex Chen')).toBeInTheDocument();
    expect(screen.getByText('Decision time')).toBeInTheDocument();
    expect(screen.getByText('No reason was recorded.')).toBeInTheDocument();
    expect(screen.getByText('Not recorded')).toBeInTheDocument();
    expect(screen.getByText('User decision')).toBeInTheDocument();
  });

  it('distinguishes an automatic policy grant from human approval and recovery', async () => {
    const grant = ItemSchema.parse({
      ...decision,
      actor: { kind: 'system', id: 'nanocore-repo-push-policy', responsibleUserId: null },
      decision: 'granted',
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient({
        'thread.items': vi.fn().mockResolvedValue({ items: [...ITEMS, grant], nextCursor: null }),
      })
    );
    expect(await screen.findByText('Repository push policy')).toBeInTheDocument();
    expect(
      screen.getByText('Automatically granted by the repository push policy.')
    ).toBeInTheDocument();
    expect(screen.queryByText('Inherited timestamp')).not.toBeInTheDocument();
  });
});

it('closes the inspector from inside and returns focus to its toggle', async () => {
  const user = userEvent.setup();
  renderApp(
    '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
    makeClient({
      'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
    })
  );
  const toggle = await screen.findByRole('button', { name: 'Details' });
  await user.click(toggle);
  const panel = await screen.findByRole('complementary', { name: 'Run details' });
  expect(panel).toHaveClass('w-full', '@min-[47rem]/thread:w-60');
  const close = within(panel).getByRole('button', { name: 'Close run details' });
  expect(close).toHaveClass('ok-action-icon');
  close.focus();
  expect(screen.queryByRole('tooltip', { name: 'Close run details' })).not.toBeInTheDocument();
  await user.click(close);
  expect(screen.queryByRole('complementary', { name: 'Run details' })).not.toBeInTheDocument();
  expect(toggle).toHaveFocus();
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await user.click(toggle);
  expect(screen.getByRole('complementary', { name: 'Run details' })).toBeInTheDocument();
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
});

const WORKER_STORAGE_REF = 'wst_00000000-0000-70fd-914d-b51e699cd632';
const WORKER_LAYOUT_DIGEST = `sha256:${'e'.repeat(64)}`;
const WORKER_ENVIRONMENT = {
  attachmentGeneration: 1,
  contributors: [
    {
      attachmentGeneration: 1,
      createdAt: '2026-09-16T14:24:10.747Z',
      goalId: null,
      purpose: 'work' as const,
      responsibleUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
      taskId: null,
      threadId: THREAD.id,
    },
  ],
  createdAt: '2026-09-16T14:24:10.746Z',
  layout: {
    family: 'openkit-worker',
    version: '1',
    uid: 1000,
    gid: 1000,
    workingDirectory: '/tmp/openkit-bootstrap',
    platform: { architecture: 'arm64', os: 'linux' },
    targets: [{ target: '/workspace' }, { target: '/sandbox' }],
  },
  layoutDigest: WORKER_LAYOUT_DIGEST,
  revision: 4,
  state: 'idle' as const,
  storageRef: WORKER_STORAGE_REF,
  updatedAt: '2026-09-16T15:05:28.713Z',
  workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
};

async function chooseNewTaskWorker(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: /Conversation agent/ }));
  await user.click(await screen.findByRole('option', { name: 'New task worker' }));
}

function workerSelectRequest(
  threadId: string,
  environment: Pick<
    typeof WORKER_ENVIRONMENT,
    'revision' | 'layoutDigest' | 'storageRef'
  > = WORKER_ENVIRONMENT
) {
  return {
    adjudicatedThreadIds: [],
    expectedRevision: environment.revision,
    goalId: null,
    layoutDigest: environment.layoutDigest,
    purpose: 'work' as const,
    storageRef: environment.storageRef,
    taskId: null,
    threadId,
  };
}

function sandboxButton() {
  return screen.getByRole('button', { name: /Sandbox/, expanded: false });
}

function workerEnvironmentOptionName(sourceLabel: string, occupancy: string, createdAt: string) {
  return `${sourceLabel} · ${occupancy} · Created ${new Date(createdAt).toLocaleString(undefined, { timeZoneName: 'short' })}`;
}

async function chooseRetainedEnvironment(
  user: ReturnType<typeof userEvent.setup>,
  optionName = workerEnvironmentOptionName(
    'Competitive teardown',
    'Idle',
    WORKER_ENVIRONMENT.createdAt
  )
) {
  await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
  const details = screen.getByText('Advanced settings').closest('details');
  expect(details).toBeInstanceOf(HTMLDetailsElement);
  expect((details as HTMLDetailsElement).open).toBe(false);
  await user.click(screen.getByText('Advanced settings'));
  await user.click(screen.getByRole('button', { name: /Sandbox/, expanded: false }));
  await user.click(await screen.findByRole('option', { name: optionName }));
  screen.getByRole('button', { name: /Sandbox/, expanded: false }).focus();
  await user.keyboard('{Escape}');
}

describe('Worker environment Advanced choice', () => {
  it('omits a new-environment choice and does not list or select retained storage', async () => {
    const user = userEvent.setup();
    const listWorkerEnvironments = vi.fn();
    const selectWorkerEnvironment = vi.fn();
    const submitConversation = vi.fn().mockResolvedValue({
      ...CHAT_MODE_RESPONSE,
      targetRef: 'new-task-worker',
    });
    const client = makeClient(
      { 'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }) },
      {
        'worker-environment.list': listWorkerEnvironments,
        'worker-environment.select': selectWorkerEnvironment,
        'conversation.submit': submitConversation,
      }
    );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client,
      undefined,
      threadRouteState('task')
    );
    await chooseNewTaskWorker(user);
    await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'Fresh worker');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() =>
      expect(submitConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
          ...{
            input: 'Fresh worker',
            targetRef: 'new-task-worker',
          },
        })
      )
    );
    expect(submitConversation.mock.calls[0]?.[0]).not.toHaveProperty('workerStorageChoice');
    expect(listWorkerEnvironments).not.toHaveBeenCalled();
    expect(selectWorkerEnvironment).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /environment/i })).not.toBeInTheDocument();
  });

  it('labels occupancy from Thread names and shows independent-review as lineage, not Task purpose', async () => {
    const user = userEvent.setup();
    const attachedRef = 'wst_00000000-0000-77bf-8428-f147a9737e89';
    const attachedThread = {
      ...THREAD,
      id: 'th_00000000-0000-7f90-a51d-ce0a575ee74f',
      name: 'Goal closeout',
      preview: 'Goal closeout',
    };
    const attached = {
      ...WORKER_ENVIRONMENT,
      contributors: [
        {
          ...WORKER_ENVIRONMENT.contributors[0]!,
          purpose: 'independent-review' as const,
          threadId: attachedThread.id,
        },
      ],
      state: 'attached' as const,
      storageRef: attachedRef,
    };
    const selectWorkerEnvironment = vi.fn().mockResolvedValue({ selected: attached });
    const listWorkerEnvironments = vi.fn().mockResolvedValue({
      items: [WORKER_ENVIRONMENT, attached],
      nextCursor: null,
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
          'thread.list': vi.fn().mockResolvedValue({ items: [THREAD, attachedThread] }),
        },
        {
          'worker-environment.list': listWorkerEnvironments,
          'worker-environment.select': selectWorkerEnvironment,
        }
      ),
      undefined,
      threadRouteState('task')
    );
    await chooseNewTaskWorker(user);
    await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
    await user.click(screen.getByText('Advanced settings'));
    await user.click(sandboxButton());
    expect(
      await screen.findByRole('option', {
        name: workerEnvironmentOptionName(
          'Competitive teardown',
          'Idle',
          WORKER_ENVIRONMENT.createdAt
        ),
      })
    ).toBeInTheDocument();
    const attachedName = workerEnvironmentOptionName(
      'Goal closeout',
      'Attached',
      attached.createdAt
    );
    expect(screen.getByRole('option', { name: attachedName })).toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: attachedName }));
    expect(screen.getByText('Independent review from Goal closeout')).toBeInTheDocument();
    await waitFor(() =>
      expect(selectWorkerEnvironment).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        ...workerSelectRequest('th_00000000-0000-70a0-9cde-4561f64881c6', attached),
      })
    );
    expect(screen.queryByText('Eligible')).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(WORKER_LAYOUT_DIGEST);
    expect(document.body).not.toHaveTextContent(WORKER_STORAGE_REF);
    expect(document.body).not.toHaveTextContent(attachedRef);
    expect(document.body).not.toHaveTextContent('th_00000000-0000-7f90-a51d-ce0a575ee74f');
  });

  it('previews select on an existing Thread then forwards the exact choice without a send-time select', async () => {
    const user = userEvent.setup();
    const listWorkerEnvironments = vi
      .fn()
      .mockResolvedValue({ items: [WORKER_ENVIRONMENT], nextCursor: null });
    const selectWorkerEnvironment = vi.fn().mockResolvedValue({ selected: WORKER_ENVIRONMENT });
    const submitConversation = vi.fn().mockResolvedValue({
      ...CHAT_MODE_RESPONSE,
      targetRef: 'new-task-worker',
    });
    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
        'thread.list': vi.fn().mockResolvedValue({ items: [THREAD] }),
      },
      {
        'worker-environment.list': listWorkerEnvironments,
        'worker-environment.select': selectWorkerEnvironment,
        'conversation.submit': submitConversation,
      }
    );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client,
      undefined,
      threadRouteState('task')
    );
    await chooseNewTaskWorker(user);
    await chooseRetainedEnvironment(user);
    await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
    await waitFor(() =>
      expect(selectWorkerEnvironment).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        ...workerSelectRequest('th_00000000-0000-70a0-9cde-4561f64881c6'),
      })
    );
    expect(sandboxButton()).toHaveTextContent(
      workerEnvironmentOptionName('Competitive teardown', 'Idle', WORKER_ENVIRONMENT.createdAt)
    );
    expect(screen.getByText('Idle')).toBeInTheDocument();
    expect(
      screen.getByText('Preview passed. Task permissions are checked again when you send.')
    ).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(WORKER_STORAGE_REF);
    expect(document.body).not.toHaveTextContent('/tmp/openkit-bootstrap');
    expect(document.body).not.toHaveTextContent(WORKER_LAYOUT_DIGEST);
    await user.keyboard('{Escape}');
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Reuse worker');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() =>
      expect(submitConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
          ...{
            input: 'Reuse worker',
            targetRef: 'new-task-worker',
            workerStorageChoice: {
              expectedRevision: 4,
              kind: 'selected',
              purpose: 'work',
              storageRef: WORKER_STORAGE_REF,
            },
          },
        })
      )
    );
    expect(submitConversation.mock.calls[0]?.[0]).not.toHaveProperty(
      'workerEnvironmentLayoutDigest'
    );
    expect(selectWorkerEnvironment).toHaveBeenCalledTimes(1);
    expect(selectWorkerEnvironment.mock.invocationCallOrder[0]).toBeLessThan(
      submitConversation.mock.invocationCallOrder[0] ?? 0
    );
  });

  it('tells a starter that send checks permission and retries the exact submit after transport failure', async () => {
    const user = userEvent.setup();
    const createThread = vi
      .fn()
      .mockResolvedValue({ ...THREAD, id: 'th_00000000-0000-75c2-bada-0a01c17d153e' });
    const listWorkerEnvironments = vi
      .fn()
      .mockResolvedValue({ items: [WORKER_ENVIRONMENT], nextCursor: null });
    const selectWorkerEnvironment = vi.fn();
    const submitConversation = vi.fn().mockRejectedValue(new TypeError('Connection lost'));
    const client = makeClient(
      {
        'thread.create': createThread,
        'artifact.list': vi.fn().mockResolvedValue({
          items: [
            { id: 'ar_00000000-0000-7fcd-91a3-6acf6c2aee4e', version: 2, title: 'Existing brief' },
          ],
        }),
        'thread.read': vi
          .fn()
          .mockResolvedValue({ ...THREAD, id: 'th_00000000-0000-75c2-bada-0a01c17d153e' }),
        'thread.list': vi.fn().mockResolvedValue({ items: [THREAD] }),
      },
      {
        'worker-environment.list': listWorkerEnvironments,
        'worker-environment.select': selectWorkerEnvironment,
        'conversation.submit': submitConversation,
      }
    );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-75c2-bada-0a01c17d153e',
      client,
      undefined,
      threadRouteState('task')
    );
    await chooseNewTaskWorker(user);
    await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
    await user.click(screen.getByText('Advanced settings'));
    await user.click(sandboxButton());
    const retainedName = workerEnvironmentOptionName(
      'Competitive teardown',
      'Idle',
      WORKER_ENVIRONMENT.createdAt
    );
    expect(await screen.findByRole('option', { name: retainedName })).toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: retainedName }));
    expect(
      await screen.findByText('Preview passed. Task permissions are checked again when you send.')
    ).toBeInTheDocument();
    expect(selectWorkerEnvironment).toHaveBeenCalledTimes(1);
    await user.click(await screen.findByRole('button', { name: 'Existing brief' }));
    await user.keyboard('{Escape}');
    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'Starter reuse');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByText(unknownOutcome.message)).toBeInTheDocument();
    expect(createThread).not.toHaveBeenCalled();
    expect(selectWorkerEnvironment).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Starter reuse');
    expect(submitConversation).toHaveBeenCalledTimes(1);
    const original = structuredClone(submitConversation.mock.calls[0]);
    expect(original[0].requestId).toEqual(expect.any(String));
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeDisabled();
    await repeatChange(user);
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
    expect(submitConversation.mock.calls[1]).toEqual(original);
    expect(submitConversation.mock.calls[1]?.[0]).toMatchObject({
      input: 'Starter reuse',
      artifactRefs: [{ artifactId: 'ar_00000000-0000-7fcd-91a3-6acf6c2aee4e', artifactVersion: 2 }],
      requestId: original[0].requestId,
      targetRef: 'new-task-worker',
      workerStorageChoice: {
        expectedRevision: 4,
        kind: 'selected',
        purpose: 'work',
        storageRef: WORKER_STORAGE_REF,
      },
    });
    expect(createThread).not.toHaveBeenCalled();
    expect(selectWorkerEnvironment).toHaveBeenCalledTimes(1);
  });

  it.each([
    '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-75c2-bada-0a01c17d153e',
    '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
  ])(
    'starts a fresh request only on explicit Send from %s after definitive Chat cancellation and retries that identity after transport uncertainty',
    async (path) => {
      const user = userEvent.setup();
      const threadId = path.endsWith('th_00000000-0000-75c2-bada-0a01c17d153e')
        ? 'th_00000000-0000-75c2-bada-0a01c17d153e'
        : 'th_00000000-0000-70a0-9cde-4561f64881c6';
      const submitConversation = vi
        .fn()
        .mockRejectedValueOnce(
          await coreFailure(499, 'provider_call_aborted', 'Private cancellation detail')
        )
        .mockRejectedValue(new TypeError('Private transport detail'));
      renderApp(
        path,
        makeClient(
          {
            'thread.read': vi.fn().mockResolvedValue({ ...THREAD, id: threadId }),
            'thread.list': vi.fn().mockResolvedValue({ items: [THREAD] }),
            'artifact.list': vi.fn().mockResolvedValue({
              items: [
                {
                  id: 'ar_00000000-0000-7fcd-91a3-6acf6c2aee4e',
                  version: 2,
                  title: 'Existing brief',
                },
              ],
            }),
          },
          {
            'conversation.submit': submitConversation,
            'conversation.targets': vi.fn().mockResolvedValue({
              ...CONVERSATION_TARGET,
              targets: CONVERSATION_TARGET.targets.map((target) => ({
                ...target,
                logicalModels: [
                  ...target.logicalModels,
                  { id: 'alternate', label: 'Alternate model', capabilities: ['chat'] },
                ],
              })),
            }),
            'worker-environment.list': vi
              .fn()
              .mockResolvedValue({ items: [WORKER_ENVIRONMENT], nextCursor: null }),
            'worker-environment.select': vi
              .fn()
              .mockResolvedValue({ selected: WORKER_ENVIRONMENT }),
          }
        ),
        undefined,
        threadRouteState('task')
      );
      await user.click(await screen.findByRole('button', { name: /Conversation agent/ }));
      await user.click(await screen.findByRole('option', { name: 'Assistant' }));
      await user.click(await screen.findByRole('button', { name: /Model$/ }));
      await user.click(await screen.findByRole('option', { name: 'Alternate model' }));
      await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
      await user.click(await screen.findByRole('button', { name: 'Existing brief' }));
      await user.keyboard('{Escape}');
      await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Original Chat draft');
      await user.click(screen.getByRole('button', { name: 'Send message' }));
      const cancellationExplanation = (
        await screen.findByText(/This run was stopped|Couldn't send that message/)
      ).textContent;
      expect(submitConversation).toHaveBeenCalledTimes(1);
      expect(submitConversation.mock.calls[0]?.[0]).toMatchObject({
        requestId: expect.any(String),
        targetRef: 'internal-role:assistant',
        logicalModelId: 'alternate',
      });
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Original Chat draft');
      expect(
        await screen.findByRole('button', { name: /Alternate model.*Model$/ })
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Remove Existing brief' })).toBeInTheDocument();
      const originalId = submitConversation.mock.calls[0][0].requestId;
      expect(document.body).not.toHaveTextContent('Private cancellation detail');

      // The cancelled request remains retained while the user prepares different, valid Worker work.
      await user.clear(screen.getByRole('textbox', { name: 'Message' }));
      await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Replacement work');
      await chooseNewTaskWorker(user);
      await chooseRetainedEnvironment(user);
      expect(submitConversation).toHaveBeenCalledTimes(1);
      await user.click(screen.getByRole('button', { name: 'Send message' }));
      expect(await screen.findByText(unknownOutcome.message)).toBeInTheDocument();
      expect(submitConversation).toHaveBeenCalledTimes(2);
      const freshDraft = {
        input: 'Replacement work',
        targetRef: 'new-task-worker',
        logicalModelId: 'alternate',
        artifactRefs: [
          { artifactId: 'ar_00000000-0000-7fcd-91a3-6acf6c2aee4e', artifactVersion: 2 },
        ],
        requestId: expect.any(String),
        workerStorageChoice: {
          expectedRevision: 4,
          kind: 'selected',
          purpose: 'work',
          storageRef: WORKER_STORAGE_REF,
        },
      };
      expect(submitConversation.mock.calls[1]).toEqual([
        {
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
          threadId: threadId,
          ...freshDraft,
        },
      ]);
      expect(cancellationExplanation).toBe('This run was stopped. Send starts a new run.');
      const fresh = structuredClone(submitConversation.mock.calls[1]);
      expect(fresh[0].requestId).not.toBe(originalId);
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Replacement work');
      expect(document.body).not.toHaveTextContent('Private transport detail');
      await repeatChange(user);
      await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(3));
      expect(submitConversation.mock.calls[2]).toEqual(fresh);
    }
  );

  it('keeps a stale retained choice after server send denial and does not substitute a new environment', async () => {
    const user = userEvent.setup();
    const listWorkerEnvironments = vi
      .fn()
      .mockResolvedValue({ items: [WORKER_ENVIRONMENT], nextCursor: null });
    const selectWorkerEnvironment = vi.fn().mockResolvedValue({ selected: WORKER_ENVIRONMENT });
    const submitConversation = vi
      .fn()
      .mockRejectedValue(
        await coreFailure(409, 'revision_conflict', 'Worker environment revision changed.')
      );
    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
        'thread.list': vi.fn().mockResolvedValue({ items: [THREAD] }),
      },
      {
        'worker-environment.list': listWorkerEnvironments,
        'worker-environment.select': selectWorkerEnvironment,
        'conversation.submit': submitConversation,
      }
    );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client,
      undefined,
      threadRouteState('task')
    );
    await chooseNewTaskWorker(user);
    await chooseRetainedEnvironment(user);
    const input = screen.getByRole('textbox', { name: 'Message' });
    await user.type(input, 'Stale reuse');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This record changed. Check the latest version.'
    );
    expect(document.body).not.toHaveTextContent('Worker environment revision changed.');
    expect(document.body).not.toHaveTextContent("couldn't confirm");
    expect(screen.queryByRole('button', { name: 'Check' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeVisible();
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    expect(selectWorkerEnvironment).toHaveBeenCalledTimes(1);
    expect(submitConversation.mock.calls[0]?.[0]).toMatchObject({
      input: 'Stale reuse',
      workerStorageChoice: {
        expectedRevision: 4,
        kind: 'selected',
        purpose: 'work',
        storageRef: WORKER_STORAGE_REF,
      },
    });
    expect(input).toHaveValue('Stale reuse');
    expect(document.body).not.toHaveTextContent('revision_conflict');
    await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
    expect(sandboxButton()).toHaveTextContent(
      workerEnvironmentOptionName('Competitive teardown', 'Idle', WORKER_ENVIRONMENT.createdAt)
    );
  });

  it('shows idle occupancy with the actual select denial on an existing Thread', async () => {
    const user = userEvent.setup();
    const listWorkerEnvironments = vi
      .fn()
      .mockResolvedValue({ items: [WORKER_ENVIRONMENT], nextCursor: null });
    const selectWorkerEnvironment = vi.fn().mockRejectedValue(
      new ApiCallError(403, 'Current deployment administrator authority is required.', {
        code: 'deployment_admin_required',
      })
    );
    const client = makeClient(
      {
        'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
        'thread.list': vi.fn().mockResolvedValue({ items: [THREAD] }),
      },
      {
        'worker-environment.list': listWorkerEnvironments,
        'worker-environment.select': selectWorkerEnvironment,
      }
    );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client,
      undefined,
      threadRouteState('task')
    );
    await chooseNewTaskWorker(user);
    await chooseRetainedEnvironment(user);
    await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
    expect(await screen.findByText('Idle')).toBeInTheDocument();
    expect(
      await screen.findByText('Current deployment administrator authority is required.')
    ).toBeInTheDocument();
    expect(screen.queryByText('Eligible')).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('deployment_admin_required');
    expect(selectWorkerEnvironment).toHaveBeenCalledTimes(1);
    expect(selectWorkerEnvironment).toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      ...workerSelectRequest('th_00000000-0000-70a0-9cde-4561f64881c6'),
    });
  });

  it('preserves the selected retained environment when inventory order changes', async () => {
    const user = userEvent.setup();
    const otherRef = 'wst_00000000-0000-77bf-8428-f147a9737e89';
    const otherThread = {
      ...THREAD,
      id: 'th_00000000-0000-7f90-a51d-ce0a575ee74f',
      name: 'Goal closeout',
      preview: 'Goal closeout',
    };
    const other = {
      ...WORKER_ENVIRONMENT,
      contributors: [
        {
          ...WORKER_ENVIRONMENT.contributors[0]!,
          threadId: otherThread.id,
        },
      ],
      storageRef: otherRef,
    };
    const listWorkerEnvironments = vi
      .fn()
      .mockResolvedValueOnce({ items: [WORKER_ENVIRONMENT, other], nextCursor: null })
      .mockResolvedValue({ items: [other], nextCursor: null });
    const selectWorkerEnvironment = vi.fn().mockResolvedValue({ selected: WORKER_ENVIRONMENT });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
          'thread.list': vi.fn().mockResolvedValue({ items: [THREAD, otherThread] }),
        },
        {
          'worker-environment.list': listWorkerEnvironments,
          'worker-environment.select': selectWorkerEnvironment,
        }
      ),
      undefined,
      threadRouteState('task')
    );
    await chooseNewTaskWorker(user);
    await chooseRetainedEnvironment(user);
    await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
    expect(sandboxButton()).toHaveTextContent(
      workerEnvironmentOptionName('Competitive teardown', 'Idle', WORKER_ENVIRONMENT.createdAt)
    );
    await user.click(screen.getByText('Advanced settings'));
    await waitFor(() => expect(listWorkerEnvironments).toHaveBeenCalledTimes(2));
    await user.click(sandboxButton());
    expect(
      screen.getByRole('option', {
        name: workerEnvironmentOptionName('Goal closeout', 'Idle', other.createdAt),
      })
    ).toBeInTheDocument();
    const retainedName = workerEnvironmentOptionName(
      'Competitive teardown',
      'Idle',
      WORKER_ENVIRONMENT.createdAt
    );
    expect(screen.getByRole('option', { name: retainedName })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(selectWorkerEnvironment).toHaveBeenCalledTimes(1);
  });

  it('distinguishes same-source retained environments by recorded creation time', async () => {
    const user = userEvent.setup();
    const laterAt = '2026-09-16T16:40:22.100Z';
    const laterRef = 'wst_00000000-0000-77bf-8428-f147a9737e89';
    const later = {
      ...WORKER_ENVIRONMENT,
      createdAt: laterAt,
      storageRef: laterRef,
      updatedAt: laterAt,
    };
    const listWorkerEnvironments = vi.fn().mockResolvedValue({
      items: [WORKER_ENVIRONMENT, later],
      nextCursor: null,
    });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
          'thread.list': vi.fn().mockResolvedValue({ items: [THREAD] }),
        },
        { 'worker-environment.list': listWorkerEnvironments }
      ),
      undefined,
      threadRouteState('task')
    );
    await chooseNewTaskWorker(user);
    await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
    await user.click(screen.getByText('Advanced settings'));
    const earlierName = workerEnvironmentOptionName(
      'Competitive teardown',
      'Idle',
      WORKER_ENVIRONMENT.createdAt
    );
    const laterName = workerEnvironmentOptionName('Competitive teardown', 'Idle', laterAt);
    await user.click(sandboxButton());
    expect(await screen.findByRole('option', { name: earlierName })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: laterName })).toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: laterName }));
    expect(sandboxButton()).toHaveTextContent(laterName);
    expect(
      screen.getByRole('dialog', { name: 'Attachments' }).querySelector('time')
    ).toHaveAttribute('datetime', laterAt);
    expect(document.body).not.toHaveTextContent(WORKER_STORAGE_REF);
    expect(document.body).not.toHaveTextContent(laterRef);
    expect(document.body).not.toHaveTextContent(WORKER_LAYOUT_DIGEST);
  });

  it('shows list denial without widening authority', async () => {
    const user = userEvent.setup();
    const listWorkerEnvironments = vi.fn().mockRejectedValue(
      new ApiCallError(403, 'Current deployment administrator authority is required.', {
        code: 'deployment_admin_required',
      })
    );
    const client = makeClient(
      { 'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }) },
      { 'worker-environment.list': listWorkerEnvironments }
    );
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      client,
      undefined,
      threadRouteState('task')
    );
    await chooseNewTaskWorker(user);
    await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
    await user.click(screen.getByText('Advanced settings'));
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(listWorkerEnvironments).toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      ...{ limit: 100 },
    });
    expect(screen.queryByLabelText(/token/i)).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('deployment_admin_required');
  });

  it('offers no listed Sandbox any more after a refused refresh', async () => {
    const user = userEvent.setup();
    const list = vi.fn().mockResolvedValue({ items: [WORKER_ENVIRONMENT], nextCursor: null });
    renderApp(
      '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
      makeClient(
        {
          'thread.items': vi.fn().mockResolvedValue({ items: ITEMS, nextCursor: null }),
          'thread.list': vi.fn().mockResolvedValue({ items: [THREAD] }),
        },
        { 'worker-environment.list': list }
      ),
      undefined,
      threadRouteState('task')
    );
    await chooseNewTaskWorker(user);
    await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
    await user.click(screen.getByText('Advanced settings'));
    await user.click(sandboxButton());
    expect(await screen.findByRole('option', { name: /^Competitive teardown/ })).toBeVisible();
    await user.keyboard('{Escape}');

    list.mockRejectedValue(new ApiCallError(403, 'Refused.', { code: 'workspace_access_denied' }));
    const settings = screen.getByText('Advanced settings');
    await user.click(settings);
    await user.click(settings);
    expect(await screen.findByText('Access denied')).toBeVisible();
    await user.click(sandboxButton());
    expect(await screen.findByRole('option', { name: 'Fresh' })).toBeVisible();
    expect(screen.queryByRole('option', { name: /^Competitive teardown/ })).toBeNull();
  });
});

describe('exact Review candidate draft handoff', () => {
  const path = `/w/${THREAD.owner.kind === 'workspace' ? THREAD.owner.workspaceId : ''}/t/${THREAD.id}`;
  const candidate = {
    workspaceId: THREAD.owner.kind === 'workspace' ? THREAD.owner.workspaceId : '',
    threadId: THREAD.id,
    artifactId: 'ar_00000000-0000-7fcd-91a3-6acf6c2aee4e',
    artifactVersion: 2,
    contentDigest: `sha256:${'a'.repeat(64)}`,
  };
  const artifact = {
    id: candidate.artifactId,
    workspaceId: THREAD.owner.kind === 'workspace' ? THREAD.owner.workspaceId : '',
    version: candidate.artifactVersion,
    contentDigest: candidate.contentDigest,
    status: 'ready',
    title: 'Reviewed candidate',
  };

  /** Exact read fixture mirrors only the fields used by candidate-input admission. */
  function exactArtifact(value: typeof artifact) {
    return {
      artifact: value,
      version: {
        workspaceId: value.workspaceId,
        artifactId: value.id,
        artifactVersion: value.version,
        contentDigest: value.contentDigest,
      },
    };
  }

  it('pins a retained earlier candidate after a newer head exists and waits for explicit Send', async () => {
    const user = userEvent.setup();
    const earlier = { ...candidate, artifactVersion: 1 };
    const readExact = vi.fn().mockResolvedValue({
      artifact: { ...artifact, version: 1 },
      version: {
        workspaceId: candidate.workspaceId,
        artifactId: candidate.artifactId,
        artifactVersion: 1,
        contentDigest: candidate.contentDigest,
      },
    });
    const submit = vi.fn().mockRejectedValue(new Error('Response unavailable'));
    renderApp(
      path,
      makeClient({
        'artifact.read': vi.fn().mockResolvedValue(artifact),
        'artifact.version-read': readExact,
        'artifact.list': vi.fn().mockResolvedValue({ items: [artifact] }),
        'conversation.submit': submit,
      }),
      undefined,
      { ...threadRouteState('chat'), candidateInput: earlier }
    );
    await screen.findByRole('button', { name: 'Remove Reviewed candidate' });
    expect(readExact).toHaveBeenCalledWith({
      workspaceId: earlier.workspaceId,
      artifactId: earlier.artifactId,
      artifactVersion: 1,
    });
    expect(submit).not.toHaveBeenCalled();
    await user.type(
      screen.getByRole('textbox', { name: 'Message' }),
      'Continue the earlier result.'
    );
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0][0]).toMatchObject({
      artifactRefs: [{ artifactId: earlier.artifactId, artifactVersion: 1 }],
    });
  });

  it('adds only the chosen exact candidate to an explicit next Send and retains uncertain retry', async () => {
    const user = userEvent.setup();
    const read = vi.fn().mockResolvedValue(exactArtifact(artifact));
    const submit = vi.fn().mockRejectedValue(new TypeError('Connection lost'));
    renderApp(
      path,
      makeClient({
        'artifact.version-read': read,
        'artifact.list': vi.fn().mockResolvedValue({ items: [artifact] }),
        'conversation.submit': submit,
      }),
      undefined,
      { ...threadRouteState('chat'), candidateInput: candidate }
    );
    await screen.findByRole('button', { name: 'Remove Reviewed candidate' });
    expect(read).toHaveBeenCalledWith({
      workspaceId: candidate.workspaceId,
      artifactId: candidate.artifactId,
      artifactVersion: candidate.artifactVersion,
    });
    expect(submit).not.toHaveBeenCalled();
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Use this candidate.');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await screen.findByText(unknownOutcome.message);
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Use this candidate.');
    const first = submit.mock.calls[0]?.[0];
    expect(first).toMatchObject({
      workspaceId: candidate.workspaceId,
      threadId: candidate.threadId,
      artifactRefs: [
        { artifactId: candidate.artifactId, artifactVersion: candidate.artifactVersion },
      ],
      input: 'Use this candidate.',
    });
    expect(submit).toHaveBeenCalledTimes(1);
    const original = structuredClone(submit.mock.calls[0]);
    expect(original[0].requestId).toEqual(expect.any(String));
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeDisabled();
    await repeatChange(user);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1]).toEqual(original);
  });

  it('keeps a new candidate draft after completed work and through a current-read refresh', async () => {
    const user = userEvent.setup();
    const read = vi
      .fn()
      .mockResolvedValueOnce(exactArtifact(artifact))
      .mockResolvedValue(exactArtifact({ ...artifact, version: 3 }));
    const submit = vi.fn().mockResolvedValue(CHAT_MODE_RESPONSE);
    const cache = renderApp(
      path,
      makeClient({
        'artifact.version-read': read,
        'artifact.list': vi.fn().mockResolvedValue({ items: [artifact] }),
        'conversation.submit': submit,
      }),
      undefined,
      threadRouteState('chat'),
      <OpenChatRoute
        path={path}
        state={{ ...threadRouteState('chat'), candidateInput: candidate }}
      />
    );
    const previous = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(previous, 'Previous sent message');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(previous).toHaveValue(''));
    await user.click(screen.getByRole('button', { name: 'Open the other thread' }));
    await screen.findByRole('button', { name: 'Remove Reviewed candidate' });
    const input = screen.getByRole('textbox', { name: 'Message' });
    expect(input).toHaveValue('');
    await user.type(input, 'Keep my next instruction.');
    await act(async () => {
      await cache.invalidateQueries({
        queryKey: [
          'artifact-version',
          candidate.workspaceId,
          candidate.artifactId,
          candidate.artifactVersion,
        ],
        exact: true,
      });
    });
    await screen.findByText(
      'The selected candidate is unavailable or has changed. Return to its review and select an available candidate.'
    );
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(
      'Keep my next instruction.'
    );
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('preserves an unfinished submission instead of changing its exact retry input', async () => {
    const user = userEvent.setup();
    const submit = vi.fn().mockRejectedValue(new TypeError('Response unavailable'));
    renderApp(
      path,
      makeClient({
        'conversation.submit': submit,
        'artifact.version-read': vi.fn().mockResolvedValue(exactArtifact(artifact)),
      }),
      undefined,
      threadRouteState('chat'),
      <OpenChatRoute
        path={path}
        state={{ ...threadRouteState('chat'), candidateInput: candidate }}
      />
    );
    await user.type(
      await screen.findByRole('textbox', { name: 'Message' }),
      'Original unfinished message'
    );
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await screen.findByText(unknownOutcome.message);
    const original = structuredClone(submit.mock.calls[0]!);
    expect(original[0]).toMatchObject({
      input: 'Original unfinished message',
      artifactRefs: [],
      requestId: expect.any(String),
    });
    await user.click(screen.getByRole('button', { name: 'Open the other thread' }));
    await screen.findByText(
      'The candidate was not added. Finish the existing message, then select Use in the next run again.'
    );
    expect(await screen.findByRole('textbox', { name: 'Message' })).toHaveValue(original[0].input);
    expect(
      screen.queryByRole('button', { name: 'Remove Reviewed candidate' })
    ).not.toBeInTheDocument();
    expect(submit).toHaveBeenCalledTimes(1);
    await repeatChange(user);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1]).toEqual(original);
  });

  it('refuses a newer candidate instead of silently adding its version', async () => {
    const submit = vi.fn();
    renderApp(
      path,
      makeClient({
        'artifact.version-read': vi
          .fn()
          .mockResolvedValue(exactArtifact({ ...artifact, version: 3 })),
        'artifact.list': vi.fn().mockResolvedValue({ items: [{ ...artifact, version: 3 }] }),
        'conversation.submit': submit,
      }),
      undefined,
      { ...threadRouteState('chat'), candidateInput: candidate }
    );
    await screen.findByText(
      'The selected candidate is unavailable or has changed. Return to its review and select an available candidate.'
    );
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    expect(submit).not.toHaveBeenCalled();
  });
});

describe('Archived Workspace conversation composer', () => {
  it('disables the conversation composer on an archived Workspace while keeping starter recent chats and Thread history readable', async () => {
    const user = userEvent.setup();
    const workspaceId = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
    const archivedWorkspace = {
      id: workspaceId,
      name: 'Market research',
      kind: 'general' as const,
      status: 'archived' as const,
      counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
      createdAt: '2026-07-21T00:00:00.000Z',
      updatedAt: '2026-07-21T00:00:00.000Z',
    };
    const submit = vi.fn();
    const client = makeClient({
      'conversation.submit': submit,
      'thread.list': vi.fn().mockResolvedValue({ items: [THREAD] }),
      'workspace.list': vi.fn().mockResolvedValue({
        items: [
          {
            membershipStatus: 'active' as const,
            accessCause: 'membership' as const,
            workspace: archivedWorkspace,
            isOwner: true,
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          },
        ],
      }),
    });

    useWorkspaceStore.setState({ currentWorkspaceId: workspaceId });
    renderApp('/new', client);
    const starterInput = await screen.findByRole('textbox', { name: 'Message' });
    await waitFor(() => expect(starterInput).toBeDisabled());
    expect(starterInput).toHaveAttribute('placeholder', 'This Workspace is archived, read only.');
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();

    const main = await screen.findByRole('main', { name: 'Workspace' });
    const recentButton = await within(main).findByRole('button', { name: 'Competitive teardown' });
    await user.click(recentButton);
    expect(
      await screen.findByRole('heading', { name: 'Competitive teardown' })
    ).toBeInTheDocument();
    const threadInput = screen.getByRole('textbox', { name: 'Message' });
    expect(threadInput).toBeDisabled();
    expect(threadInput).toHaveAttribute('placeholder', 'This Workspace is archived, read only.');
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    expect(submit).not.toHaveBeenCalled();
  });
});

it('keeps the open Thread, unsent text and selected file when the same person reconnects', async () => {
  const user = userEvent.setup();
  const path = `/w/${THREAD.owner.workspaceId}/t/${THREAD.id}`;
  const rows = await makeClient().operations['workspace.list']({});
  const list = vi.fn().mockResolvedValue(rows);
  const client = makeClient({ 'workspace.list': list });
  renderApp(path, client, undefined, threadRouteState('chat'));
  const message = await screen.findByRole('textbox', { name: 'Message' });
  await user.type(message, 'My unsent message');
  await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
  const file = new File(['local'], 'notes.txt', { type: 'text/plain' });
  await user.upload(document.querySelector('input[type=file]') as HTMLInputElement, file);
  const remove = await screen.findByRole('button', { name: 'Remove file notes.txt' });
  const offline = new TypeError('Failed to fetch');
  list.mockRejectedValue(offline);
  vi.mocked(client.core.meta).mockRejectedValue(offline);
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await screen.findByText('Offline', undefined, { timeout: 5000 });
  expect(message).toBeInTheDocument();
  expect(remove).toBeInTheDocument();
  list.mockResolvedValue(rows);
  vi.mocked(client.core.meta).mockResolvedValue(await makeClient().core.meta());
  const reads = list.mock.calls.length;
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads));
  await waitFor(() => expect(screen.queryByText('Offline')).toBeNull());
  expect(screen.getByRole('textbox', { name: 'Message' })).toBe(message);
  expect(message).toHaveValue('My unsent message');
  expect(screen.getByRole('button', { name: 'Remove file notes.txt' })).toBe(remove);
});

function ThreadHistory({ path }: { path: string }) {
  const navigate = useNavigate();
  return (
    <>
      <button
        type="button"
        onClick={() =>
          navigate(path, {
            state: {
              candidateInput: {
                workspaceId: THREAD.owner.workspaceId,
                threadId: THREAD.id,
                artifactId: 'art_00000000-0000-7000-8000-000000000001',
                artifactVersion: 1,
                contentDigest: `sha256:${'a'.repeat(64)}`,
              },
            },
          })
        }
      >
        Open candidate
      </button>
      <button type="button" onClick={() => navigate('/new')}>
        Leave Thread
      </button>
      <button type="button" onClick={() => navigate(-1)}>
        Previous page
      </button>
    </>
  );
}

it('Back opens a shared Thread with only the current visit’s route state', async () => {
  const user = userEvent.setup();
  const path = `/w/${THREAD.owner.workspaceId}/t/${THREAD.id}`;
  const rows = await makeClient().operations['workspace.list']({});
  const list = vi.fn().mockResolvedValue(rows);
  const client = makeClient({
    'workspace.list': list,
    'artifact.version-read': vi.fn().mockRejectedValue(new Error('Unavailable')),
  });

  renderApp('/new', client, undefined, undefined, <ThreadHistory path={path} />);
  await screen.findByRole('textbox', { name: 'Message' });
  await user.click(screen.getByText('Open candidate'));
  await screen.findByText(/selected candidate is unavailable or has changed. Return/);
  await user.click(screen.getByText('Leave Thread'));
  await screen.findByRole('textbox', { name: 'Message' });
  list.mockResolvedValue({
    items: rows.items.map((row) => ({
      ...row,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000002',
    })),
  });
  const input = screen.getByRole('textbox', { name: 'Message' });
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await waitFor(() => expect(input).not.toBeInTheDocument());
  await screen.findByRole('textbox', { name: 'Message' });
  await user.click(screen.getByText('Previous page'));
  await screen.findByRole('heading', { name: THREAD.name });
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled());
  expect(screen.queryByText(/selected candidate is unavailable/)).toBeNull();
});
