import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { AppRoutes } from '../../app/routes';
import { deferred } from '../../test/deferred';
import { checkForms, expectOpenerExplains, renderForm, textField } from '../../test/form-check';
import { boardDefaults } from '../../test/goal-fixtures';
import { coreFailure } from '../../test/operation-failure';
import {
  backToDraft,
  draftNotice,
  leaveChange,
  leaveLabel,
  lookLabel,
  pressPastDeadline,
  repeatChange,
  repeatLabel,
  unknownOutcome,
} from '../../test/sent-change';
import { advanceAccountGeneration } from '../account/generation';
import { useWorkspaceStore } from '../workspace-store';
import { chatKeys } from './data';
import { timelineFixture } from './timeline/tw4fix2-fixture';

const PERSISTENT_NAV_QUERY = '(min-width: 800px)';
const WORKSPACE_ID = 'ws_019a0000-0000-7000-8000-000000000101';
const ASSISTANT_THREAD_ID = 'th_019a0000-0000-7000-8000-000000000103';
const DRAFT_THREAD_ID = 'th_019a0000-0000-7000-8000-000000000104';
const RECEIVING_THREAD_ID = 'th_019a0000-0000-7000-8000-000000000105';
const GOAL_THREAD_ID = 'th_019a0000-0000-7000-8000-000000000106';
const RUNNING_TURN_ID = 'tu_019a0000-0000-7000-8000-000000000301';
const SHARED_SOURCE_THREAD_ID = 'th_019a0000-0000-7000-8000-000000000107';
/** A private Knowledge Manager Thread: a private chat row that is not the Assistant Timeline. */
const KNOWLEDGE_THREAD_ID = 'th_019a0000-0000-7000-8000-000000000108';
const USER_ID = 'usr_019a0000-0000-7000-8000-000000000108';
const OTHER_WORKSPACE_ID = 'ws_019a0000-0000-7000-8000-000000000102';
const SHARED_STORAGE_REF = 'wst_019a0000-0000-7000-8000-000000000301';
const TIMESTAMP = '2026-11-05T00:00:00.000Z';

const ASSISTANT_TARGET = {
  targetRef: 'internal-role:assistant',
  kind: 'assistant' as const,
  label: 'Assistant',
  description: 'Workspace assistant',
  availability: 'available' as const,
  unavailableReason: null,
  threadId: null,
  profileId: null,
  logicalModels: [
    {
      id: 'default',
      label: 'Default',
      capabilities: ['chat', 'reasoning'],
      reasoningEffortLevels: ['low', 'high'],
    },
  ],
  defaultLogicalModelId: 'default',
};

const NEW_TASK_TARGET = {
  targetRef: 'new-task-worker',
  kind: 'new-task-worker' as const,
  label: 'New task worker',
  description: 'Start a task worker',
  availability: 'available' as const,
  unavailableReason: null,
  threadId: null,
  profileId: null,
  logicalModels: [
    {
      id: 'default',
      label: 'Default',
      capabilities: ['chat', 'reasoning'],
      reasoningEffortLevels: ['low', 'high'],
    },
  ],
  defaultLogicalModelId: 'default',
};

let viewportWidth = 1024;
const mediaListeners = new Set<(event: MediaQueryListEvent) => void>();
const originalMatchMedia = window.matchMedia;

type User = ReturnType<typeof userEvent.setup>;

/** Reports the current route so navigation is observable without reading component internals. */
function Location() {
  const location = useLocation();
  return <output aria-label="Location">{`${location.pathname}${location.search}`}</output>;
}

/**
 * Sets the next `(min-width: 800px)` result and notifies installed listeners.
 *
 * @param width Viewport width in pixels.
 */
function setViewportWidth(width: number) {
  viewportWidth = width;
  const event = { matches: viewportWidth >= 800 } as MediaQueryListEvent;
  for (const listener of mediaListeners) listener(event);
}

/** Installs the shell's 800px breakpoint as a controllable media query. */
function installMatchMedia() {
  window.matchMedia = (query: string) =>
    ({
      get matches() {
        return query === PERSISTENT_NAV_QUERY ? viewportWidth >= 800 : true;
      },
      media: query,
      onchange: null,
      addEventListener: (type: string, listener: EventListener) => {
        if (type === 'change') mediaListeners.add(listener as (event: MediaQueryListEvent) => void);
      },
      removeEventListener: (_type: string, listener: EventListener) => {
        mediaListeners.delete(listener as (event: MediaQueryListEvent) => void);
      },
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => true,
    }) as MediaQueryList;
}

/** Builds one retained Thread record used by conversation navigation and the routed shell. */
function threadRecord(id: string, name: string) {
  return {
    id,
    owner: { kind: 'workspace' as const, workspaceId: WORKSPACE_ID },
    name,
    preview: '',
    status: 'active' as const,
    // The caller's Assistant Timeline and Knowledge Manager Threads are private; Task, Goal and
    // shared Chat Threads are shared.
    visibility: (id === ASSISTANT_THREAD_ID || id === KNOWLEDGE_THREAD_ID
      ? 'private'
      : 'workspace') as 'private' | 'workspace',
    entryPath: 'conversation' as const,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  };
}

/** Builds one server-classified activity row. */
function navigationRow(
  id: string,
  name: string,
  activity: 'chat' | 'task' | 'goal' | 'unknown',
  state: 'idle' | 'working' | 'needs-you' = 'idle'
) {
  return {
    thread: threadRecord(id, name),
    activity,
    state,
    lastActivityAt: TIMESTAMP,
    unreadCount: 0,
  };
}

/** Builds the catalog shared by the Assistant composer and the New Task dialog. */
function targetCatalog() {
  return {
    workspaceId: WORKSPACE_ID,
    threadId: null,
    defaultTargetRef: ASSISTANT_TARGET.targetRef,
    targets: [ASSISTANT_TARGET, NEW_TASK_TARGET],
  };
}

/** Builds one structured conversation response that names a distinct receiving thread. */
function chatResponse(originatingThreadId: string, receivingThreadId: string, targetRef: string) {
  const turnId = 'tu_019a0000-0000-7000-8000-000000000201';
  const itemId = 'it_019a0000-0000-7000-8000-000000000202';
  return {
    outcome: 'accepted' as const,
    explanation: 'Accepted.',
    turn: {
      id: turnId,
      owner: { kind: 'workspace' as const, workspaceId: WORKSPACE_ID },
      threadId: receivingThreadId,
      triggerActor: { kind: 'user' as const, id: USER_ID },
      items: [],
      error: null,
      configVersion: null,
      startedAt: TIMESTAMP,
      completedAt: TIMESTAMP,
      durationMs: 0,
      status: 'completed' as const,
    },
    item: {
      id: itemId,
      owner: { kind: 'workspace' as const, workspaceId: WORKSPACE_ID },
      threadId: receivingThreadId,
      turnId,
      type: 'assistant-message' as const,
      status: 'completed' as const,
      text: 'Accepted.',
      createdAt: TIMESTAMP,
      completedAt: TIMESTAMP,
    },
    handoff: null,
    originatingWorkspaceId: WORKSPACE_ID,
    originatingThreadId,
    receivingWorkspaceId: WORKSPACE_ID,
    receivingThreadId,
    targetRef,
    logicalModelId: 'default',
  };
}

/** Builds one Goal view as returned by goal.create and goal.read. */
function goalView(intent: string) {
  return {
    goal: {
      goalId: 'gl_019a0000-0000-7000-8000-000000000401',
      workspaceId: WORKSPACE_ID,
      threadId: GOAL_THREAD_ID,
      responsibleUserId: USER_ID,
      intent,
      intentRevision: 1,
      responsibleActorContext: { userId: USER_ID, kind: 'local' as const },
      ...boardDefaults,
      intentHistory: [],
      disposition: null,
      changeRevision: 1,
      consideredRevision: 1,
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    },
    cards: [],
    tasks: [],
    requests: [],
  };
}

/** Builds one catalog-listed Workspace-shared Sandbox with no host path or credential detail. */
function sharedEnvironment() {
  return {
    attachmentGeneration: 0,
    contributors: [
      {
        attachmentGeneration: 1,
        createdAt: TIMESTAMP,
        goalId: null,
        purpose: 'work' as const,
        responsibleUserId: USER_ID,
        taskId: null,
        threadId: SHARED_SOURCE_THREAD_ID,
      },
    ],
    createdAt: TIMESTAMP,
    layout: {
      family: null,
      version: null,
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'arm64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    },
    layoutDigest: `sha256:${'a'.repeat(64)}`,
    revision: 4,
    state: 'idle' as const,
    storageRef: SHARED_STORAGE_REF,
    updatedAt: TIMESTAMP,
    workspaceId: WORKSPACE_ID,
  };
}

interface ClientOptions {
  navigation?: ReturnType<typeof navigationRow>[];
  navigationOperation?: ReturnType<typeof vi.fn>;
  targets?: object;
  threads?: ReturnType<typeof threadRecord>[];
  createThread?: ReturnType<typeof vi.fn>;
  submitConversation?: ReturnType<typeof vi.fn>;
  goalCreate?: ReturnType<typeof vi.fn>;
  goal?: ReturnType<typeof goalView>;
  workerEnvironments?: ReturnType<typeof sharedEnvironment>[];
  workerEnvironmentList?: ReturnType<typeof vi.fn>;
  dashboard?: ReturnType<typeof vi.fn>;
  targetsRead?: ReturnType<typeof vi.fn>;
  steer?: ReturnType<typeof vi.fn>;
}

/** Builds the minimal Core Client used by the routed shell, lists, dialogs, and timelines. */
function makeClient(options: ClientOptions = {}): CoreClient {
  const goal = options.goal ?? goalView('Plan the launch');
  const createThread =
    options.createThread ?? vi.fn().mockResolvedValue(threadRecord(DRAFT_THREAD_ID, 'Task draft'));
  const submitConversation =
    options.submitConversation ??
    vi
      .fn()
      .mockResolvedValue(
        chatResponse(ASSISTANT_THREAD_ID, ASSISTANT_THREAD_ID, ASSISTANT_TARGET.targetRef)
      );
  const readThread = (threadId: string) =>
    threadRecord(
      threadId,
      threadId === ASSISTANT_THREAD_ID
        ? 'Assistant'
        : threadId === GOAL_THREAD_ID
          ? 'Plan the launch'
          : 'Task draft'
    );

  return {
    core: { meta: vi.fn().mockResolvedValue({}) },
    operations: {
      'workspace.list': vi.fn().mockResolvedValue({
        items: [
          {
            workspace: { id: WORKSPACE_ID, name: 'Alpha', kind: 'general' },
            membershipStatus: 'active',
            accessCause: 'membership',
            effectiveRole: 'owner',
            isOwner: true,
            ownerUserId: USER_ID,
            membershipRevision: 1,
            registryRevision: 1,
          },
        ],
      }),
      'workspace.resources': vi
        .fn()
        .mockResolvedValue({ knowledge: [], skills: [], agents: [], models: [] }),
      'conversation.navigation':
        options.navigationOperation ??
        vi.fn().mockResolvedValue({ items: options.navigation ?? [] }),
      'attention.list': vi.fn().mockResolvedValue({ items: [] }),
      'workspace.dashboard': vi.fn().mockResolvedValue({ recentCompletions: [] }),
      'thread.list': vi.fn().mockResolvedValue({ items: options.threads ?? [] }),
      'thread.create': createThread,
      'conversation.submit': submitConversation,
      'conversation.targets':
        options.targetsRead ??
        vi
          .fn()
          .mockResolvedValue(
            (options.targets ?? targetCatalog()) as ReturnType<typeof targetCatalog>
          ),
      'task.steer': options.steer ?? vi.fn(),
      'task.start': vi.fn(),
      'worker-environment.list':
        options.workerEnvironmentList ??
        vi.fn().mockResolvedValue({ items: options.workerEnvironments ?? [], nextCursor: null }),
      'worker-environment.select': vi.fn().mockImplementation(async ({ storageRef }) => ({
        selected:
          (options.workerEnvironments ?? []).find(
            (environment) => environment.storageRef === storageRef
          ) ?? null,
      })),
      'thread.read': vi.fn().mockImplementation(async ({ threadId }) => readThread(threadId)),
      'thread.dashboard':
        options.dashboard ??
        vi.fn().mockImplementation(async ({ threadId }) => ({
          turns: [],
          pendingRequests: [],
          artifacts: [],
          taskInputs: [],
          participants: [],
          thread: readThread(threadId),
          viewerUserId: null,
          workStatus: null,
          composer: { disabled: false, defaultAgentId: null },
          itemLog: { href: '' },
        })),
      'thread.items': vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      'artifact.list': vi.fn().mockResolvedValue({ items: [] }),
      'goal.create': options.goalCreate ?? vi.fn().mockResolvedValue(goal),
      'goal.read': vi.fn().mockResolvedValue(goal),
    },
  } as unknown as CoreClient;
}

/**
 * Renders the live route tree with one isolated server state.
 *
 * @param path Initial route.
 * @param client Core Client fake.
 */
function renderAt(path: string, client: CoreClient) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    queryClient,
    ...renderForm(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <MemoryRouter initialEntries={[path]}>
            <AppRoutes />
            <Location />
          </MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    ),
  };
}

/**
 * Asserts that one node precedes another in document order.
 *
 * @param first Node that must come first.
 * @param second Node that must come later.
 */
function expectBefore(first: Node, second: Node) {
  expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

/** Opens New Task from the current Workspace group's ⋯ menu. */
async function openDesktopNewTask(user: User) {
  const navigation = await screen.findByRole('navigation', {
    name: 'Primary workspace navigation',
  });
  // B2: New Task lives in the current Workspace group's ⋯ menu until the B3 Composer.
  const [options] = await within(navigation).findAllByRole('button', { name: / options$/ });
  await user.click(options!);
  await user.click(await screen.findByRole('menuitem', { name: 'New Task' }));
  return await screen.findByRole('dialog', { name: 'New Task' });
}

/** Opens New Goal from the current Workspace group's ⋯ menu. */
async function openDesktopNewGoal(user: User, workspace?: string) {
  const navigation = await screen.findByRole('navigation', {
    name: 'Primary workspace navigation',
  });
  // B2: New Goal lives in the current Workspace group's ⋯ menu until the B3 Composer.
  const options = workspace
    ? await within(navigation).findByRole('button', { name: `${workspace} options` })
    : (await within(navigation).findAllByRole('button', { name: / options$/ }))[0];
  await user.click(options!);
  await user.click(await screen.findByRole('menuitem', { name: 'New Goal' }));
  return await screen.findByRole('dialog', { name: 'New Goal' });
}

beforeEach(() => {
  mediaListeners.clear();
  viewportWidth = 1024;
  installMatchMedia();
  useWorkspaceStore.setState({ currentWorkspaceId: null });
});

afterEach(() => {
  window.matchMedia = originalMatchMedia;
});

describe('P3 Assistant composer', () => {
  it('sends a starter message on the existing Assistant thread that thread.create opens', async () => {
    const user = userEvent.setup();
    // Core's private thread.create returns the existing Timeline; it does not make another one.
    const createThread = vi.fn().mockResolvedValue(threadRecord(ASSISTANT_THREAD_ID, 'Assistant'));
    const submitConversation = vi
      .fn()
      .mockResolvedValue(
        chatResponse(ASSISTANT_THREAD_ID, ASSISTANT_THREAD_ID, ASSISTANT_TARGET.targetRef)
      );
    const client = makeClient({
      navigation: [navigationRow(ASSISTANT_THREAD_ID, 'Assistant', 'chat')],
      createThread,
      submitConversation,
    });
    renderAt('/new', client);

    await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'Hello Assistant');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(submitConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        threadId: ASSISTANT_THREAD_ID,
        input: 'Hello Assistant',
        targetRef: ASSISTANT_TARGET.targetRef,
      })
    );
  });

  it('offers no Conversation agent control on the Assistant composer', async () => {
    renderAt(
      `/w/${WORKSPACE_ID}/t/${ASSISTANT_THREAD_ID}`,
      makeClient({ navigation: [navigationRow(ASSISTANT_THREAD_ID, 'Assistant', 'chat')] })
    );

    expect(await screen.findByRole('textbox', { name: 'Message' })).toBeVisible();
    expect(await screen.findByRole('button', { name: /Model$/ })).toBeVisible();
    expect(await screen.findByRole('button', { name: /Thinking/ })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Add artifact or upload attachment' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeVisible();

    expect(screen.queryByRole('button', { name: /Conversation agent/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /Conversation agent/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Sandbox/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /Sandbox/ })).not.toBeInTheDocument();
  });

  it('freezes an uncertain Thread send and repeats the same request after reconnect', async () => {
    const user = userEvent.setup();
    const submitConversation = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValue(
        chatResponse(ASSISTANT_THREAD_ID, ASSISTANT_THREAD_ID, ASSISTANT_TARGET.targetRef)
      );
    renderAt(
      `/w/${WORKSPACE_ID}/t/${ASSISTANT_THREAD_ID}`,
      makeClient({
        navigation: [navigationRow(ASSISTANT_THREAD_ID, 'Assistant', 'chat')],
        submitConversation,
      })
    );

    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'Check this after reconnecting');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(unknownOutcome.message);
    expect(input).toBeDisabled();
    // Discard draft is in this menu.
    expect(
      screen.getByRole('button', { name: 'Add artifact or upload attachment' })
    ).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();

    const original = structuredClone(submitConversation.mock.calls[0]!);
    await repeatChange(user);

    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
    expect(submitConversation.mock.calls[1]).toEqual(original);
    await waitFor(() => expect(input).toHaveValue(''));
  });

  it.each([1024, 390])(
    'keeps dictated text out of a Thread draft during a repeat at %dpx',
    async (width) => {
      setViewportWidth(width);
      const savedMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
      const getUserMedia = vi.fn().mockResolvedValue({
        getTracks: () => [{ addEventListener: () => undefined, stop: () => undefined }],
      });
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia },
      });
      vi.stubGlobal(
        'MediaRecorder',
        class {
          static isTypeSupported(mime: string) {
            return mime === 'audio/webm;codecs=opus';
          }
          state = 'inactive';
          ondataavailable?: (event: { data: Blob }) => void;
          onstop?: () => void;
          start() {
            this.state = 'recording';
          }
          stop() {
            this.state = 'inactive';
            this.ondataavailable?.({
              data: new Blob(['synthetic clip'], { type: 'audio/webm;codecs=opus' }),
            });
            this.onstop?.();
          }
        }
      );
      const user = userEvent.setup();
      const response = chatResponse(
        ASSISTANT_THREAD_ID,
        ASSISTANT_THREAD_ID,
        ASSISTANT_TARGET.targetRef
      );
      let resolveRetry!: (value: typeof response) => void;
      const retryPromise = new Promise<typeof response>((resolve) => {
        resolveRetry = resolve;
      });
      const submitConversation = vi
        .fn()
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockImplementationOnce(() => retryPromise);
      const transcribe = vi.fn().mockResolvedValue({ text: 'additional dictated text' });
      const client = makeClient({
        navigation: [navigationRow(ASSISTANT_THREAD_ID, 'Assistant', 'chat')],
        targets: { ...targetCatalog(), transcription: { available: true } },
        submitConversation,
      });
      renderAt(`/w/${WORKSPACE_ID}/t/${ASSISTANT_THREAD_ID}`, {
        ...client,
        operations: { ...client.operations, 'composer.transcribe': transcribe },
      });
      try {
        const input = await screen.findByRole('textbox', { name: 'Message' });
        expect(await screen.findByRole('button', { name: 'Voice input' })).toBeEnabled();
        await user.type(input, 'Original send');
        await user.click(screen.getByRole('button', { name: 'Send message' }));
        expect(await screen.findByRole('alert')).toHaveTextContent(unknownOutcome.message);
        expect(screen.queryByRole('button', { name: 'Voice input' })).not.toBeInTheDocument();
        expect(input).toBeDisabled();

        const original = structuredClone(submitConversation.mock.calls[0]!);
        await repeatChange(user);
        await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
        expect(submitConversation.mock.calls[1]).toEqual(original);
        expect(submitConversation.mock.calls[0]?.[0]).toEqual(
          expect.objectContaining({ input: 'Original send' })
        );
        expect(input).toBeDisabled();
        expect(screen.queryByRole('button', { name: 'Voice input' })).not.toBeInTheDocument();
        const voice = screen.queryByRole<HTMLButtonElement>('button', { name: 'Voice input' });
        if (voice && !voice.disabled) {
          await user.click(voice);
          await user.click(await screen.findByRole('button', { name: 'Stop voice input' }));
          await waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1));
          await screen.findByRole('button', { name: 'Voice input' });
        }
        const duringRepeat = (input as HTMLTextAreaElement).value;
        expect(duringRepeat).toBe('Original send');
        expect(transcribe).not.toHaveBeenCalled();

        await act(async () => resolveRetry(response));
        await waitFor(() => expect(input).toHaveValue(''));
        expect(screen.getByLabelText('Location')).toHaveTextContent(
          `/w/${WORKSPACE_ID}/t/${ASSISTANT_THREAD_ID}`
        );
        expect(input).not.toHaveValue('additional dictated text');
      } finally {
        await act(async () => resolveRetry(response));
        if (savedMediaDevices) Object.defineProperty(navigator, 'mediaDevices', savedMediaDevices);
        else Reflect.deleteProperty(navigator, 'mediaDevices');
        vi.unstubAllGlobals();
      }
    }
  );

  it('shows an uncertain starter send and repeats the same request after reconnect', async () => {
    const user = userEvent.setup();
    const createThread = vi.fn().mockResolvedValue(threadRecord(ASSISTANT_THREAD_ID, 'Assistant'));
    const submitConversation = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValue(
        chatResponse(ASSISTANT_THREAD_ID, ASSISTANT_THREAD_ID, ASSISTANT_TARGET.targetRef)
      );
    renderAt(
      '/new',
      makeClient({
        navigation: [navigationRow(ASSISTANT_THREAD_ID, 'Assistant', 'chat')],
        createThread,
        submitConversation,
      })
    );

    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'Start this after reconnecting');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(unknownOutcome.message);
    expect(input).toBeDisabled();
    // Discard draft is in this menu.
    expect(
      screen.getByRole('button', { name: 'Add artifact or upload attachment' })
    ).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();

    const original = structuredClone(submitConversation.mock.calls[0]!);
    await repeatChange(user);

    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
    expect(submitConversation.mock.calls[1]).toEqual(original);
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(createThread.mock.calls[0]![0].requestId).toEqual(expect.any(String));
    expect(createThread.mock.calls[0]![0].requestId).not.toBe(original[0].requestId);
    expect(original[0].threadId).toBe(ASSISTANT_THREAD_ID);
    await waitFor(() =>
      expect(screen.getByLabelText('Location')).toHaveTextContent(
        `/w/${WORKSPACE_ID}/t/${ASSISTANT_THREAD_ID}`
      )
    );
  });

  it.each([1024, 390])('keeps the starter draft locked during a repeat at %dpx', async (width) => {
    setViewportWidth(width);
    const user = userEvent.setup();
    let resolveRetry!: (value: ReturnType<typeof chatResponse>) => void;
    const createThread = vi.fn().mockResolvedValue(threadRecord(ASSISTANT_THREAD_ID, 'Assistant'));
    const submitConversation = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockImplementationOnce(
        () =>
          new Promise<ReturnType<typeof chatResponse>>((resolve) => {
            resolveRetry = resolve;
          })
      );
    renderAt(
      '/new',
      makeClient({
        navigation: [navigationRow(ASSISTANT_THREAD_ID, 'Assistant', 'chat')],
        createThread,
        submitConversation,
      })
    );

    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'Original send');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(unknownOutcome.message);

    const original = structuredClone(submitConversation.mock.calls[0]!);
    await repeatChange(user);
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
    expect(submitConversation.mock.calls[1]).toEqual(original);
    await user.type(input, ' additional unsent text');
    expect(input).toHaveValue('Original send');
    // Discard draft is in this menu.
    expect(
      screen.getByRole('button', { name: 'Add artifact or upload attachment' })
    ).toBeDisabled();

    resolveRetry(
      chatResponse(ASSISTANT_THREAD_ID, ASSISTANT_THREAD_ID, ASSISTANT_TARGET.targetRef)
    );
    await waitFor(() =>
      expect(screen.getByLabelText('Location')).toHaveTextContent(
        `/w/${WORKSPACE_ID}/t/${ASSISTANT_THREAD_ID}`
      )
    );
    expect(await screen.findByRole('textbox', { name: 'Message' })).toHaveValue('');
  });

  it.each([1024, 390])(
    'keeps dictated text out of the frozen starter draft during a repeat at %dpx',
    async (width) => {
      setViewportWidth(width);
      const savedMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
      const getUserMedia = vi.fn().mockResolvedValue({
        getTracks: () => [{ addEventListener: () => undefined, stop: () => undefined }],
      });
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia },
      });
      vi.stubGlobal(
        'MediaRecorder',
        class {
          static isTypeSupported(mime: string) {
            return mime === 'audio/webm;codecs=opus';
          }
          state = 'inactive';
          ondataavailable?: (event: { data: Blob }) => void;
          onstop?: () => void;
          start() {
            this.state = 'recording';
          }
          stop() {
            this.state = 'inactive';
            this.ondataavailable?.({
              data: new Blob(['synthetic clip'], { type: 'audio/webm;codecs=opus' }),
            });
            this.onstop?.();
          }
        }
      );
      const user = userEvent.setup();
      const response = chatResponse(
        ASSISTANT_THREAD_ID,
        ASSISTANT_THREAD_ID,
        ASSISTANT_TARGET.targetRef
      );
      let resolveRetry!: (value: typeof response) => void;
      const retryPromise = new Promise<typeof response>((resolve) => {
        resolveRetry = resolve;
      });
      const submitConversation = vi
        .fn()
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockImplementationOnce(() => retryPromise);
      const transcribe = vi.fn().mockResolvedValue({ text: 'additional dictated text' });
      const client = makeClient({
        navigation: [navigationRow(ASSISTANT_THREAD_ID, 'Assistant', 'chat')],
        targets: { ...targetCatalog(), transcription: { available: true } },
        createThread: vi.fn().mockResolvedValue(threadRecord(ASSISTANT_THREAD_ID, 'Assistant')),
        submitConversation,
      });
      renderAt('/new', {
        ...client,
        operations: { ...client.operations, 'composer.transcribe': transcribe },
      });
      try {
        const input = await screen.findByRole('textbox', { name: 'Message' });
        expect(await screen.findByRole('button', { name: 'Voice input' })).toBeEnabled();
        await user.type(input, 'Original send');
        await user.click(screen.getByRole('button', { name: 'Send message' }));
        expect(await screen.findByRole('alert')).toHaveTextContent(unknownOutcome.message);
        expect(screen.queryByRole('button', { name: 'Voice input' })).not.toBeInTheDocument();
        const original = structuredClone(submitConversation.mock.calls[0]!);
        await repeatChange(user);
        await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
        expect(submitConversation.mock.calls[1]).toEqual(original);
        const voice = screen.queryByRole<HTMLButtonElement>('button', { name: 'Voice input' });
        if (voice && !voice.disabled) {
          await user.click(voice);
          await user.click(await screen.findByRole('button', { name: 'Stop voice input' }));
          await waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1));
          await screen.findByRole('button', { name: 'Voice input' });
        }
        const duringRepeat = (input as HTMLTextAreaElement).value;
        await act(async () => resolveRetry(response));
        await waitFor(() =>
          expect(screen.getByLabelText('Location')).toHaveTextContent(
            `/w/${WORKSPACE_ID}/t/${ASSISTANT_THREAD_ID}`
          )
        );
        expect(await screen.findByRole('textbox', { name: 'Message' })).toHaveValue('');
        expect(duringRepeat).toBe('Original send');
      } finally {
        await act(async () => resolveRetry(response));
        if (savedMediaDevices) Object.defineProperty(navigator, 'mediaDevices', savedMediaDevices);
        else Reflect.deleteProperty(navigator, 'mediaDevices');
        vi.unstubAllGlobals();
      }
    }
  );

  it('keeps the draft editable when starting the conversation is refused', async () => {
    const user = userEvent.setup();
    const createThread = vi
      .fn()
      .mockRejectedValue(await coreFailure(409, 'stale', 'Private refusal'));
    const submitConversation = vi.fn();
    renderAt('/new', makeClient({ navigation: [], createThread, submitConversation }));
    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'Start a conversation');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    const alert = await screen.findByRole('alert');
    expect.soft(alert).toHaveTextContent("Couldn't start this conversation.");
    expect.soft(document.body).not.toHaveTextContent('Check the recipient and model');
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(input).toHaveValue('Start a conversation');
    await user.type(input, ' today');
    expect(input).toHaveValue('Start a conversation today');
    expect(createThread).toHaveBeenCalledOnce();
    const first = createThread.mock.calls[0]![0].requestId;
    expect(first).toEqual(expect.any(String));
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(createThread).toHaveBeenCalledTimes(2));
    const next = createThread.mock.calls[1]![0].requestId;
    expect(next).toEqual(expect.any(String));
    expect(next).not.toBe(first);
    expect(submitConversation).not.toHaveBeenCalled();
  });

  it('sends the edited starter draft after a definite refusal', async () => {
    const user = userEvent.setup();
    const names = new Map<string, string>();
    const createThread = vi.fn(async ({ requestId, name }: { requestId: string; name: string }) => {
      if (names.has(requestId) && names.get(requestId) !== name) {
        throw await coreFailure(409, 'idempotency_key_conflict', 'The request name changed.');
      }
      names.set(requestId, name);
      return threadRecord(ASSISTANT_THREAD_ID, 'Assistant');
    });
    const submitConversation = vi
      .fn()
      .mockRejectedValueOnce(await coreFailure(400, 'invalid_request', 'Request parser detail'))
      .mockResolvedValue(
        chatResponse(ASSISTANT_THREAD_ID, ASSISTANT_THREAD_ID, ASSISTANT_TARGET.targetRef)
      );
    renderAt(
      '/new',
      makeClient({
        navigation: [navigationRow(ASSISTANT_THREAD_ID, 'Assistant', 'chat')],
        createThread,
        submitConversation,
      })
    );

    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'Original send');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The message was not sent. Check the recipient and model.'
    );
    expect(document.body).not.toHaveTextContent('Request parser detail');
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(input).toBeEnabled();

    await user.type(input, ' newly edited text');
    expect(input).toHaveValue('Original send newly edited text');
    expect(submitConversation).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
    expect(submitConversation.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ threadId: ASSISTANT_THREAD_ID, input: 'Original send' })
    );
    expect(submitConversation.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        threadId: ASSISTANT_THREAD_ID,
        input: 'Original send newly edited text',
      })
    );
    await waitFor(() =>
      expect(screen.getByLabelText('Location')).toHaveTextContent(
        `/w/${WORKSPACE_ID}/t/${ASSISTANT_THREAD_ID}`
      )
    );
    expect(await screen.findByRole('textbox', { name: 'Message' })).toHaveValue('');
  });

  it.each(['confirmed', 'lost answer', 'Look again finds the note', 'the catch-up read fails'])(
    'trying an earlier note again leaves the message that the person is writing: %s',
    async (outcome) => {
      const user = userEvent.setup();
      const fixture = timelineFixture(WORKSPACE_ID, DRAFT_THREAD_ID);
      const note = fixture.detail(fixture.message(RUNNING_TURN_ID, 'Earlier note'));
      note.steer = { state: 'not-delivered', requestId: 'original-note', reason: 'steer_busy' };
      const run = fixture.run(1, RUNNING_TURN_ID, [note], 0, {
        status: 'running',
        completedAt: null,
        durationMs: null,
      });
      const check =
        outcome === 'Look again finds the note' || outcome === 'the catch-up read fails';
      // With no anchor in the URL a long unread tail keeps the Task on its catch-up window.
      const opening = check
        ? { catchUpAnchor: { turnId: RUNNING_TURN_ID, itemId: note.id }, afterCursor: 'more' }
        : {};
      const timeline = vi.fn().mockResolvedValue(fixture.page([run], opening));
      const steer = vi.fn();
      if (outcome === 'confirmed') steer.mockResolvedValue({ delivery: 'accepted' });
      else steer.mockRejectedValue(new TypeError('Failed to fetch'));
      const submitConversation = vi.fn();
      const target = {
        ...NEW_TASK_TARGET,
        targetRef: 'running-worker',
        kind: 'running-worker',
        threadId: DRAFT_THREAD_ID,
        activeTurnId: RUNNING_TURN_ID,
        steerAvailability: 'available',
        steerUnavailableReason: null,
      };
      const client = makeClient({
        navigation: [navigationRow(DRAFT_THREAD_ID, 'Task draft', 'task')],
        dashboard: vi.fn().mockResolvedValue(fixture.dashboard([run])),
        targetsRead: vi.fn().mockResolvedValue({
          workspaceId: WORKSPACE_ID,
          threadId: DRAFT_THREAD_ID,
          defaultTargetRef: target.targetRef,
          targets: [target],
        }),
        steer,
        submitConversation,
      });
      renderAt(`/w/${WORKSPACE_ID}/t/${DRAFT_THREAD_ID}`, {
        ...client,
        operations: { ...client.operations, 'thread.timeline': timeline },
      });
      await screen.findByRole('button', { name: 'Retry' });
      await user.type(screen.getByRole('textbox', { name: 'Message' }), 'My next message');
      const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
      Object.defineProperty(file, 'slice', {
        value: () => ({ arrayBuffer: async () => new TextEncoder().encode('notes').buffer }),
      });
      await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
      await user.upload(screen.getByLabelText('Attach files'), file);
      function expectDraft() {
        const box = screen.getByRole('textbox', { name: 'Message' });
        expect(box).toHaveValue('My next message');
        expect(box).toBeEnabled();
        expect(box).not.toHaveAttribute('readonly');
        expect(screen.getByRole('button', { name: 'Remove file notes.txt' })).toBeEnabled();
      }
      expectDraft();
      const reads = timeline.mock.calls.length;
      await user.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() =>
        expect(steer).toHaveBeenCalledWith(
          expect.objectContaining({
            turnId: RUNNING_TURN_ID,
            threadId: DRAFT_THREAD_ID,
            input: 'Earlier note',
            requestId: expect.any(String),
          })
        )
      );
      const unknown = "We don't know if the Worker received your note.";
      if (check) {
        expect(await screen.findByText(unknown)).toBeVisible();
        expectDraft();
        const displayed = {
          workspaceId: WORKSPACE_ID,
          threadId: DRAFT_THREAD_ID,
          anchor: { kind: 'catch-up' },
        };
        expect(timeline).toHaveBeenCalledWith(expect.objectContaining(displayed));
        const requestId = steer.mock.calls[0]![0].requestId;
        const accepted = fixture.detail(fixture.message(RUNNING_TURN_ID, 'Earlier note'));
        accepted.steer = { state: 'accepted', requestId, reason: null };
        const updated = fixture.page([{ ...run, narrative: [note, accepted] }], opening);
        const look = screen.getByRole('button', { name: lookLabel });
        const before = timeline.mock.calls.length;
        timeline.mockImplementation(async (input) => {
          if (input.anchor?.kind !== 'catch-up') return fixture.page([run]);
          if (outcome === 'the catch-up read fails') throw new TypeError('Failed to fetch');
          return updated;
        });
        fireEvent.click(look);
        await waitFor(() =>
          expect(timeline.mock.calls.slice(before).map(([input]) => input)).toContainEqual(
            expect.objectContaining(displayed)
          )
        );
        if (outcome === 'the catch-up read fails') {
          expect(await screen.findByText(/Couldn't check just now/)).toBeVisible();
          expect(screen.getByText(unknown)).toBeVisible();
          expect(screen.getByRole('button', { name: repeatLabel })).toBeEnabled();
          expect(screen.getByRole('button', { name: leaveLabel })).toBeEnabled();
        } else {
          await waitFor(() => expect(screen.queryByText(unknown)).toBeNull());
        }
      } else if (outcome === 'lost answer') {
        expect(await screen.findByText(unknown)).toBeVisible();
        expectDraft();
        await leaveChange(user);
        expect(screen.queryByText(unknown)).toBeNull();
      } else {
        await waitFor(() => expect(timeline.mock.calls.length).toBeGreaterThan(reads));
      }
      expectDraft();
      expect(steer).toHaveBeenCalledOnce();
      expect(submitConversation).not.toHaveBeenCalled();
    }
  );

  it('delivers a refused new-Turn message to a running Task only when the person presses Steer', async () => {
    const user = userEvent.setup();
    const submitConversation = vi
      .fn()
      .mockRejectedValue(await coreFailure(400, 'invalid_request', 'Request parser detail'));
    const steer = vi.fn().mockResolvedValue({ delivery: 'accepted' });
    let board = {
      turns: [] as Array<Record<string, unknown>>,
      pendingRequests: [],
      artifacts: [],
      taskInputs: [],
      participants: [],
      thread: threadRecord(DRAFT_THREAD_ID, 'Task draft'),
      viewerUserId: null,
      workStatus: null,
      composer: { disabled: false, defaultAgentId: null },
      itemLog: { href: '' },
    };
    let catalog: {
      workspaceId: string;
      threadId: string;
      defaultTargetRef: string;
      targets: Array<{
        targetRef: string;
        kind: string;
        label: string;
        description: string;
        availability: 'available';
        unavailableReason: null;
        threadId: string | null;
        profileId: null;
        logicalModels: (typeof NEW_TASK_TARGET)['logicalModels'];
        defaultLogicalModelId: string;
        activeTurnId?: string;
        steerAvailability?: 'available';
        steerUnavailableReason?: null;
      }>;
    } = {
      workspaceId: WORKSPACE_ID,
      threadId: DRAFT_THREAD_ID,
      defaultTargetRef: NEW_TASK_TARGET.targetRef,
      targets: [NEW_TASK_TARGET],
    };
    const { queryClient } = renderAt(
      `/w/${WORKSPACE_ID}/t/${DRAFT_THREAD_ID}`,
      makeClient({
        navigation: [navigationRow(DRAFT_THREAD_ID, 'Task draft', 'task')],
        submitConversation,
        steer,
        dashboard: vi.fn(async () => board),
        targetsRead: vi.fn(async () => catalog),
      })
    );

    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'Intended for a new turn');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByRole('button', { name: 'Edit' })).toBeVisible();
    expect(input).toBeEnabled();
    expect(submitConversation).toHaveBeenCalledTimes(1);

    board = {
      ...board,
      turns: [
        {
          id: RUNNING_TURN_ID,
          owner: { kind: 'workspace', workspaceId: WORKSPACE_ID },
          threadId: DRAFT_THREAD_ID,
          triggerActor: { kind: 'user', id: USER_ID },
          items: [],
          error: null,
          configVersion: null,
          startedAt: TIMESTAMP,
          completedAt: null,
          durationMs: null,
          status: 'running',
        },
      ],
    };
    catalog = {
      ...catalog,
      defaultTargetRef: 'running-worker',
      targets: [
        {
          ...NEW_TASK_TARGET,
          targetRef: 'running-worker',
          kind: 'running-worker',
          label: 'Running worker',
          description: 'This conversation',
          threadId: DRAFT_THREAD_ID,
          activeTurnId: RUNNING_TURN_ID,
          steerAvailability: 'available',
          steerUnavailableReason: null,
        },
      ],
    };
    queryClient.setQueryData(chatKeys.dashboard(WORKSPACE_ID, DRAFT_THREAD_ID), board);
    queryClient.setQueryData(chatKeys.conversationTargets(WORKSPACE_ID, DRAFT_THREAD_ID), catalog);

    const steerButton = await screen.findByRole('button', { name: 'Steer' });
    expect(steerButton).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(input).toHaveValue('Intended for a new turn');
    expect(submitConversation).toHaveBeenCalledTimes(1);
    expect(steer).not.toHaveBeenCalled();

    await user.click(steerButton);
    await waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
    expect(steer).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: DRAFT_THREAD_ID,
        turnId: RUNNING_TURN_ID,
        requestId: expect.any(String),
        input: 'Intended for a new turn',
      })
    );
    expect(submitConversation).toHaveBeenCalledTimes(1);
  });

  it('retries only the route read when the accepted starter send disconnects while opening', async () => {
    const user = userEvent.setup();
    let failedRouteRead = false;
    const navigationOperation = vi.fn().mockImplementation(async (input: { limit?: number }) => {
      if (input.limit === undefined && !failedRouteRead) {
        failedRouteRead = true;
        throw new TypeError('fetch failed');
      }
      return { items: [navigationRow(ASSISTANT_THREAD_ID, 'Assistant', 'chat')] };
    });
    const createThread = vi.fn().mockResolvedValue(threadRecord(ASSISTANT_THREAD_ID, 'Assistant'));
    const submitConversation = vi
      .fn()
      .mockResolvedValue(
        chatResponse(ASSISTANT_THREAD_ID, ASSISTANT_THREAD_ID, ASSISTANT_TARGET.targetRef)
      );
    renderAt('/new', makeClient({ createThread, submitConversation, navigationOperation }));

    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'Open this answer');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await screen.findByText("OpenKit couldn't open that conversation. Try again.");
    expect(input).toBeDisabled();
    const alert = screen
      .getByText("OpenKit couldn't open that conversation. Try again.")
      .closest('[role="alert"]');
    expect(alert).not.toBeNull();
    await user.click(within(alert as HTMLElement).getByRole('button', { name: 'Try again' }));

    await waitFor(() =>
      expect(screen.getByLabelText('Location')).toHaveTextContent(
        `/w/${WORKSPACE_ID}/t/${ASSISTANT_THREAD_ID}`
      )
    );
    expect(submitConversation).toHaveBeenCalledTimes(1);
    expect(createThread).toHaveBeenCalledTimes(1);
  });
});

describe('P3 New Task dialog', () => {
  it('opens the receiving Task thread rather than the created Task draft', async () => {
    const user = userEvent.setup();
    const created = threadRecord(DRAFT_THREAD_ID, 'Task draft');
    const receiving = threadRecord(RECEIVING_THREAD_ID, 'Fix the export');
    const createThread = vi.fn().mockResolvedValue(created);
    const submitConversation = vi
      .fn()
      .mockResolvedValue(chatResponse(created.id, receiving.id, NEW_TASK_TARGET.targetRef));
    const client = makeClient({
      navigation: [navigationRow(receiving.id, 'Fix the export', 'task')],
      createThread,
      submitConversation,
    });
    renderAt('/needs-you', client);

    const dialog = await openDesktopNewTask(user);
    await user.type(
      within(dialog).getByRole('textbox', { name: 'Brief' }),
      'Fix the export\nShow the failing jobs'
    );
    await user.click(within(dialog).getByRole('button', { name: 'Start Task' }));

    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(createThread).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        name: 'Fix the export',
        visibility: 'workspace',
      })
    );
    expect(createThread).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Artifact task' })
    );
    expect(submitConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        threadId: created.id,
        input: 'Fix the export\nShow the failing jobs',
        targetRef: NEW_TASK_TARGET.targetRef,
      })
    );
    expect(client.operations['task.start']).not.toHaveBeenCalled();

    await waitFor(() =>
      expect(screen.getByLabelText('Location')).toHaveTextContent(
        `/w/${WORKSPACE_ID}/t/${receiving.id}`
      )
    );
    expect(screen.getByLabelText('Location')).not.toHaveTextContent(created.id);
  });

  it('names the Sandbox control, defaults to Fresh, and omits workerStorageChoice', async () => {
    const user = userEvent.setup();
    const submitConversation = vi
      .fn()
      .mockResolvedValue(
        chatResponse(DRAFT_THREAD_ID, RECEIVING_THREAD_ID, NEW_TASK_TARGET.targetRef)
      );
    renderAt(
      '/needs-you',
      makeClient({
        navigation: [navigationRow(RECEIVING_THREAD_ID, 'Fresh task', 'task')],
        submitConversation,
      })
    );

    const dialog = await openDesktopNewTask(user);
    const sandbox = within(dialog).getByRole('button', { name: /Sandbox/ });
    expect(sandbox).toHaveTextContent('Fresh');

    await user.type(
      within(dialog).getByRole('textbox', { name: 'Brief' }),
      'Start a fresh Sandbox'
    );
    await user.click(within(dialog).getByRole('button', { name: 'Start Task' }));

    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    expect(submitConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        input: 'Start a fresh Sandbox',
        targetRef: NEW_TASK_TARGET.targetRef,
      })
    );
    expect(submitConversation.mock.calls[0]?.[0]).not.toHaveProperty('workerStorageChoice');
  });

  it('shows the shared-Sandbox consequence and submits its storage choice', async () => {
    const user = userEvent.setup();
    const shared = sharedEnvironment();
    const submitConversation = vi
      .fn()
      .mockResolvedValue(
        chatResponse(DRAFT_THREAD_ID, RECEIVING_THREAD_ID, NEW_TASK_TARGET.targetRef)
      );
    renderAt(
      '/needs-you',
      makeClient({
        navigation: [navigationRow(RECEIVING_THREAD_ID, 'Shared task', 'task')],
        submitConversation,
        threads: [threadRecord(SHARED_SOURCE_THREAD_ID, 'Shared export work')],
        workerEnvironments: [shared],
      })
    );

    const dialog = await openDesktopNewTask(user);
    const sandbox = within(dialog).getByRole('button', { name: /Sandbox/ });
    expect(sandbox).toHaveTextContent('Fresh');

    await user.click(sandbox);
    // The menu-opened dialog reads shared Sandboxes when it opens, so wait for the row.
    const sharedOption = await waitFor(() => {
      const found = screen
        .getAllByRole('option')
        .find((option) => !/^Fresh\b/.test(option.textContent?.trim() ?? ''));
      expect(found).toBeDefined();
      return found!;
    });
    await user.click(sharedOption);

    const consequence = within(dialog).getByText(
      /keeps its files for later work in this Workspace/i
    );
    expect(consequence).toBeVisible();
    expect(consequence).toHaveTextContent(/working files/i);
    expect(consequence).toHaveTextContent(/native session data/i);
    expect(consequence).toHaveTextContent(/secrets placed in the Sandbox/i);
    const start = within(dialog).getByRole('button', { name: 'Start Task' });
    expectBefore(consequence, start);

    await user.type(
      within(dialog).getByRole('textbox', { name: 'Brief' }),
      'Reuse the shared Sandbox'
    );
    await user.click(start);

    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    expect(submitConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        input: 'Reuse the shared Sandbox',
        workerStorageChoice: expect.objectContaining({
          kind: 'selected',
          storageRef: SHARED_STORAGE_REF,
        }),
      })
    );
  });

  it('keeps the New Task brief after a failed submit', async () => {
    const user = userEvent.setup();
    const submitConversation = vi.fn().mockRejectedValue(new Error('Submit failed'));
    renderAt(
      '/needs-you',
      makeClient({
        navigation: [navigationRow(RECEIVING_THREAD_ID, 'Failed task', 'task')],
        submitConversation,
      })
    );

    const dialog = await openDesktopNewTask(user);
    const brief = within(dialog).getByRole('textbox', { name: 'Brief' });
    await user.type(brief, 'Keep this brief');
    await user.click(within(dialog).getByRole('button', { name: 'Start Task' }));

    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    expect(within(dialog).getByRole('textbox', { name: 'Brief' })).toHaveValue('Keep this brief');
    expect(dialog).toBeVisible();
  });

  it('shows why New Task cannot start when Worker model settings are incompatible', async () => {
    const user = userEvent.setup();
    const reason =
      'Model "image-only" cannot start a Worker because it does not accept text input. Choose another model or ask an administrator to check it in Models and providers.';
    renderAt(
      '/needs-you',
      makeClient({
        targets: {
          workspaceId: WORKSPACE_ID,
          threadId: null,
          defaultTargetRef: ASSISTANT_TARGET.targetRef,
          targets: [
            ASSISTANT_TARGET,
            {
              ...NEW_TASK_TARGET,
              availability: 'unavailable' as const,
              unavailableReason: reason,
              logicalModels: [],
            },
          ],
        },
      })
    );

    const dialog = await openDesktopNewTask(user);
    expect(await within(dialog).findByText(reason)).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Start Task' })).toBeDisabled();
  });

  it('explains why Model and Start Task are disabled when the server has no default Agent', async () => {
    const user = userEvent.setup();
    const reason =
      'No default Worker is set. Name one as the Workspace default (workspace.defaultAgentId) or the server default (defaults.defaultAgentId in Server settings).';
    renderAt(
      '/needs-you',
      makeClient({
        targets: {
          workspaceId: WORKSPACE_ID,
          threadId: null,
          defaultTargetRef: ASSISTANT_TARGET.targetRef,
          targets: [
            ASSISTANT_TARGET,
            {
              ...NEW_TASK_TARGET,
              availability: 'unavailable' as const,
              unavailableReason: reason,
              logicalModels: [],
              defaultLogicalModelId: null,
            },
          ],
        },
      })
    );

    const dialog = await openDesktopNewTask(user);
    expect(await within(dialog).findByText(reason)).toBeVisible();
    expect(within(dialog).getByRole('button', { name: /Model/ })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Start Task' })).toBeDisabled();
  });

  it('shows Core setup refusal reason when New Task submit is refused by model settings', async () => {
    const user = userEvent.setup();
    const reason =
      'Model "image-only" cannot start a Worker because it does not accept text input. Choose another model or ask an administrator to check it in Models and providers.';
    const submitConversation = vi
      .fn()
      .mockRejectedValue(await coreFailure(409, 'agent_not_ready', reason));
    renderAt(
      '/needs-you',
      makeClient({
        submitConversation,
      })
    );

    const dialog = await openDesktopNewTask(user);
    await user.type(within(dialog).getByRole('textbox', { name: 'Brief' }), 'Start blocked task');
    await user.click(within(dialog).getByRole('button', { name: 'Start Task' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(reason);
  });

  it('does not retarget a picked warm Worker when it becomes unavailable on refresh, keeps the brief, and requires deliberate reselection', async () => {
    const user = userEvent.setup();
    const warmWorker = {
      ...NEW_TASK_TARGET,
      targetRef: 'warm-worker:agent_codex_host:default',
      kind: 'warm-worker' as const,
      label: 'Codex Agent',
      logicalModels: [
        {
          id: 'codex-model',
          label: 'Codex Model',
          capabilities: ['chat', 'reasoning'],
          reasoningEffortLevels: ['low', 'high'],
        },
      ],
      defaultLogicalModelId: 'codex-model',
    };
    let catalog: {
      workspaceId: string;
      threadId: null;
      defaultTargetRef: string;
      targets: object[];
    } = {
      workspaceId: WORKSPACE_ID,
      threadId: null,
      defaultTargetRef: ASSISTANT_TARGET.targetRef,
      targets: [ASSISTANT_TARGET, NEW_TASK_TARGET, warmWorker],
    };
    const targetsRead = vi.fn().mockImplementation(async () => catalog);
    const submitConversation = vi
      .fn()
      .mockResolvedValue(
        chatResponse(DRAFT_THREAD_ID, RECEIVING_THREAD_ID, NEW_TASK_TARGET.targetRef)
      );
    const { queryClient } = renderAt(
      '/needs-you',
      makeClient({
        navigation: [navigationRow(RECEIVING_THREAD_ID, 'Receiving task', 'task')],
        targetsRead,
        submitConversation,
      })
    );

    const dialog = await openDesktopNewTask(user);
    await user.type(within(dialog).getByRole('textbox', { name: 'Brief' }), 'Audit deploy script');
    await user.click(within(dialog).getByText('Someone already available'));
    await user.click(within(dialog).getByRole('button', { name: 'Codex Agent' }));
    expect(
      within(dialog).getByRole('button', { name: 'Codex Agent', pressed: true })
    ).toBeVisible();

    // Refresh makes the chosen warm Worker unavailable while new-task-worker stays available.
    catalog = {
      ...catalog,
      targets: [
        ASSISTANT_TARGET,
        NEW_TASK_TARGET,
        {
          ...warmWorker,
          availability: 'unavailable' as const,
          unavailableReason: 'Agent agent_codex_host is disabled.',
          logicalModels: [],
          defaultLogicalModelId: null,
        },
      ],
    };
    await queryClient.invalidateQueries();

    expect(
      await within(dialog).findByText(
        'Codex Agent is unavailable: Agent agent_codex_host is disabled. Choose another Worker to continue.'
      )
    ).toBeVisible();
    expect(within(dialog).getByRole('button', { name: /Model/ })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Start Task' })).toBeDisabled();
    expect(
      within(dialog).getByRole('button', { name: 'New Task worker', pressed: false })
    ).toBeVisible();
    expect(within(dialog).getByRole('textbox', { name: 'Brief' })).toHaveValue(
      'Audit deploy script'
    );
    expect(submitConversation).not.toHaveBeenCalled();

    // Deliberately choosing New Task worker adopts its model and submits the retained brief.
    await user.click(within(dialog).getByRole('button', { name: 'New Task worker' }));
    expect(within(dialog).getByRole('button', { name: 'Start Task' })).toBeEnabled();
    await user.click(within(dialog).getByRole('button', { name: 'Start Task' }));

    await waitFor(() => expect(submitConversation).toHaveBeenCalledOnce());
    expect(submitConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        input: 'Audit deploy script',
        targetRef: NEW_TASK_TARGET.targetRef,
        logicalModelId: NEW_TASK_TARGET.defaultLogicalModelId,
      })
    );
    expect(submitConversation.mock.calls[0]![0]).not.toHaveProperty('reasoningEffort');
  });

  it('does not retarget a picked warm Worker when it disappears on refresh, and requires deliberate reselection', async () => {
    const user = userEvent.setup();
    const warmWorker = {
      ...NEW_TASK_TARGET,
      targetRef: 'warm-worker:agent_codex_host:default',
      kind: 'warm-worker' as const,
      label: 'Codex Agent',
    };
    let catalog: {
      workspaceId: string;
      threadId: null;
      defaultTargetRef: string;
      targets: object[];
    } = {
      workspaceId: WORKSPACE_ID,
      threadId: null,
      defaultTargetRef: ASSISTANT_TARGET.targetRef,
      targets: [ASSISTANT_TARGET, NEW_TASK_TARGET, warmWorker],
    };
    const targetsRead = vi.fn().mockImplementation(async () => catalog);
    const submitConversation = vi
      .fn()
      .mockResolvedValue(
        chatResponse(DRAFT_THREAD_ID, RECEIVING_THREAD_ID, NEW_TASK_TARGET.targetRef)
      );
    const { queryClient } = renderAt(
      '/needs-you',
      makeClient({
        navigation: [navigationRow(RECEIVING_THREAD_ID, 'Receiving task', 'task')],
        targetsRead,
        submitConversation,
      })
    );

    const dialog = await openDesktopNewTask(user);
    await user.type(within(dialog).getByRole('textbox', { name: 'Brief' }), 'Verify migration');
    await user.click(within(dialog).getByText('Someone already available'));
    await user.click(within(dialog).getByRole('button', { name: 'Codex Agent' }));

    // Refresh removes the chosen warm Worker while new-task-worker stays available.
    catalog = {
      ...catalog,
      targets: [ASSISTANT_TARGET, NEW_TASK_TARGET],
    };
    await queryClient.invalidateQueries();

    expect(
      await within(dialog).findByText(
        'Codex Agent is no longer available. Choose another Worker to continue.'
      )
    ).toBeVisible();
    expect(within(dialog).getByRole('button', { name: /Model/ })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Start Task' })).toBeDisabled();
    expect(within(dialog).getByRole('textbox', { name: 'Brief' })).toHaveValue('Verify migration');

    // Deliberately choosing New Task worker allows starting the retained brief.
    await user.click(within(dialog).getByRole('button', { name: 'New Task worker' }));
    await user.click(within(dialog).getByRole('button', { name: 'Start Task' }));
    await waitFor(() => expect(submitConversation).toHaveBeenCalledOnce());
    expect(submitConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        input: 'Verify migration',
        targetRef: NEW_TASK_TARGET.targetRef,
      })
    );
  });

  it('preserves the target and request on repeat even if the picked warm Worker vanishes on refresh', async () => {
    const user = userEvent.setup();
    const warmWorker = {
      ...NEW_TASK_TARGET,
      targetRef: 'warm-worker:agent_codex_host:default',
      kind: 'warm-worker' as const,
      label: 'Codex Agent',
    };
    let catalog: {
      workspaceId: string;
      threadId: null;
      defaultTargetRef: string;
      targets: object[];
    } = {
      workspaceId: WORKSPACE_ID,
      threadId: null,
      defaultTargetRef: ASSISTANT_TARGET.targetRef,
      targets: [ASSISTANT_TARGET, NEW_TASK_TARGET, warmWorker],
    };
    const targetsRead = vi.fn().mockImplementation(async () => catalog);
    const submitConversation = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(
        chatResponse(DRAFT_THREAD_ID, RECEIVING_THREAD_ID, warmWorker.targetRef)
      );
    const { queryClient } = renderAt(
      '/needs-you',
      makeClient({
        navigation: [navigationRow(RECEIVING_THREAD_ID, 'Receiving task', 'task')],
        targetsRead,
        submitConversation,
      })
    );

    const dialog = await openDesktopNewTask(user);
    await user.type(within(dialog).getByRole('textbox', { name: 'Brief' }), 'Run nightly check');
    await user.click(within(dialog).getByText('Someone already available'));
    await user.click(within(dialog).getByRole('button', { name: 'Codex Agent' }));
    await user.click(within(dialog).getByRole('button', { name: 'Start Task' }));

    await within(dialog).findByText(unknownOutcome.message);
    const original = structuredClone(submitConversation.mock.calls[0]!);
    catalog = {
      ...catalog,
      targets: [ASSISTANT_TARGET, NEW_TASK_TARGET],
    };
    await queryClient.invalidateQueries();

    await repeatChange(user, within(dialog));
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
    expect(submitConversation.mock.calls[1]).toEqual(original);
    expect(submitConversation.mock.calls[1]![0]).toMatchObject({
      input: 'Run nightly check',
      targetRef: warmWorker.targetRef,
    });
  });

  it('a started Task opens from the dialog that was opened again', async () => {
    const user = userEvent.setup();
    const createThread = vi.fn().mockResolvedValue(threadRecord(DRAFT_THREAD_ID, 'Task draft'));
    const submitConversation = vi
      .fn()
      .mockResolvedValue(
        chatResponse(DRAFT_THREAD_ID, RECEIVING_THREAD_ID, NEW_TASK_TARGET.targetRef)
      );
    let listed = false;
    const navigationOperation = vi.fn(async () => ({
      items: listed ? [navigationRow(RECEIVING_THREAD_ID, 'Receiving task', 'task')] : [],
    }));
    renderAt('/needs-you', makeClient({ navigationOperation, createThread, submitConversation }));
    const dialog = within(await openDesktopNewTask(user));
    await user.type(dialog.getByRole('textbox', { name: 'Brief' }), 'Prepare launch');
    await user.click(dialog.getByRole('button', { name: 'Start Task' }));
    await dialog.findByText(/The task started, but OpenKit couldn't open it/);
    await user.click(dialog.getByRole('button', { name: 'Close New Task' }));
    const reopened = within(await openDesktopNewTask(user));
    listed = true;
    await user.click(await reopened.findByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(screen.getByLabelText('Location').textContent).toBe(
        `/w/${WORKSPACE_ID}/t/${RECEIVING_THREAD_ID}`
      )
    );
    expect(createThread).toHaveBeenCalledOnce();
    expect(submitConversation).toHaveBeenCalledOnce();
  });

  // A-web-late-answer-D1
  it('keeps the next brief and the open dialog when the Task before it starts after Back to draft', async () => {
    const user = userEvent.setup();
    const late = deferred<ReturnType<typeof chatResponse>>();
    const submitConversation = vi.fn().mockReturnValueOnce(late.promise);
    renderAt(
      '/needs-you',
      makeClient({
        navigation: [navigationRow(RECEIVING_THREAD_ID, 'Receiving task', 'task')],
        createThread: vi.fn().mockResolvedValue(threadRecord(DRAFT_THREAD_ID, 'Task draft')),
        submitConversation,
      })
    );
    const dialog = within(await openDesktopNewTask(user));
    const brief = () => dialog.getByRole('textbox', { name: 'Brief' });
    await user.type(brief(), 'First task');
    await waitFor(() => expect(dialog.getByRole('button', { name: 'Start Task' })).toBeEnabled());
    await pressPastDeadline(dialog.getByRole('button', { name: 'Start Task' }));
    await dialog.findByText(unknownOutcome.message);
    await backToDraft(user, dialog);
    await user.clear(brief());
    await user.type(brief(), 'Second task');
    await act(async () =>
      late.resolve(chatResponse(DRAFT_THREAD_ID, RECEIVING_THREAD_ID, NEW_TASK_TARGET.targetRef))
    );
    expect(await dialog.findByText(draftNotice.kept)).toBeVisible();
    expect(brief()).toHaveValue('Second task');
    expect(screen.getByLabelText('Location').textContent).toBe('/needs-you');
    expect(submitConversation).toHaveBeenCalledOnce();
  });

  it('freezes an uncertain New Task start and repeats the same request after reconnect', async () => {
    const user = userEvent.setup();
    const createThread = vi.fn().mockResolvedValue(threadRecord(DRAFT_THREAD_ID, 'Task draft'));
    const submitConversation = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValue(
        chatResponse(DRAFT_THREAD_ID, RECEIVING_THREAD_ID, NEW_TASK_TARGET.targetRef)
      );
    renderAt(
      '/needs-you',
      makeClient({
        navigation: [navigationRow(RECEIVING_THREAD_ID, 'Receiving task', 'task')],
        createThread,
        submitConversation,
      })
    );

    const dialog = await openDesktopNewTask(user);
    const brief = within(dialog).getByRole('textbox', { name: 'Brief' });
    await user.type(brief, 'Start this after reconnecting');
    await user.click(within(dialog).getByRole('button', { name: 'Start Task' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(unknownOutcome.message);
    expect(within(dialog).queryByRole('button', { name: 'Look again' })).toBeNull();
    expect(brief).toBeEnabled();
    expect(brief).toHaveAttribute('readonly');
    expect(within(dialog).getByRole('button', { name: 'Start Task' })).toBeDisabled();

    const original = structuredClone(submitConversation.mock.calls[0]!);
    await repeatChange(user, within(dialog));

    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
    expect(submitConversation.mock.calls[1]).toEqual(original);
    expect(createThread).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.getByLabelText('Location')).toHaveTextContent(
        `/w/${WORKSPACE_ID}/t/${RECEIVING_THREAD_ID}`
      )
    );
  });

  it('repeats an uncertain New Task with the original Sandbox revision after reconnect refresh', async () => {
    const user = userEvent.setup();
    const shared = sharedEnvironment();
    const environmentItems = [shared];
    const workerEnvironmentList = vi
      .fn()
      .mockImplementation(async () => ({ items: environmentItems, nextCursor: null }));
    const createThread = vi.fn().mockResolvedValue(threadRecord(DRAFT_THREAD_ID, 'Task draft'));
    const submitConversation = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValue(
        chatResponse(DRAFT_THREAD_ID, RECEIVING_THREAD_ID, NEW_TASK_TARGET.targetRef)
      );
    renderAt(
      '/needs-you',
      makeClient({
        navigation: [navigationRow(RECEIVING_THREAD_ID, 'Receiving task', 'task')],
        createThread,
        submitConversation,
        threads: [threadRecord(SHARED_SOURCE_THREAD_ID, 'Shared export work')],
        workerEnvironments: environmentItems,
        workerEnvironmentList,
      })
    );

    const dialog = await openDesktopNewTask(user);
    await user.click(within(dialog).getByRole('button', { name: /Sandbox/ }));
    const sharedOption = await waitFor(() => {
      const found = screen
        .getAllByRole('option')
        .find((option) => !/^Fresh\b/.test(option.textContent?.trim() ?? ''));
      expect(found).toBeDefined();
      return found!;
    });
    await user.click(sharedOption);
    await user.type(
      within(dialog).getByRole('textbox', { name: 'Brief' }),
      'Keep the exact Sandbox'
    );
    await user.click(within(dialog).getByRole('button', { name: 'Start Task' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(unknownOutcome.message);
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    const first = submitConversation.mock.calls[0]?.[0];
    expect(first.workerStorageChoice).toMatchObject({ expectedRevision: 4 });

    environmentItems[0] = { ...shared, revision: 5 };
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(workerEnvironmentList).toHaveBeenCalledTimes(2));

    const original = structuredClone(submitConversation.mock.calls[0]!);
    await repeatChange(user, within(dialog));

    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
    const retry = submitConversation.mock.calls[1]?.[0];
    expect(submitConversation.mock.calls[1]).toEqual(original);
    expect(retry.workerStorageChoice).toMatchObject({ expectedRevision: 4 });
  });

  it('shows no Shard, host path, credential, or AgentSession', async () => {
    const user = userEvent.setup();
    renderAt('/needs-you', makeClient());

    const dialog = await openDesktopNewTask(user);
    expect(dialog).not.toHaveTextContent(/shard/i);
    expect(dialog).not.toHaveTextContent(/agent\s*session/i);
    expect(dialog).not.toHaveTextContent(/credential/i);
    expect(dialog).not.toHaveTextContent(/\/(?:home|Users|var|tmp)\//);

    expect(within(dialog).queryByRole('textbox', { name: /shard/i })).not.toBeInTheDocument();
    expect(
      within(dialog).queryByRole('textbox', { name: /agent\s*session/i })
    ).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('textbox', { name: /credential/i })).not.toBeInTheDocument();
  });

  it('opens New Task from the phone Work Tasks list', async () => {
    setViewportWidth(360);
    const user = userEvent.setup();
    renderAt('/work', makeClient());

    await user.click(await screen.findByRole('tab', { name: 'Tasks' }));
    await user.click(await screen.findByRole('button', { name: 'New Task' }));

    const dialog = await screen.findByRole('dialog', { name: 'New Task' });
    expect(within(dialog).getByRole('button', { name: 'Start Task' })).toBeVisible();
  });

  it('closes the phone New Task and New Goal sheets from an icon control with a 44px touch hit area', async () => {
    setViewportWidth(390);
    const user = userEvent.setup();
    renderAt('/work', makeClient());

    await user.click(await screen.findByRole('tab', { name: 'Tasks' }));
    await user.click(await screen.findByRole('button', { name: 'New Task' }));
    const task = await screen.findByRole('dialog', { name: 'New Task' });
    const closeTask = within(task).getByRole('button', { name: 'Close New Task' });
    expect(closeTask).toHaveClass('ok-action-icon');
    await user.click(closeTask);
    expect(screen.queryByRole('dialog', { name: 'New Task' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Goals' }));
    await user.click(await screen.findByRole('button', { name: 'New Goal' }));
    const goal = await screen.findByRole('dialog', { name: 'New Goal' });
    const closeGoal = within(goal).getByRole('button', { name: 'Close New Goal' });
    expect(closeGoal).toHaveClass('ok-action-icon');
    await user.click(closeGoal);
    expect(screen.queryByRole('dialog', { name: 'New Goal' })).not.toBeInTheDocument();
  });
});

describe('P3 New Goal dialog', () => {
  it('sends the Goal intent with pasted paragraphs and the final line break', async () => {
    const user = userEvent.setup();
    const intent = 'Draft a guide.\n\nInclude maps.\n';
    const goalCreate = vi.fn().mockResolvedValue(goalView(intent));
    renderAt('/needs-you', makeClient({ goalCreate, goal: goalView(intent) }));
    const dialog = await openDesktopNewGoal(user);
    await user.click(within(dialog).getByRole('textbox', { name: 'Goal intent' }));
    await user.paste(intent);
    await user.click(within(dialog).getByRole('button', { name: 'Create Goal' }));
    await waitFor(() =>
      expect(goalCreate).toHaveBeenCalledWith(expect.objectContaining({ intent }))
    );
  });

  it('a Goal whose answer was lost opens after the dialog was closed and opened again', async () => {
    const user = userEvent.setup();
    const created = goalView('Plan the launch');
    const goalCreate = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue(created);
    renderAt('/needs-you', makeClient({ goalCreate, goal: created }));
    const dialog = within(await openDesktopNewGoal(user));
    await user.type(dialog.getByRole('textbox', { name: 'Goal intent' }), 'Plan the launch');
    await user.click(dialog.getByRole('button', { name: 'Create Goal' }));
    await dialog.findByText(unknownOutcome.goal);
    const first = structuredClone(goalCreate.mock.calls[0]!);
    expect(first[0]).toMatchObject({ intent: 'Plan the launch', requestId: expect.any(String) });
    await user.click(dialog.getByRole('button', { name: 'Close New Goal' }));
    const reopened = within(await openDesktopNewGoal(user));
    expect(await reopened.findByText(unknownOutcome.goal)).toBeVisible();
    expect(reopened.getByRole('textbox', { name: 'Goal intent' })).toHaveValue('Plan the launch');
    expect(goalCreate).toHaveBeenCalledOnce();
    await repeatChange(user, reopened);
    await waitFor(() =>
      expect(screen.getByLabelText('Location').textContent).toBe(
        `/w/${WORKSPACE_ID}/t/${GOAL_THREAD_ID}`
      )
    );
    expect(goalCreate).toHaveBeenCalledTimes(2);
    expect(goalCreate.mock.calls[1]).toEqual(first);
    const fresh = within(await openDesktopNewGoal(user));
    expect(fresh.getByRole('textbox', { name: 'Goal intent' })).toHaveValue('');
    expect(fresh.getByRole('button', { name: 'Create Goal' })).toBeDisabled();
  });

  it('a late answer does not take a person to the new Goal', async () => {
    const user = userEvent.setup();
    const created = goalView('Plan the launch');
    advanceAccountGeneration();
    const pending = deferred<typeof created>();
    const goalCreate = vi.fn().mockReturnValue(pending.promise);
    renderAt('/needs-you', makeClient({ goalCreate, goal: created }));
    const dialog = within(await openDesktopNewGoal(user));
    await user.type(dialog.getByRole('textbox', { name: 'Goal intent' }), 'Plan the launch');
    await user.click(dialog.getByRole('button', { name: 'Create Goal' }));
    await waitFor(() => expect(goalCreate).toHaveBeenCalledOnce());
    await user.click(dialog.getByRole('button', { name: 'Close New Goal' }));
    await user.click(screen.getByRole('button', { name: 'Knowledge' }));
    const canLeave = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    expect(screen.getByLabelText('Location').textContent).toBe('/knowledge');
    expect(canLeave()).toBe(false);
    await act(async () => pending.resolve(created));
    await waitFor(() => expect(canLeave()).toBe(true));
    const fresh = within(await openDesktopNewGoal(user));
    expect(fresh.getByRole('textbox', { name: 'Goal intent' })).toHaveValue('');
    expect(screen.getByLabelText('Location').textContent).toBe('/knowledge');
    expect(goalCreate).toHaveBeenCalledOnce();
  });

  it('creates a Goal from the Goals list and opens the new Goal', async () => {
    const user = userEvent.setup();
    const created = goalView('Plan the launch');
    const goalCreate = vi.fn().mockResolvedValue(created);
    renderAt('/needs-you', makeClient({ goalCreate, goal: created }));

    const dialog = await openDesktopNewGoal(user);
    const intent = within(dialog).getByRole('textbox', { name: 'Goal intent' });
    expect(within(dialog).getAllByRole('textbox')).toHaveLength(1);
    expect(within(dialog).queryByRole('button', { name: /Model$/i })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /Thinking/ })).not.toBeInTheDocument();

    await user.type(intent, 'Plan the launch');
    await user.click(within(dialog).getByRole('button', { name: /Create Goal|Start Goal/ }));

    await waitFor(() => expect(goalCreate).toHaveBeenCalledTimes(1));
    expect(goalCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        requestId: expect.any(String),
        intent: 'Plan the launch',
      })
    );
    expect(goalCreate.mock.calls[0]?.[0]).not.toHaveProperty('originThreadId');

    await waitFor(() =>
      expect(screen.getByLabelText('Location')).toHaveTextContent(
        `/w/${WORKSPACE_ID}/t/${GOAL_THREAD_ID}`
      )
    );
  });
});

/** Adds a second Workspace so a switch is an authorized selection, not a cleared one. */
function allowWorkspaceSwitch(client: CoreClient) {
  (client.operations['workspace.list'] as ReturnType<typeof vi.fn>).mockResolvedValue({
    items: [
      { id: WORKSPACE_ID, name: 'Alpha' },
      { id: OTHER_WORKSPACE_ID, name: 'Beta' },
    ].map((workspace) => ({
      workspace: { ...workspace, kind: 'general' },
      membershipStatus: 'active',
      accessCause: 'membership',
      effectiveRole: 'owner',
      isOwner: true,
      ownerUserId: USER_ID,
      membershipRevision: 1,
      registryRevision: 1,
    })),
  });
}

describe('P3 review: Assistant admission', () => {
  it('does not send the Assistant composer to a Worker when the Assistant is unavailable', async () => {
    const createThread = vi.fn();
    const submitConversation = vi.fn();
    const client = makeClient({
      createThread,
      submitConversation,
      targets: {
        workspaceId: WORKSPACE_ID,
        threadId: null,
        defaultTargetRef: NEW_TASK_TARGET.targetRef,
        targets: [
          { ...ASSISTANT_TARGET, availability: 'unavailable', unavailableReason: 'Not configured' },
          NEW_TASK_TARGET,
        ],
      },
    });
    renderAt('/new', client);

    expect(await screen.findByText('The Assistant is not available.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Conversation agent/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    expect(createThread).not.toHaveBeenCalled();
    expect(submitConversation).not.toHaveBeenCalled();
  });

  it('waits for navigation before it will create an Assistant thread', async () => {
    const user = userEvent.setup();
    const pending: Array<(value: { items: ReturnType<typeof navigationRow>[] }) => void> = [];
    const createThread = vi.fn().mockResolvedValue(threadRecord(ASSISTANT_THREAD_ID, 'Assistant'));
    const submitConversation = vi
      .fn()
      .mockResolvedValue(
        chatResponse(ASSISTANT_THREAD_ID, ASSISTANT_THREAD_ID, ASSISTANT_TARGET.targetRef)
      );
    const client = makeClient({
      createThread,
      submitConversation,
      navigationOperation: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            pending.push(resolve);
          })
      ),
    });
    renderAt('/new', client);

    const input = await screen.findByRole('textbox', { name: 'Message' });
    expect(screen.getByText('Checking the Assistant.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    await user.type(input, 'Hello Assistant');
    expect(createThread).not.toHaveBeenCalled();
    expect(submitConversation).not.toHaveBeenCalled();

    await act(async () => {
      for (const resolve of pending) {
        resolve({ items: [navigationRow(ASSISTANT_THREAD_ID, 'Assistant', 'chat')] });
      }
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    // Core's Timeline opener resolves the origin once navigation has loaded.
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(submitConversation).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: ASSISTANT_THREAD_ID, input: 'Hello Assistant' })
    );
  });

  it('never sends the New draft to a shared Chat; it opens the Assistant Timeline first', async () => {
    const user = userEvent.setup();
    const createThread = vi.fn().mockResolvedValue(threadRecord(ASSISTANT_THREAD_ID, 'Assistant'));
    const submitConversation = vi
      .fn()
      .mockResolvedValue(
        chatResponse(ASSISTANT_THREAD_ID, ASSISTANT_THREAD_ID, ASSISTANT_TARGET.targetRef)
      );
    const client = makeClient({
      createThread,
      submitConversation,
      navigationOperation: vi.fn().mockResolvedValue({
        items: [navigationRow(SHARED_SOURCE_THREAD_ID, 'Team chat', 'chat')],
      }),
    });
    renderAt('/new', client);

    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'A new topic');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(createThread.mock.calls[0]?.[0]).not.toHaveProperty('visibility');
    expect(createThread.mock.invocationCallOrder[0]).toBeLessThan(
      submitConversation.mock.invocationCallOrder[0] ?? 0
    );
    expect(submitConversation).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: ASSISTANT_THREAD_ID, input: 'A new topic' })
    );
    expect(submitConversation).not.toHaveBeenCalledWith(
      expect.objectContaining({ threadId: SHARED_SOURCE_THREAD_ID })
    );
  });

  it('sends the New draft to the Timeline Core opens, never a newer private Knowledge Manager Thread', async () => {
    const user = userEvent.setup();
    const createThread = vi.fn().mockResolvedValue(threadRecord(ASSISTANT_THREAD_ID, 'Assistant'));
    const submitConversation = vi
      .fn()
      .mockResolvedValue(
        chatResponse(ASSISTANT_THREAD_ID, ASSISTANT_THREAD_ID, ASSISTANT_TARGET.targetRef)
      );
    const client = makeClient({
      createThread,
      submitConversation,
      // Navigation lists the newer Knowledge Manager Thread first among the private chat rows.
      navigationOperation: vi.fn().mockResolvedValue({
        items: [
          navigationRow(KNOWLEDGE_THREAD_ID, 'Knowledge query', 'chat'),
          navigationRow(ASSISTANT_THREAD_ID, 'Assistant', 'chat'),
        ],
      }),
    });
    renderAt('/new', client);

    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'A new topic');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    expect(submitConversation).not.toHaveBeenCalledWith(
      expect.objectContaining({ threadId: KNOWLEDGE_THREAD_ID })
    );
    expect(submitConversation).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: ASSISTANT_THREAD_ID, input: 'A new topic' })
    );
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(createThread.mock.calls[0]?.[0]).not.toHaveProperty('visibility');
    expect(createThread.mock.invocationCallOrder[0]).toBeLessThan(
      submitConversation.mock.invocationCallOrder[0] ?? 0
    );
    await waitFor(() =>
      expect(screen.getByLabelText('Location')).toHaveTextContent(
        `/w/${WORKSPACE_ID}/t/${ASSISTANT_THREAD_ID}`
      )
    );
  });

  it('retries a failed Assistant navigation read instead of creating a thread', async () => {
    const user = userEvent.setup();
    const createThread = vi.fn();
    const navigation = vi.fn().mockRejectedValue(new Error('Navigation failed'));
    const client = makeClient({ createThread, navigationOperation: navigation });
    renderAt('/new', client);

    expect(await screen.findByText("Couldn't load the Assistant.")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't load recent chats.");
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(navigation.mock.calls.length).toBeGreaterThan(1));
    expect(createThread).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
  });

  it('opens the accepted Assistant message by retrying only the missing classification read', async () => {
    const user = userEvent.setup();
    const rows = {
      current: [navigationRow(ASSISTANT_THREAD_ID, 'Assistant', 'chat')],
    };
    const navigation = vi.fn().mockImplementation(async () => ({ items: rows.current }));
    const createThread = vi.fn().mockResolvedValue(threadRecord(ASSISTANT_THREAD_ID, 'Assistant'));
    const submitConversation = vi
      .fn()
      .mockResolvedValue(
        chatResponse(ASSISTANT_THREAD_ID, RECEIVING_THREAD_ID, ASSISTANT_TARGET.targetRef)
      );
    const client = makeClient({
      createThread,
      submitConversation,
      navigationOperation: navigation,
    });
    renderAt('/new', client);

    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'Hand off this work');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("OpenKit couldn't open that conversation. Try again.");
    expect(input).toHaveValue('');
    expect(submitConversation).toHaveBeenCalledTimes(1);
    expect(createThread).toHaveBeenCalledTimes(1);
    const requestId = submitConversation.mock.calls[0]?.[0]?.requestId;

    rows.current = [
      navigationRow(ASSISTANT_THREAD_ID, 'Assistant', 'chat'),
      navigationRow(RECEIVING_THREAD_ID, 'Receiving task', 'task'),
    ];
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));

    await waitFor(() =>
      expect(screen.getByLabelText('Location')).toHaveTextContent(
        `/w/${WORKSPACE_ID}/t/${RECEIVING_THREAD_ID}`
      )
    );
    expect(submitConversation).toHaveBeenCalledTimes(1);
    expect(submitConversation.mock.calls[0]?.[0]?.requestId).toBe(requestId);
    expect(createThread).toHaveBeenCalledTimes(1);
  });
});

describe('P3 review: New Task admission and Workspace scope', () => {
  it('confirms file handoff before a Worker submission and reuses that consent', async () => {
    const user = userEvent.setup();
    const createThread = vi.fn().mockResolvedValue(threadRecord(DRAFT_THREAD_ID, 'Ship the notes'));
    const submitConversation = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    const client = makeClient({
      navigation: [navigationRow(RECEIVING_THREAD_ID, 'Task', 'task')],
      createThread,
      submitConversation,
      targets: {
        ...targetCatalog(),
        targets: [
          ASSISTANT_TARGET,
          {
            ...NEW_TASK_TARGET,
            requiresFileHandoffConfirmation: true,
            label: 'New Task',
          },
        ],
      },
    });
    renderAt('/needs-you', client);

    const dialog = await openDesktopNewTask(user);
    const file = new File(['notes'], 'export.txt', { type: 'text/plain' });
    await user.type(within(dialog).getByRole('textbox', { name: 'Brief' }), 'Ship the notes');
    await user.upload(within(dialog).getByLabelText('Task files'), file);
    await user.click(within(dialog).getByRole('button', { name: 'Start Task' }));

    const confirmation = await screen.findByRole('dialog', {
      name: 'Share selected files with Worker',
    });
    expect(within(confirmation).getByText('Alpha', { exact: true })).toBeInTheDocument();
    expect(within(confirmation).getByLabelText('Work brief')).toHaveTextContent('Ship the notes');
    expect(within(confirmation).getByText('export.txt', { exact: true })).toBeInTheDocument();
    expect(submitConversation).not.toHaveBeenCalled();
    expect(createThread).not.toHaveBeenCalled();
    expect(confirmation).not.toHaveTextContent(/shard/i);

    await user.click(within(confirmation).getByRole('button', { name: 'Share files and send' }));
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    expect(createThread).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        name: 'Ship the notes',
        visibility: 'workspace',
      })
    );
    const first = structuredClone(submitConversation.mock.calls[0]?.[0]);
    expect(first).toEqual(
      expect.objectContaining({
        input: 'Ship the notes',
        fileHandoffConfirmed: true,
        fileInputs: [expect.objectContaining({ name: file.name, sizeBytes: file.size })],
        requestId: expect.any(String),
      })
    );
    expect(within(dialog).getByRole('textbox', { name: 'Brief' })).toHaveValue('Ship the notes');

    await repeatChange(user, within(dialog));
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
    expect(
      screen.queryByRole('dialog', { name: 'Share selected files with Worker' })
    ).not.toBeInTheDocument();
    expect(submitConversation.mock.calls[1]?.[0]).toEqual(first);
    expect(createThread).toHaveBeenCalledTimes(1);
  });

  it('confirms a private brief with no files before a Worker submission', async () => {
    const user = userEvent.setup();
    const createThread = vi.fn().mockResolvedValue(threadRecord(DRAFT_THREAD_ID, 'Ship the notes'));
    const submitConversation = vi
      .fn()
      .mockResolvedValue(
        chatResponse(DRAFT_THREAD_ID, RECEIVING_THREAD_ID, NEW_TASK_TARGET.targetRef)
      );
    const client = makeClient({
      navigation: [navigationRow(RECEIVING_THREAD_ID, 'Task', 'task')],
      createThread,
      submitConversation,
      targets: {
        ...targetCatalog(),
        targets: [
          ASSISTANT_TARGET,
          {
            ...NEW_TASK_TARGET,
            requiresFileHandoffConfirmation: true,
            label: 'New Task',
          },
        ],
      },
    });
    renderAt('/needs-you', client);

    const dialog = await openDesktopNewTask(user);
    await user.type(within(dialog).getByRole('textbox', { name: 'Brief' }), 'Ship the notes');
    await user.click(within(dialog).getByRole('button', { name: 'Start Task' }));

    const confirmation = await screen.findByRole('dialog', {
      name: 'Confirm this message for Worker',
    });
    expect(within(confirmation).getByText('Alpha', { exact: true })).toBeInTheDocument();
    expect(within(confirmation).getByLabelText('Work brief')).toHaveTextContent('Ship the notes');
    expect(within(confirmation).queryByLabelText('Files to share')).not.toBeInTheDocument();
    expect(submitConversation).not.toHaveBeenCalled();
    expect(createThread).not.toHaveBeenCalled();

    await user.click(within(confirmation).getByRole('button', { name: 'Confirm and send' }));
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    expect(submitConversation.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        input: 'Ship the notes',
        fileHandoffConfirmed: true,
      })
    );
  });

  it('does not show the catalog Shard label for the default New Task target', async () => {
    const user = userEvent.setup();
    const client = makeClient({
      targets: {
        ...targetCatalog(),
        targets: [
          ASSISTANT_TARGET,
          { ...NEW_TASK_TARGET, label: 'New Task' },
          {
            ...NEW_TASK_TARGET,
            targetRef: 'warm-worker:agent_codex_host:default',
            kind: 'warm-worker',
            label: 'Codex Agent',
          },
        ],
      },
    });
    renderAt('/needs-you', client);

    const dialog = await openDesktopNewTask(user);
    await user.click(within(dialog).getByText('Someone already available'));
    expect(dialog).not.toHaveTextContent(/shard/i);
    expect(
      within(dialog).getByRole('button', { name: 'New Task worker', pressed: true })
    ).toBeInTheDocument();
    const codex = within(dialog).getByRole('button', { name: 'Codex Agent', pressed: false });
    await user.click(codex);
    expect(
      within(dialog).getByRole('button', { name: 'Codex Agent', pressed: true })
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: 'New Task worker', pressed: false })
    ).toBeInTheDocument();
  });

  it('drops a failed New Task when the Workspace changes and retries in the new Workspace', async () => {
    const user = userEvent.setup();
    const betaDraftId = 'th_019a0000-0000-7000-8000-000000000109';
    const createThread = vi
      .fn()
      .mockResolvedValueOnce(threadRecord(DRAFT_THREAD_ID, 'Alpha draft'))
      .mockResolvedValueOnce(threadRecord(betaDraftId, 'Beta draft'));
    const submitConversation = vi
      .fn()
      .mockRejectedValueOnce(new Error('Submit failed'))
      .mockResolvedValue(
        chatResponse(DRAFT_THREAD_ID, RECEIVING_THREAD_ID, NEW_TASK_TARGET.targetRef)
      );
    const client = makeClient({
      navigation: [navigationRow(RECEIVING_THREAD_ID, 'Receiving task', 'task')],
      createThread,
      submitConversation,
    });
    allowWorkspaceSwitch(client);
    renderAt('/needs-you', client);

    const dialog = await openDesktopNewTask(user);
    await user.type(within(dialog).getByRole('textbox', { name: 'Brief' }), 'Keep Alpha');
    await user.click(within(dialog).getByRole('button', { name: 'Start Task' }));
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));
    expect(submitConversation.mock.calls[0]?.[0]?.workspaceId).toBe(WORKSPACE_ID);

    await act(async () => {
      useWorkspaceStore.setState({ currentWorkspaceId: OTHER_WORKSPACE_ID });
    });
    expect(screen.queryByDisplayValue('Keep Alpha')).not.toBeInTheDocument();
    const next = await openDesktopNewTask(user);
    expect(within(next).getByRole('textbox', { name: 'Brief' })).toHaveValue('');
    await user.type(within(next).getByRole('textbox', { name: 'Brief' }), 'Beta task');
    await user.click(within(next).getByRole('button', { name: 'Start Task' }));

    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(2));
    expect(submitConversation.mock.calls[1]?.[0]?.workspaceId).toBe(OTHER_WORKSPACE_ID);
    expect(submitConversation.mock.calls[1]?.[0]?.input).toBe('Beta task');
    expect(submitConversation.mock.calls[1]?.[0]?.threadId).toBe(betaDraftId);
    expect(createThread.mock.calls[0]?.[0]?.workspaceId).toBe(WORKSPACE_ID);
    expect(createThread.mock.calls[1]?.[0]?.workspaceId).toBe(OTHER_WORKSPACE_ID);
  });

  it('does not open a Task after the Workspace changes during submit', async () => {
    const user = userEvent.setup();
    let release: (value: ReturnType<typeof chatResponse>) => void = () => undefined;
    const submitConversation = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    const client = makeClient({
      navigation: [navigationRow(RECEIVING_THREAD_ID, 'Receiving task', 'task')],
      submitConversation,
    });
    allowWorkspaceSwitch(client);
    renderAt('/needs-you', client);

    const dialog = await openDesktopNewTask(user);
    await user.type(within(dialog).getByRole('textbox', { name: 'Brief' }), 'In flight');
    await user.click(within(dialog).getByRole('button', { name: 'Start Task' }));
    await waitFor(() => expect(submitConversation).toHaveBeenCalledTimes(1));

    await act(async () => {
      useWorkspaceStore.setState({ currentWorkspaceId: OTHER_WORKSPACE_ID });
    });
    await act(async () => {
      release(chatResponse(DRAFT_THREAD_ID, RECEIVING_THREAD_ID, NEW_TASK_TARGET.targetRef));
    });
    await waitFor(() => expect(screen.getByLabelText('Location')).toHaveTextContent('/needs-you'));
    expect(screen.getByLabelText('Location')).not.toHaveTextContent(RECEIVING_THREAD_ID);
    expect(screen.queryByDisplayValue('In flight')).not.toBeInTheDocument();
  });
});

describe('P3 review: New Goal Workspace scope', () => {
  it('keeps the uncertain Goal in its own Workspace when the person switches back', async () => {
    const user = userEvent.setup();
    const goalCreate = vi
      .fn()
      .mockRejectedValueOnce(new Error('Create failed'))
      .mockResolvedValue(goalView('Beta goal'));
    const client = makeClient({ goalCreate, goal: goalView('Beta goal') });
    allowWorkspaceSwitch(client);
    renderAt('/needs-you', client);

    const dialog = await openDesktopNewGoal(user);
    await user.type(within(dialog).getByRole('textbox', { name: 'Goal intent' }), 'Keep Alpha');
    await user.click(within(dialog).getByRole('button', { name: 'Create Goal' }));
    await waitFor(() => expect(goalCreate).toHaveBeenCalledTimes(1));
    expect(goalCreate.mock.calls[0]?.[0]?.workspaceId).toBe(WORKSPACE_ID);

    await act(async () => {
      useWorkspaceStore.setState({ currentWorkspaceId: OTHER_WORKSPACE_ID });
    });
    const next = await openDesktopNewGoal(user);
    expect(within(next).getByRole('textbox', { name: 'Goal intent' })).toHaveValue('');
    await user.type(within(next).getByRole('textbox', { name: 'Goal intent' }), 'Beta goal');
    await user.click(within(next).getByRole('button', { name: 'Create Goal' }));

    await waitFor(() => expect(goalCreate).toHaveBeenCalledTimes(2));
    expect(goalCreate.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ workspaceId: OTHER_WORKSPACE_ID, intent: 'Beta goal' })
    );
    expect(goalCreate.mock.calls[1]?.[0]?.requestId).not.toBe(
      goalCreate.mock.calls[0]?.[0]?.requestId
    );
    const original = await openDesktopNewGoal(user, 'Alpha');
    expect(await within(original).findByText(unknownOutcome.goal)).toBeVisible();
    expect(within(original).getByRole('textbox', { name: 'Goal intent' })).toHaveValue(
      'Keep Alpha'
    );
    expect(goalCreate).toHaveBeenCalledTimes(2);
  });

  it('does not open a Goal after the Workspace changes during create', async () => {
    const user = userEvent.setup();
    let release: (value: ReturnType<typeof goalView>) => void = () => undefined;
    const goalCreate = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    const client = makeClient({ goalCreate });
    allowWorkspaceSwitch(client);
    renderAt('/needs-you', client);

    const dialog = await openDesktopNewGoal(user);
    await user.type(within(dialog).getByRole('textbox', { name: 'Goal intent' }), 'In flight');
    await user.click(within(dialog).getByRole('button', { name: 'Create Goal' }));
    await waitFor(() => expect(goalCreate).toHaveBeenCalledTimes(1));

    await act(async () => {
      useWorkspaceStore.setState({ currentWorkspaceId: OTHER_WORKSPACE_ID });
    });
    await act(async () => {
      release(goalView('In flight'));
    });
    await waitFor(() => expect(screen.getByLabelText('Location')).toHaveTextContent('/needs-you'));
    expect(screen.getByLabelText('Location')).not.toHaveTextContent('/goals/');
    expect(screen.queryByDisplayValue('In flight')).not.toBeInTheDocument();
  });
});

describe('Thread route activity beyond the first navigation page', () => {
  /** A first page of 50 Chat rows that ends with a continuation cursor. */
  function firstPage() {
    return {
      items: Array.from({ length: 50 }, (_, index) =>
        navigationRow(
          `th_019a0000-0000-7000-8000-${String(900000000000 + index)}`,
          `Chat ${index}`,
          'chat'
        )
      ),
      nextCursor: 'page-2',
    };
  }

  it('reads the next page and opens a Goal there as a Goal, not as Chat', async () => {
    const navigation = vi
      .fn()
      .mockImplementation(async ({ cursor }) =>
        cursor === 'page-2'
          ? { items: [navigationRow(GOAL_THREAD_ID, 'Plan the launch', 'goal')], nextCursor: null }
          : firstPage()
      );
    const client = makeClient({ navigationOperation: navigation });
    renderAt(`/w/${WORKSPACE_ID}/t/${GOAL_THREAD_ID}`, client);

    await waitFor(() =>
      expect(client.operations['goal.read']).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: WORKSPACE_ID })
      )
    );
    expect(navigation).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'page-2' }));
  });

  it('keeps a failed navigation read retryable instead of opening Chat', async () => {
    const user = userEvent.setup();
    const reads = { failing: true };
    const navigation = vi.fn().mockImplementation(async () => {
      if (reads.failing) throw new Error('offline');
      return {
        items: [navigationRow(GOAL_THREAD_ID, 'Plan the launch', 'goal')],
        nextCursor: null,
      };
    });
    const client = makeClient({ navigationOperation: navigation });
    renderAt(`/w/${WORKSPACE_ID}/t/${GOAL_THREAD_ID}`, client);

    const message = await screen.findByText("Couldn't open this Thread.");
    expect(document.querySelector('[data-timeline-scroll]')).toBeNull();
    expect(client.operations['goal.read']).not.toHaveBeenCalled();
    const alert = message.closest('[role="alert"]') as HTMLElement;
    reads.failing = false;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    // goal.read is the Goal page's read; a Chat visit never makes it.
    await waitFor(() => expect(client.operations['goal.read']).toHaveBeenCalled());
  });
});

/** Every place that opens New Task and New Goal. The phone drawer stays open over its page. */
const startPlaces = [
  {
    place: 'the phone Work page',
    path: '/work',
    width: 390,
    async open(user: User, title: string) {
      await user.click(await screen.findByRole('tab', { name: `${title.slice(4)}s` }));
      await user.click(await screen.findByRole('button', { name: title }));
    },
    drawer: undefined,
  },
  {
    place: 'the phone navigation',
    path: '/needs-you',
    width: 390,
    async open(user: User, title: string) {
      await user.click(await screen.findByRole('button', { name: 'More' }));
      await openFromWorkspaceMenu(user, title);
    },
    drawer: 'More',
  },
  {
    place: 'the desktop sidebar',
    path: '/needs-you',
    width: 1024,
    open: openFromWorkspaceMenu,
    drawer: undefined,
  },
];

async function openFromWorkspaceMenu(user: User, title: string) {
  await (title === 'New Task' ? openDesktopNewTask(user) : openDesktopNewGoal(user));
}

const startedWork = [
  {
    what: 'a Goal',
    title: 'New Goal',
    field: 'Goal intent',
    press: 'Create Goal',
    notice: unknownOutcome.goal,
    saved: undefined,
  },
  {
    what: 'the brief of a Task',
    title: 'New Task',
    field: 'Brief',
    press: 'Start Task',
    notice: unknownOutcome.message,
    saved: draftNotice.cleared,
  },
];

// A-web-late-answer-P2
describe.each(startPlaces)('Work started from $place, after its dialog was closed', (from) => {
  it.each(['Leave it', 'Dismiss'])(
    'keeps the unsent Task brief in view for %s on its creation notice',
    async (ending) => {
      const user = userEvent.setup();
      setViewportWidth(from.width);
      const late = deferred<unknown>();
      const createThread = vi.fn().mockReturnValue(late.promise);
      const submitConversation = vi.fn();
      const client = makeClient({
        createThread,
        submitConversation,
        targets: {
          ...targetCatalog(),
          targets: [
            ASSISTANT_TARGET,
            { ...NEW_TASK_TARGET, requiresFileHandoffConfirmation: true, label: 'New Task' },
          ],
        },
      });
      renderAt(from.path, client);
      await from.open(user, 'New Task');
      const dialog = within(await screen.findByRole('dialog', { name: 'New Task' }));
      const brief = 'Plan the launch and compare the attached notes with the original schedule.';
      const file = new File(['notes'], 'schedule.txt', { type: 'text/plain' });
      await user.type(dialog.getByRole('textbox', { name: 'Brief' }), brief);
      await user.upload(dialog.getByLabelText('Task files'), file);
      await user.click(dialog.getByRole('button', { name: 'Start Task' }));
      const consent = await screen.findByRole('dialog', {
        name: 'Share selected files with Worker',
      });
      await pressPastDeadline(
        within(consent).getByRole('button', { name: 'Share files and send' })
      );
      const unknown = "We don't know if the Task was created.";
      const saved = 'The conversation was created. Your message was not sent.';
      expect(await dialog.findByText(unknown)).toBeVisible();
      await user.click(dialog.getByRole('button', { name: 'Close New Task' }));

      async function outside(message: string, action?: string) {
        const opener = from.drawer
          ? within(screen.getByRole('dialog', { name: from.drawer }))
          : screen;
        expect(await opener.findAllByText(message)).toHaveLength(1);
        expect(screen.queryByRole('dialog', { name: 'New Task' })).toBeNull();
        expect(opener.queryByRole('button', { name: /^(Leave it|Dismiss)$/ })).toBeNull();
        if (action) expect(await opener.findByRole('button', { name: action })).toBeEnabled();
      }
      const created = threadRecord(DRAFT_THREAD_ID, 'Plan the launch');
      await outside(unknown, 'Look again');
      if (ending === 'Dismiss') {
        const list = client.operations['thread.list'];
        const read = deferred<Awaited<ReturnType<typeof list>>>();
        vi.mocked(list).mockReturnValueOnce(read.promise);
        await act(async () => late.resolve(created));
        await outside(saved, 'Read again');
        await act(async () => read.resolve({ items: [created] }));
        await waitFor(() =>
          expect(screen.queryByRole('button', { name: 'Read again' })).toBeNull()
        );
        await outside(saved);
      }

      if (from.drawer) await openDesktopNewTask(user);
      else await from.open(user, 'New Task');
      const reopened = within(await screen.findByRole('dialog', { name: 'New Task' }));
      function expectBrief() {
        expect(reopened.getByRole('textbox', { name: 'Brief' })).toHaveValue(brief);
        expect(reopened.getByText(file.name)).toBeVisible();
      }
      expectBrief();
      await user.click(await reopened.findByRole('button', { name: ending }));
      if (ending === 'Leave it') {
        await act(async () => late.resolve(created));
        expect(await reopened.findByText(saved)).toBeVisible();
      } else {
        await waitFor(() => expect(screen.queryByText(saved)).toBeNull());
      }
      expectBrief();
      if (ending === 'Dismiss') {
        await user.click(reopened.getByRole('button', { name: 'Close New Task' }));
        expect(screen.queryByText(saved)).toBeNull();
      }
      expect(createThread).toHaveBeenCalledOnce();
      expect(submitConversation).not.toHaveBeenCalled();
      expect(screen.getByLabelText('Location').textContent).toBe(from.path);
    }
  );

  it.each(
    startedWork.flatMap((work) => [
      { ...work, left: false, state: 'still unanswered' },
      { ...work, left: true, state: 'left' },
    ])
  )('explains $what that is $state, and its late save, where it was started', async (work) => {
    const user = userEvent.setup();
    setViewportWidth(from.width);
    const late = deferred<unknown>();
    const write = vi.fn().mockReturnValue(late.promise);
    const goal = goalView('Plan the launch');
    const thread = threadRecord(DRAFT_THREAD_ID, 'Plan the launch');
    const core = {
      'a Goal': { answer: goal, options: { goalCreate: write, goal } },
      'the brief of a Task': {
        answer: chatResponse(DRAFT_THREAD_ID, RECEIVING_THREAD_ID, NEW_TASK_TARGET.targetRef),
        options: {
          createThread: vi.fn().mockResolvedValue(thread),
          submitConversation: write,
        },
      },
    }[work.what]!;
    renderAt(from.path, makeClient(core.options));
    await from.open(user, work.title);
    const dialog = within(await screen.findByRole('dialog', { name: work.title }));
    await user.type(dialog.getByRole('textbox', { name: work.field }), 'Plan the launch');
    const press = dialog.getByRole('button', { name: work.press });
    await waitFor(() => expect(press).toBeEnabled());
    await pressPastDeadline(press);
    expect(await dialog.findByText(work.notice)).toBeVisible();
    await user.click(dialog.getByRole('button', { name: `Close ${work.title}` }));

    await expectOpenerExplains(user, {
      notice: work.notice,
      saved: work.saved,
      left: work.left,
      drawer: from.drawer,
      save: () => late.resolve(core.answer),
    });
    expect(write).toHaveBeenCalledOnce();
    expect(screen.getByLabelText('Location').textContent).toBe(from.path);
  });
});

checkForms(
  [
    {
      id: 'create',
      operation: 'goal.create',
      async open(user) {
        const goalCreate = vi.fn().mockResolvedValue(goalView('Launch'));
        const mounted = renderAt(
          '/needs-you',
          makeClient({ goalCreate, goal: goalView('Launch') })
        );
        await openDesktopNewGoal(user);
        const intent = textField(user, 'Goal intent');
        return {
          visit: {
            mounted,
            fields: () => [intent.field()],
            async reopen() {
              await openDesktopNewGoal(user);
            },
          },
          calls: goalCreate.mock.calls,
          write: goalCreate,
          fill: (pass) => intent.fill(pass === 1 ? 'Prepare guide' : 'Publish map'),
          read: () => ({ workspaceId: WORKSPACE_ID, intent: intent.read() }),
          press: () => user.click(screen.getByRole('button', { name: 'Create Goal' })),
        };
      },
    },
  ],
  { revisit: true }
);
