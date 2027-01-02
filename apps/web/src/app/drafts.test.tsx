import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { advanceAccountGeneration } from '../screens/account/generation';
import { timelineFixture } from '../screens/chat/timeline/tw4fix2-fixture';
import { useWorkspaceStore } from '../screens/workspace-store';
import { deferred } from '../test/deferred';
import { coreFailure } from '../test/operation-failure';
import {
  backToDraft,
  draftNotice,
  holdDeadline,
  leaveChange,
  lookLabel,
  repeatLabel,
  unknownOutcome,
} from '../test/sent-change';
import { CoreClientProvider } from './core-client';
import { AppRoutes } from './routes';

/*
 * A draft is one record for the visit, whichever page shows it. Every case goes through the pages
 * and the requests that they send. No case reads or sets a field of the owner.
 */

const WORKSPACE = 'ws_019a0000-0000-7000-8000-0000000000a1';
const USER = 'usr_019a0000-0000-7000-8000-0000000000a2';
/** The private conversation with the Assistant that the start page opens again. */
const ASSISTANT = 'th_019a0000-0000-7000-8000-0000000000b1';
const CREATED = 'th_019a0000-0000-7000-8000-0000000000b2';
const CREATED_LATER = 'th_019a0000-0000-7000-8000-0000000000b3';
const TASK = 'th_019a0000-0000-7000-8000-0000000000b4';
const RUN = 'tu_019a0000-0000-7000-8000-0000000000c1';
const LATER_RUN = 'tu_019a0000-0000-7000-8000-0000000000c2';
const SANDBOX = 'wst_019a0000-0000-7000-8000-0000000000d1';
const AT = '2026-11-05T00:00:00.000Z';

const START = '/new';
const conversation = (threadId: string) => `/w/${WORKSPACE}/t/${threadId}`;

const models = ['Default', 'Careful'].map((label) => ({
  id: label.toLowerCase(),
  label,
  capabilities: ['chat'],
}));
function target(kind: string, label: string, more: object = {}) {
  return {
    targetRef: kind === 'assistant' ? 'internal-role:assistant' : kind,
    kind,
    label,
    description: null,
    availability: 'available',
    unavailableReason: null,
    threadId: null,
    profileId: null,
    logicalModels: models,
    defaultLogicalModelId: 'default',
    ...more,
  };
}
function thread(id: string) {
  return {
    id,
    owner: { kind: 'workspace', workspaceId: WORKSPACE },
    name: id === ASSISTANT ? 'Assistant' : id === TASK ? 'Running task' : 'Created conversation',
    preview: '',
    status: 'active',
    visibility: id === ASSISTANT ? 'private' : 'workspace',
    entryPath: 'conversation',
    createdAt: AT,
    updatedAt: AT,
  };
}
function sandbox(revision: number) {
  return {
    attachmentGeneration: 0,
    contributors: [
      {
        attachmentGeneration: 1,
        createdAt: AT,
        goalId: null,
        purpose: 'work',
        responsibleUserId: USER,
        taskId: null,
        threadId: TASK,
      },
    ],
    createdAt: AT,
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
    revision,
    state: 'idle',
    storageRef: SANDBOX,
    updatedAt: AT,
    workspaceId: WORKSPACE,
  };
}
/** The Server's answer to a message that it accepted into one conversation. */
function accepted(threadId: string) {
  const turnId = 'tu_019a0000-0000-7000-8000-0000000000e1';
  const owner = { kind: 'workspace', workspaceId: WORKSPACE };
  const ended = { status: 'completed', completedAt: AT };
  return {
    outcome: 'accepted',
    explanation: 'Accepted.',
    turn: {
      id: turnId,
      owner,
      threadId,
      triggerActor: { kind: 'user', id: USER },
      items: [],
      error: null,
      configVersion: null,
      startedAt: AT,
      durationMs: 0,
      ...ended,
    },
    item: {
      id: 'it_019a0000-0000-7000-8000-0000000000e2',
      owner,
      threadId,
      turnId,
      type: 'assistant-message',
      text: 'Accepted.',
      createdAt: AT,
      ...ended,
    },
    handoff: null,
    originatingWorkspaceId: WORKSPACE,
    originatingThreadId: threadId,
    receivingWorkspaceId: WORKSPACE,
    receivingThreadId: threadId,
    targetRef: 'internal-role:assistant',
    logicalModelId: 'default',
  };
}
const refusal = () => coreFailure(409, 'agent_work_paused', 'Work is paused.');

/** An operation that waits for the answer that the case gives to each request. */
function held() {
  const answers: ReturnType<typeof deferred<unknown>>[] = [];
  const operation = vi.fn((_input: Record<string, unknown>, ..._rest: unknown[]) => {
    const answer = deferred<unknown>();
    answers.push(answer);
    return answer.promise;
  });
  return {
    operation,
    count: () => operation.mock.calls.length,
    sent: (index: number) => structuredClone(operation.mock.calls[index]![0]),
    saved: (index: number, value: unknown) =>
      settled(async () => answers[index]!.resolve(await value)),
    refused: (index: number) => settled(async () => answers[index]!.reject(await refusal())),
  };
}
/** Applies one change and lets everything that follows from it happen. */
function settled(change: () => unknown) {
  return act(async () => {
    await change();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

interface ServerOptions {
  /** Threads that the navigation lists. */
  listed?: string[];
  /** The answer to each creation: a Thread, or `wait` for an answer that the case gives. */
  creates?: string[] | 'wait';
  /** Work for a Worker needs the person's consent first. */
  consent?: boolean;
}

function server({ listed = [], creates = [CREATED], consent = false }: ServerOptions = {}) {
  const create = held();
  const submit = held();
  const steer = held();
  const timeline = timelineFixture(WORKSPACE, TASK);
  const state = {
    listed: [...listed],
    running: true as boolean | 'again',
    sandboxRevision: 4,
    sandboxList: 'read' as 'read' | 'unreadable' | 'empty',
    /** Labels of Workers and models that the Server no longer offers. */
    gone: [] as string[],
    defaultModel: 'default',
    /** The thinking levels that each model offers. */
    levels: [] as string[],
    note: undefined as undefined | { state: string; requestId: unknown },
  };
  const runs = () => {
    const item = timeline.detail(timeline.message(RUN, 'Use the new logo'));
    if (state.note) item.steer = { reason: null, ...state.note } as typeof item.steer;
    const now = { status: 'running', completedAt: null, durationMs: null } as const;
    return [
      timeline.run(1, RUN, state.note ? [item] : [], 0, state.running === true ? now : {}),
      ...(state.running === 'again' ? [timeline.run(2, LATER_RUN, [], 0, now)] : []),
    ];
  };
  const worker = { requiresFileHandoffConfirmation: consent };
  const operations: Record<string, unknown> = {
    'workspace.list': async () => ({
      items: [
        {
          workspace: { id: WORKSPACE, name: 'Alpha', kind: 'general' },
          membershipStatus: 'active',
          accessCause: 'membership',
          effectiveRole: 'owner',
          isOwner: true,
          ownerUserId: USER,
          membershipRevision: 1,
          registryRevision: 1,
        },
      ],
    }),
    'workspace.resources': async () => ({ knowledge: [], skills: [], agents: [], models: [] }),
    'workspace.dashboard': async () => ({ recentCompletions: [] }),
    'attention.list': async () => ({ items: [] }),
    'artifact.list': async () => ({ items: [] }),
    'conversation.navigation': async () => ({
      items: state.listed.map((id) => ({
        thread: thread(id),
        activity: id === TASK ? 'task' : 'chat',
        state: 'idle',
        lastActivityAt: AT,
        unreadCount: 0,
      })),
    }),
    'conversation.targets': async ({ threadId }: { threadId?: string }) => ({
      workspaceId: WORKSPACE,
      threadId: threadId ?? null,
      defaultTargetRef: 'internal-role:assistant',
      targets: [
        target('assistant', 'Assistant'),
        target('new-task-worker', 'New Task', worker),
        target('warm-worker', 'Warm worker', worker),
        ...(threadId === TASK && state.running
          ? [
              target('running-worker', 'Running worker', {
                threadId: TASK,
                activeTurnId: state.running === 'again' ? LATER_RUN : RUN,
                steerAvailability: 'available',
                steerUnavailableReason: null,
              }),
            ]
          : []),
      ]
        .filter(({ label }) => !state.gone.includes(label))
        .map((offered) => ({
          ...offered,
          defaultLogicalModelId: state.defaultModel,
          logicalModels: models
            .filter(({ label }) => !state.gone.includes(label))
            .map((model) =>
              state.levels.length
                ? {
                    ...model,
                    capabilities: [...model.capabilities, 'reasoning'],
                    reasoningEffortLevels: state.levels,
                  }
                : model
            ),
        })),
    }),
    'thread.list': async () => ({ items: state.listed.map(thread) }),
    'thread.read': async ({ threadId }: { threadId: string }) => thread(threadId),
    'thread.items': async () => ({ items: [], nextCursor: null }),
    'thread.dashboard': async ({ threadId }: { threadId: string }) =>
      threadId === TASK
        ? timeline.dashboard(runs())
        : { ...timeline.dashboard([]), thread: thread(threadId) },
    'thread.timeline': async ({ threadId }: { threadId: string }) => ({
      ...timeline.page(threadId === TASK ? runs() : []),
      threadId,
    }),
    'worker-environment.list': async () => {
      if (state.sandboxList === 'unreadable') throw await refusal();
      return {
        items: state.sandboxList === 'empty' ? [] : [sandbox(state.sandboxRevision)],
        nextCursor: null,
      };
    },
    'worker-environment.select': async () => ({ selected: sandbox(state.sandboxRevision) }),
    'thread.create':
      creates === 'wait'
        ? create.operation
        : vi.fn(async (input: Record<string, unknown>) => {
            void create.operation(input);
            return thread(creates[create.count() - 1] ?? creates.at(-1)!);
          }),
    'conversation.submit': submit.operation,
    'task.steer': steer.operation,
  };
  const client = {
    core: { meta: async () => ({}), subscribeTurnEvents: () => (async function* () {})() },
    operations,
  } as unknown as CoreClient;
  return { client, create, submit, steer, state };
}

let width = 1024;
const originalMatchMedia = window.matchMedia;
beforeEach(() => {
  width = 1024;
  window.matchMedia = (query: string) =>
    ({
      matches: query === '(min-width: 800px)' ? width >= 800 : true,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }) as unknown as MediaQueryList;
  useWorkspaceStore.setState({ currentWorkspaceId: null });
});
afterEach(() => {
  window.matchMedia = originalMatchMedia;
});

type User = ReturnType<typeof userEvent.setup>;

let navigate: ReturnType<typeof useNavigate>;
function Address() {
  navigate = useNavigate();
  return <output aria-label="Location">{useLocation().pathname}</output>;
}

/** Opens the app at one page. Other pages open in the same visit. */
function visit(client: CoreClient, path: string) {
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queries}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <AppRoutes />
          <Address />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return {
    ...view,
    go: (next: string) => settled(() => navigate(next)),
    /** Reads the state of the Server again, as the page does by itself from time to time. */
    refresh: () => settled(() => queries.invalidateQueries()),
  };
}
const location = () => screen.getByLabelText('Location').textContent;

const message = () => screen.getByRole('textbox', { name: 'Message' });
const send = () => screen.getByRole('button', { name: 'Send message' });
/** The only way to send a draft again while its request has no answer. */
const again = () => screen.getByRole('button', { name: repeatLabel });
/** The buttons that would send the draft now. */
const ways = () =>
  screen
    .queryAllByRole('button', { name: /^(Send message|Steer|Start Task|Send the same again)$/ })
    .filter((button) => !(button as HTMLButtonElement).disabled)
    .map((button) => button.textContent || button.getAttribute('aria-label'));
const messageField = () => screen.findByRole('textbox', { name: 'Message' });
const unknown = () => screen.queryByText(unknownOutcome.message);

/** A file whose bytes the page can read. jsdom has no such read of its own. */
function file(name: string) {
  const bytes = new TextEncoder().encode(name);
  const made = new File([bytes], name, { type: 'text/plain' });
  Object.defineProperty(made, 'slice', {
    value: () => ({ arrayBuffer: async () => bytes.buffer.slice(0) }),
  });
  return made;
}
async function attach(user: User, added: File) {
  await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
  await user.upload(screen.getByLabelText('Attach files'), added);
}
const shown = (name: string) => screen.queryAllByText(name).length > 0;

/** Whether the person can change the text. A locked brief is read-only, so that it stays easy to read. */
const editable = (field: HTMLElement) => {
  const { disabled, readOnly } = field as HTMLTextAreaElement;
  return !disabled && !readOnly;
};

async function write(user: User, text: string) {
  await user.click(message());
  await user.paste(text);
}
async function replace(user: User, field: HTMLElement, text: string) {
  await user.clear(field);
  await user.click(field);
  await user.paste(text);
}
async function press(user: User, button: () => HTMLElement, sent?: () => number) {
  const before = sent?.() ?? 0;
  await waitFor(() => expect(button()).toBeEnabled());
  await user.click(button());
  if (sent) await waitFor(() => expect(sent()).toBe(before + 1));
}
/** Presses, and lets the time for an answer pass. The answer can still come. */
async function pressUnanswered(user: User, button: () => HTMLElement, sent: () => number) {
  const expire = holdDeadline();
  await press(user, button, sent);
  await expire();
}

/** The conversations of the Workspace, beside the page. */
async function conversationList(user: User) {
  const navigation = within(
    await screen.findByRole('navigation', { name: 'Primary workspace navigation' })
  );
  const workspace = await navigation.findByRole('button', { name: 'Alpha' });
  if (workspace.getAttribute('aria-expanded') !== 'true') await user.click(workspace);
  return navigation;
}

/** The form for a new Task, from the menu of the Workspace. */
async function openNewTask(user: User) {
  const navigation = await screen.findByRole('navigation', {
    name: 'Primary workspace navigation',
  });
  await user.click(await within(navigation).findByRole('button', { name: 'Alpha options' }));
  await user.click(await screen.findByRole('menuitem', { name: 'New Task' }));
  return newTask();
}
async function newTask() {
  const dialog = within(await screen.findByRole('dialog', { name: 'New Task' }));
  return {
    ...dialog,
    brief: () => dialog.getByRole('textbox', { name: 'Brief' }),
    files: () => dialog.getByLabelText('Task files'),
    start: () => dialog.getByRole('button', { name: 'Start Task' }),
    shows: (name: string) => dialog.queryByText(name) !== null,
    close: (user: User) => user.click(dialog.getByRole('button', { name: 'Close New Task' })),
  };
}

// A-web-draft-one-owner-01, -02, -03, -04, -15
describe('a message after Back to draft', () => {
  const page = conversation(CREATED);

  async function takenBack(user: User, text = 'First message', ...files: File[]) {
    const core = server({ listed: [CREATED] });
    const app = visit(core.client, page);
    await messageField();
    await write(user, text);
    for (const added of files) await attach(user, added);
    await pressUnanswered(user, send, core.submit.count);
    await screen.findByText(unknownOutcome.message);
    return { ...core, ...app };
  }

  it.each([0, 1])(
    'repeats the same request when it is sent unchanged, and is used up once (answer %i first)',
    async (first) => {
      const user = userEvent.setup();
      const { submit } = await takenBack(user, 'First message', file('plan.txt'));
      const list = await conversationList(user);
      expect(screen.getByText(draftNotice.changedCanDouble)).toBeVisible();
      await backToDraft(user);
      expect(screen.getByText(draftNotice.sameAgain)).toBeVisible();
      expect(ways()).toEqual([repeatLabel]);
      await press(user, again, submit.count);
      expect(submit.sent(1)).toEqual(submit.sent(0));
      expect(list.getByText('Created conversation')).toBeVisible();

      await submit.saved(first, accepted(CREATED));
      await waitFor(() => expect(message()).toHaveValue(''));
      expect(shown('plan.txt')).toBe(false);
      expect(unknown()).toBeNull();
      await write(user, 'Next message');
      await submit.saved(1 - first, accepted(CREATED));
      expect(message()).toHaveValue('Next message');
      expect(message()).toBeEnabled();
      expect(unknown()).toBeNull();
      expect(submit.count()).toBe(2);
    }
  );

  it('stays without an answer when only its repeat is refused', async () => {
    const user = userEvent.setup();
    const { submit } = await takenBack(user);
    await backToDraft(user);
    await press(user, again, submit.count);
    await submit.refused(1);
    expect(unknown()).toBeVisible();
    expect(message()).toHaveValue('First message');
    expect(message()).toBeDisabled();
    await submit.saved(0, accepted(CREATED));
    await waitFor(() => expect(message()).toHaveValue(''));
    expect(unknown()).toBeNull();
    expect(submit.count()).toBe(2);
  });

  const edits = [
    {
      edit: 'another text',
      text: 'First message again',
      files: ['plan.txt'],
      change: async (user: User) => {
        await user.click(message());
        await user.paste(' again');
      },
    },
    {
      edit: 'a file added',
      text: 'First message',
      files: ['plan.txt', 'notes.txt'],
      change: (user: User) => attach(user, file('notes.txt')),
    },
    {
      edit: 'a file removed',
      text: 'First message',
      files: [],
      change: (user: User) =>
        user.click(screen.getByRole('button', { name: 'Remove file plan.txt' })),
    },
    {
      edit: 'another model',
      text: 'First message',
      files: ['plan.txt'],
      model: 'careful',
      change: async (user: User) => {
        await user.click(screen.getByRole('button', { name: /Model$/ }));
        await user.click(await screen.findByRole('option', { name: 'Careful' }));
      },
    },
    {
      edit: 'the same text typed again',
      text: 'First message',
      files: ['plan.txt'],
      change: (user: User) => replace(user, message(), 'First message'),
    },
  ];
  it.each(edits)('is a new message after an edit: $edit', async (made) => {
    const user = userEvent.setup();
    const { submit } = await takenBack(user, 'First message', file('plan.txt'));
    await backToDraft(user);
    await made.change(user);
    await press(user, send, submit.count);
    const [first, second] = [submit.sent(0), submit.sent(1)];
    expect(second.requestId).not.toBe(first.requestId);
    expect(second).toMatchObject({
      input: made.text,
      logicalModelId: made.model ?? 'default',
      threadId: CREATED,
    });
    const names = ((second.fileInputs ?? []) as { name: string }[]).map((input) => input.name);
    expect(names).toEqual(made.files);

    function expectDraft() {
      expect(message()).toHaveValue(made.text);
      for (const name of ['plan.txt', 'notes.txt'])
        expect(shown(name)).toBe(made.files.includes(name));
    }
    await submit.saved(0, accepted(CREATED));
    expectDraft();
    await submit.refused(1);
    await waitFor(() => expect(message()).toBeEnabled());
    expectDraft();
    expect(submit.count()).toBe(2);
  });

  it.each([
    { left: 'nothing', after: '', notice: draftNotice.cleared },
    { left: 'another text', after: 'Second message', notice: draftNotice.kept },
    { left: 'the same text typed again', after: 'First message', notice: draftNotice.kept },
    { left: 'a discarded draft that Undo could bring back', after: '', notice: undefined },
  ])('whose first sending arrives late leaves $left', async ({ after, notice }) => {
    const user = userEvent.setup();
    const { submit } = await takenBack(user, 'First message', file('plan.txt'));
    await backToDraft(user);
    if (notice === draftNotice.kept) await replace(user, message(), after);
    if (!notice) {
      await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
      await user.click(await screen.findByRole('button', { name: 'Discard draft' }));
      expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();
    }
    await submit.saved(0, accepted(CREATED));
    expect(message()).toHaveValue(after);
    expect(shown('plan.txt')).toBe(after !== '');
    if (notice) expect(screen.getByText(notice)).toBeVisible();
    else expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(unknown()).toBeNull();
    expect(location()).toBe(page);
    expect(submit.count()).toBe(1);
  });

  it('is sent once by a press and Enter in one moment', async () => {
    const user = userEvent.setup();
    const core = server({ listed: [CREATED] });
    visit(core.client, page);
    await messageField();
    await write(user, 'First message');
    await waitFor(() => expect(send()).toBeEnabled());
    const [button, field] = [send(), message()];
    await settled(() => {
      fireEvent.click(button);
      fireEvent.keyDown(field, { key: 'Enter' });
      fireEvent.click(button);
    });
    expect(core.submit.count()).toBe(1);
  });
});

// A-web-draft-one-owner-05, -16
// DR12
it('takes no other Sandbox for a message without an answer, also when the page no longer lists its Worker', async () => {
  const user = userEvent.setup();
  const core = server({ listed: [TASK] });
  core.state.running = false;
  const { refresh } = visit(core.client, conversation(TASK));
  await messageField();
  await user.click(await screen.findByRole('button', { name: /Conversation agent/ }));
  await user.click(await screen.findByRole('option', { name: 'New Task' }));
  await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
  await user.click(screen.getByText('Advanced settings'));
  await user.click(screen.getByRole('button', { name: /Sandbox/ }));
  const options = await screen.findAllByRole('option');
  await user.click(options.find((option) => !/^Fresh/.test(option.textContent ?? ''))!);
  await user.keyboard('{Escape}');
  await write(user, 'Plan the launch');
  await pressUnanswered(user, send, core.submit.count);
  expect(core.submit.sent(0)).toMatchObject({
    targetRef: 'new-task-worker',
    workerStorageChoice: { storageRef: SANDBOX },
  });
  core.state.gone = ['New Task'];
  await refresh();
  for (const button of screen.queryAllByRole('button', { name: 'Use a fresh Sandbox' })) {
    await user.click(button);
    expect(button).toBeDisabled();
  }
  await backToDraft(user);
  await press(user, again, core.submit.count);
  expect(core.submit.sent(1)).toEqual(core.submit.sent(0));
});

// DR13
it.each([
  { chosen: 'by default', name: 'Warm worker', targetRef: 'warm-worker' },
  { chosen: 'by hand', name: 'New Task', targetRef: 'new-task-worker' },
])(
  'shows and repeats the recipient of a message without an answer when it left the list: chosen $chosen',
  async ({ chosen, name, targetRef }) => {
    const user = userEvent.setup();
    const core = server({ listed: [TASK] });
    core.state.running = false;
    const { refresh } = visit(core.client, conversation(TASK));
    const recipient = () => screen.getByRole('button', { name: /Conversation agent/ });
    await waitFor(() => expect(recipient()).toHaveTextContent('Warm worker'));
    if (chosen === 'by hand') {
      await user.click(recipient());
      await user.click(await screen.findByRole('option', { name }));
    }
    await write(user, 'Plan the launch');
    await pressUnanswered(user, send, core.submit.count);
    expect(core.submit.sent(0)).toMatchObject({ targetRef });
    core.state.gone = [name];
    await refresh();
    // Its name, or its reference when the page does not know the name any more.
    const shownAs = new RegExp(`${name}|${targetRef}`);
    expect(recipient()).toHaveTextContent(shownAs);
    await backToDraft(user);
    expect(recipient()).toHaveTextContent(shownAs);
    await press(user, again, core.submit.count);
    expect(core.submit.sent(1)).toEqual(core.submit.sent(0));

    await core.submit.refused(1);
    await core.submit.refused(0);
    expect(message()).toHaveValue('Plan the launch');
    if (chosen === 'by hand') {
      expect(screen.getByText(/Your chosen recipient could not be checked/)).toBeVisible();
      expect(ways()).toEqual([]);
      return;
    }
    expect(recipient()).toHaveTextContent('New Task');
    await press(user, send, core.submit.count);
    expect(core.submit.sent(2)).toMatchObject({ targetRef: 'new-task-worker' });
    expect(core.submit.sent(2).requestId).not.toBe(core.submit.sent(0).requestId);
  }
);

describe('a draft of a place', () => {
  const places = [
    {
      place: 'a conversation',
      path: conversation(ASSISTANT),
      open: messageField,
      write: async (user: User, added: File) => {
        await write(user, 'My draft');
        await attach(user, added);
      },
      press: send,
      field: message,
    },
    {
      place: 'the start page',
      path: START,
      open: messageField,
      write: async (user: User, added: File) => {
        await write(user, 'My draft');
        await attach(user, added);
      },
      press: send,
      field: message,
    },
    {
      place: 'New Task',
      path: '/needs-you',
      open: openNewTask,
      write: async (user: User, added: File) => {
        const dialog = await newTask();
        await replace(user, dialog.brief(), 'My draft');
        await user.upload(dialog.files(), added);
      },
      press: () => screen.getByRole('button', { name: 'Start Task' }),
      field: () => screen.getByRole('textbox', { name: 'Brief' }),
      close: async (user: User) => (await newTask()).close(user),
    },
  ];
  const started = (place: (typeof places)[number]) =>
    server({ listed: [ASSISTANT], creates: [place.place === 'New Task' ? CREATED : ASSISTANT] });

  it.each(
    places.flatMap((place) => ['not sent', 'taken back'].map((state) => ({ ...place, state })))
  )('is still there with its file after another page: $place, $state', async (place) => {
    const user = userEvent.setup();
    const core = started(place);
    const { go } = visit(core.client, place.path);
    await place.open(user);
    await place.write(user, file('plan.txt'));
    if (place.state === 'taken back') {
      await pressUnanswered(user, place.press, core.submit.count);
      await backToDraft(user);
    }
    await place.close?.(user);
    await go('/settings');
    expect(screen.queryByDisplayValue('My draft')).toBeNull();
    await go(place.path);
    await place.open(user);
    expect(place.field()).toHaveValue('My draft');
    expect(editable(place.field())).toBe(true);
    expect(shown('plan.txt')).toBe(true);
    if (place.state === 'taken back') expect(screen.getByText(draftNotice.sameAgain)).toBeVisible();
    expect(core.submit.count()).toBe(place.state === 'taken back' ? 1 : 0);
  });

  it.each(places.slice(1))('is gone for the next person: $place', async (place) => {
    const user = userEvent.setup();
    const core = started(place);
    const first = visit(core.client, place.path);
    await place.open(user);
    await place.write(user, file('plan.txt'));
    await pressUnanswered(user, place.press, core.submit.count);
    expect(unknown()).toBeVisible();
    first.unmount();
    // Signing out ends everything that belongs to the visit of that person.
    advanceAccountGeneration();

    visit(core.client, place.path);
    await place.open(user);
    expect(place.field()).toHaveValue('');
    expect(editable(place.field())).toBe(true);
    expect(shown('plan.txt')).toBe(false);
    expect(unknown()).toBeNull();
    await core.submit.saved(0, accepted(place.place === 'New Task' ? CREATED : ASSISTANT));
    expect(screen.queryByText(draftNotice.cleared)).toBeNull();
  });
});

// A-web-draft-one-owner-06, -07, -08
describe('a first message from the start page', () => {
  it.each(['arrives', 'is refused', 'is refused and sent again'])(
    'goes with its file and notice into its conversation, and %s there',
    async (outcome) => {
      const user = userEvent.setup();
      const core = server();
      const { go } = visit(core.client, START);
      await messageField();
      await write(user, 'Plan the launch');
      await attach(user, file('plan.txt'));
      await pressUnanswered(user, send, core.submit.count);
      await screen.findByRole('heading', { level: 1, name: 'Created conversation' });
      core.state.listed.push(CREATED);
      const inConversation = () => {
        expect(message()).toHaveValue('Plan the launch');
        expect(message()).toBeDisabled();
        expect(shown('plan.txt')).toBe(true);
        expect(unknown()).toBeVisible();
      };
      inConversation();

      await go(START);
      expect(message()).toHaveValue('');
      expect(message()).toBeEnabled();
      expect(shown('plan.txt')).toBe(false);
      expect(unknown()).toBeNull();
      await write(user, 'Another thought');
      await go(conversation(CREATED));
      inConversation();

      if (outcome === 'arrives') {
        await core.submit.saved(0, accepted(CREATED));
      } else {
        await core.submit.refused(0);
        await waitFor(() => expect(message()).toBeEnabled());
        expect(message()).toHaveValue('Plan the launch');
        expect(shown('plan.txt')).toBe(true);
      }
      if (outcome === 'is refused and sent again') {
        await press(user, send, core.submit.count);
        expect(core.submit.sent(1)).toMatchObject({ threadId: CREATED, input: 'Plan the launch' });
        await core.submit.saved(1, accepted(CREATED));
      }
      if (outcome !== 'is refused') {
        expect(message()).toHaveValue('');
        expect(shown('plan.txt')).toBe(false);
      }
      await go(START);
      expect(message()).toHaveValue('Another thought');
      expect(shown('plan.txt')).toBe(false);
      expect(unknown()).toBeNull();
      expect(core.create.count()).toBe(1);
      expect(core.submit.count()).toBe(outcome === 'is refused and sent again' ? 2 : 1);
    }
  );

  it.each([
    { own: 'nothing', moves: true },
    { own: 'only the model of an earlier message', moves: true },
    { own: 'a text', moves: false },
    { own: 'only a model that the person chose', moves: false },
  ])(
    'and a conversation that already has $own: it moves there = $moves',
    async ({ own, moves }) => {
      const user = userEvent.setup();
      const core = server({ listed: [ASSISTANT], creates: [ASSISTANT] });
      const { go } = visit(core.client, conversation(ASSISTANT));
      await messageField();
      const model = () => screen.getByRole('button', { name: /Model$/ });
      if (own.includes('model')) {
        await user.click(model());
        await user.click(await screen.findByRole('option', { name: 'Careful' }));
      }
      if (own === 'only the model of an earlier message') {
        await write(user, 'Earlier message');
        await press(user, send, core.submit.count);
        await core.submit.saved(0, accepted(ASSISTANT));
        expect(message()).toHaveValue('');
      }
      if (own === 'a text') await write(user, 'My own draft');

      await go(START);
      await write(user, 'Plan the launch');
      await pressUnanswered(user, send, core.submit.count);
      expect(unknown()).toBeVisible();
      await go(conversation(ASSISTANT));
      expect(message()).toHaveValue(
        moves ? 'Plan the launch' : own === 'a text' ? 'My own draft' : ''
      );
      if (own === 'only a model that the person chose')
        expect(model()).toHaveTextContent('Careful');
      // A draft of its own can be sent, whatever becomes of the first message.
      if (moves) expect(unknown()).toBeVisible();
      else expect(message()).toBeEnabled();

      await go(START);
      expect(message()).toHaveValue(moves ? '' : 'Plan the launch');
      expect(unknown() !== null).toBe(!moves);
    }
  );

  it.each(['unchanged', 'changed'])(
    'whose conversation was created after the wait: the next press of an %s draft',
    async (draft) => {
      const user = userEvent.setup();
      const core = server({ creates: 'wait' });
      visit(core.client, START);
      await messageField();
      await write(user, 'Plan the launch');
      await pressUnanswered(user, send, core.create.count);
      await leaveChange(user);
      if (draft === 'changed') await replace(user, message(), 'Plan the party');
      await core.create.saved(0, thread(CREATED));
      expect(core.submit.count()).toBe(0);
      expect(screen.getByText(/conversation was created/i)).toBeVisible();
      if (draft === 'unchanged') {
        await press(user, send, core.submit.count);
        expect(core.create.count()).toBe(1);
        expect(core.submit.sent(0)).toMatchObject({ threadId: CREATED, input: 'Plan the launch' });
        return;
      }
      expect(screen.getByRole('link', { name: 'Open conversation' })).toHaveAttribute(
        'href',
        conversation(CREATED)
      );
      await press(user, send, core.create.count);
      await core.create.saved(1, thread(CREATED_LATER));
      await waitFor(() => expect(core.submit.count()).toBe(1));
      expect(core.submit.sent(0)).toMatchObject({
        threadId: CREATED_LATER,
        input: 'Plan the party',
      });
    }
  );
});

// A-web-draft-one-owner-09, -10, -11, -12, -17, -18
describe('the brief of a new Task', () => {
  const confirmation = () => screen.queryByRole('dialog', { name: /Worker$/ });
  const confirm = () =>
    within(confirmation()!).getByRole('button', { name: /(Confirm|Share files) and send/ });

  it('is the same locked brief with its file and notice when the form is opened again', async () => {
    const user = userEvent.setup();
    const core = server();
    visit(core.client, '/needs-you');
    const dialog = await openNewTask(user);
    await replace(user, dialog.brief(), 'Plan the launch');
    await user.upload(dialog.files(), file('plan.txt'));
    await pressUnanswered(user, dialog.start, core.submit.count);
    await dialog.close(user);
    const again = await openNewTask(user);
    await user.click(again.brief());
    await user.paste(' today');
    expect(again.brief()).toHaveValue('Plan the launch');
    expect(again.brief()).toBeEnabled();
    expect(again.brief()).toHaveAttribute('readonly');
    expect(again.shows('plan.txt')).toBe(true);
    expect(again.getByText(unknownOutcome.message)).toBeVisible();
    expect(again.start()).toBeDisabled();
  });

  /** A Task in the shared Sandbox whose start has no answer, taken back. */
  async function startedWithConsent(user: User, answer: 'none' | 'refused' = 'none') {
    const core = server({ consent: true });
    visit(core.client, '/needs-you');
    const dialog = await openNewTask(user);
    await user.click(dialog.getByRole('button', { name: /Sandbox/ }));
    const options = await screen.findAllByRole('option');
    await user.click(options.find((option) => !/^Fresh/.test(option.textContent ?? ''))!);
    await replace(user, dialog.brief(), 'Plan the launch');
    await press(user, dialog.start);
    if (answer === 'refused') {
      await press(user, confirm, core.submit.count);
      await core.submit.refused(0);
      await waitFor(() => expect(editable(dialog.brief())).toBe(true));
    } else {
      await pressUnanswered(user, confirm, core.submit.count);
      await backToDraft(user, dialog);
    }
    return { ...core, dialog };
  }
  async function anotherSandboxRevision(
    user: User,
    { state, dialog }: Pick<Awaited<ReturnType<typeof startedWithConsent>>, 'state' | 'dialog'>
  ) {
    state.sandboxRevision += 1;
    await dialog.close(user);
    const again = await openNewTask(user);
    await settled(() => {});
    return again;
  }

  it('is started again with the consent that it has, also when the Sandbox has another state now', async () => {
    const user = userEvent.setup();
    const started = await startedWithConsent(user);
    const dialog = await anotherSandboxRevision(user, started);
    await press(
      user,
      () => dialog.getByRole('button', { name: repeatLabel }),
      started.submit.count
    );
    expect(confirmation()).toBeNull();
    expect(started.submit.sent(1)).toEqual(started.submit.sent(0));
    started.state.listed.push(CREATED);
    await started.submit.saved(0, accepted(CREATED));
    await waitFor(() => expect(location()).toBe(conversation(CREATED)));
    expect(started.submit.count()).toBe(2);
  });

  it('sends what an open confirmation shows when an older version arrives', async () => {
    const user = userEvent.setup();
    const { submit, dialog } = await startedWithConsent(user);
    await replace(user, dialog.brief(), 'Plan the party');
    await press(user, dialog.start);
    await waitFor(() => expect(confirmation()).toBeVisible());
    await submit.saved(0, accepted(CREATED));
    expect(within(confirmation()!).getByLabelText('Work brief')).toHaveTextContent(
      'Plan the party'
    );
    await press(user, confirm, submit.count);
    expect(submit.sent(1)).toMatchObject({ input: 'Plan the party', fileHandoffConfirmed: true });
    expect(submit.sent(1).requestId).not.toBe(submit.sent(0).requestId);
  });

  it.each([
    { change: 'nothing', asked: false },
    { change: 'another text', asked: true },
    { change: 'a text changed and changed back', asked: true },
    { change: 'another Worker', asked: true },
    { change: 'another state of the Sandbox', asked: true },
  ])('asks for consent again after a refusal and $change: $asked', async ({ change, asked }) => {
    const user = userEvent.setup();
    const started = await startedWithConsent(user, 'refused');
    let { dialog } = started;
    if (change.includes('text')) await replace(user, dialog.brief(), 'Plan the party');
    if (change.includes('back')) await replace(user, dialog.brief(), 'Plan the launch');
    if (change === 'another Worker') {
      await user.click(dialog.getByText('Someone already available'));
      await user.click(dialog.getByRole('button', { name: 'Warm worker' }));
    }
    if (change === 'another state of the Sandbox')
      dialog = await anotherSandboxRevision(user, started);
    await press(user, dialog.start);
    await settled(() => {});
    expect(confirmation() !== null).toBe(asked);
    expect(started.submit.count()).toBe(asked ? 1 : 2);
  });

  // DR11
  const byHand = {
    Sandbox: async (user: User, { getByRole }: Awaited<ReturnType<typeof newTask>>) => {
      await user.click(getByRole('button', { name: /Sandbox/ }));
      const options = await screen.findAllByRole('option');
      await user.click(options.find((option) => !/^Fresh/.test(option.textContent ?? ''))!);
    },
    Worker: async (user: User, dialog: Awaited<ReturnType<typeof newTask>>) => {
      await user.click(dialog.getByText('Someone already available'));
      await user.click(dialog.getByRole('button', { name: 'Warm worker' }));
    },
    model: async (user: User, dialog: Awaited<ReturnType<typeof newTask>>) => {
      await user.click(dialog.getByRole('button', { name: /Model$/ }));
      await user.click(await screen.findByRole('option', { name: 'Careful' }));
    },
  };
  const inSandbox = { workerStorageChoice: expect.objectContaining({ storageRef: SANDBOX }) };
  it.each([
    { choice: 'Sandbox', lost: { sandboxList: 'unreadable' }, chosen: inSandbox },
    { choice: 'Sandbox', lost: { sandboxList: 'empty' }, chosen: inSandbox },
    { choice: 'Worker', lost: { gone: ['Warm worker'] }, chosen: { targetRef: 'warm-worker' } },
    { choice: 'model', lost: { gone: ['Careful'] }, chosen: { logicalModelId: 'careful' } },
  ] as const)(
    'keeps a $choice chosen by hand, and waits with the start, while the page reads $lost',
    async ({ choice, lost, chosen }) => {
      const user = userEvent.setup();
      const core = server();
      const { refresh } = visit(core.client, '/needs-you');
      const dialog = await openNewTask(user);
      await byHand[choice](user, dialog);
      await replace(user, dialog.brief(), 'Plan the launch');
      await waitFor(() => expect(dialog.start()).toBeEnabled());
      await dialog.close(user);

      const before = { sandboxList: core.state.sandboxList, gone: core.state.gone };
      Object.assign(core.state, lost);
      await refresh();
      const later = await openNewTask(user);
      await settled(() => {});
      expect(later.brief()).toHaveValue('Plan the launch');
      expect(later.getByText(/could not be checked|is no longer available/)).toBeVisible();
      expect(later.start()).toBeDisabled();
      await later.close(user);

      Object.assign(core.state, before);
      await refresh();
      const back = await openNewTask(user);
      await press(user, back.start, core.submit.count);
      expect(core.submit.sent(0)).toMatchObject({ input: 'Plan the launch', ...chosen });
    }
  );

  it.each(['unreadable', 'empty'] as const)(
    'names the chosen Sandbox when its list is %s, and reads the list again on request',
    async (sandboxList) => {
      const user = userEvent.setup();
      const core = server();
      const { refresh } = visit(core.client, '/needs-you');
      const dialog = await openNewTask(user);
      await byHand.Sandbox(user, dialog);
      await replace(user, dialog.brief(), 'Plan the launch');
      const chosen = dialog.getByRole('button', { name: /Sandbox/ }).textContent!;
      expect(chosen).not.toMatch(/Fresh|Select/);
      await dialog.close(user);
      core.state.sandboxList = sandboxList;
      await refresh();
      const later = await openNewTask(user);
      const problem = /Your chosen Sandbox could not be checked/;
      expect(await later.findByText(problem)).toBeVisible();
      expect(later.getByRole('button', { name: /Sandbox/ })).toHaveTextContent(chosen);
      core.state.sandboxList = 'read';
      await user.click(later.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(later.queryByText(problem)).toBeNull());
      await press(user, later.start, core.submit.count);
      expect(core.submit.sent(0)).toMatchObject({ input: 'Plan the launch', ...inSandbox });
    }
  );

  it('starts in a fresh Sandbox only when the person chooses that in place of the lost one', async () => {
    const user = userEvent.setup();
    const core = server();
    visit(core.client, '/needs-you');
    const dialog = await openNewTask(user);
    await byHand.Sandbox(user, dialog);
    await replace(user, dialog.brief(), 'Plan the launch');
    await dialog.close(user);
    core.state.sandboxList = 'unreadable';
    const later = await openNewTask(user);
    await waitFor(() => expect(later.start()).toBeDisabled());
    await user.click(later.getByRole('button', { name: /Sandbox/ }));
    await user.click(await screen.findByRole('option', { name: 'Fresh' }));
    await press(user, later.start, core.submit.count);
    expect(core.submit.sent(0)).toMatchObject({ input: 'Plan the launch' });
    expect(core.submit.sent(0)).not.toHaveProperty('workerStorageChoice');
  });

  // DR13
  it.each([
    { now: 'another one is the default', gone: [] },
    { now: 'it is no longer offered', gone: ['Default'] },
  ])(
    'shows and repeats the default model that it was sent with until its answer, also when $now',
    async ({ gone }) => {
      const user = userEvent.setup();
      const core = server();
      const { refresh } = visit(core.client, '/needs-you');
      const dialog = await openNewTask(user);
      await replace(user, dialog.brief(), 'Plan the launch');
      await pressUnanswered(user, dialog.start, core.submit.count);
      expect(core.submit.sent(0)).toMatchObject({ logicalModelId: 'default' });
      await dialog.close(user);
      core.state.defaultModel = 'careful';
      core.state.gone = gone;
      await refresh();

      const later = await openNewTask(user);
      const model = () => later.getByRole('button', { name: /Model$/ });
      expect(model()).toHaveTextContent(/default/i);
      await backToDraft(user, later);
      expect(model()).toHaveTextContent(/default/i);
      await press(user, () => later.getByRole('button', { name: repeatLabel }), core.submit.count);
      expect(core.submit.sent(1)).toEqual(core.submit.sent(0));

      await core.submit.refused(1);
      await core.submit.refused(0);
      expect(later.brief()).toHaveValue('Plan the launch');
      expect(model()).toHaveTextContent('Careful');
      await press(user, later.start, core.submit.count);
      expect(core.submit.sent(2)).toMatchObject({ logicalModelId: 'careful' });
      expect(core.submit.sent(2).requestId).not.toBe(core.submit.sent(0).requestId);
    }
  );

  it('shows a thinking level that the model no longer offers, and starts without it once it is removed', async () => {
    const user = userEvent.setup();
    const core = server();
    core.state.levels = ['low', 'high'];
    const { refresh } = visit(core.client, '/needs-you');
    const dialog = await openNewTask(user);
    await user.click(await dialog.findByRole('button', { name: /Thinking$/ }));
    await user.click(await screen.findByRole('option', { name: 'High' }));
    await replace(user, dialog.brief(), 'Plan the launch');
    await dialog.close(user);
    core.state.levels = [];
    await refresh();
    const later = await openNewTask(user);
    const retained = /Retained thinking level: High/;
    expect(await later.findByText(retained)).toBeVisible();
    await user.click(later.getByRole('button', { name: 'Remove thinking level' }));
    expect(later.queryByText(retained)).toBeNull();
    await press(user, later.start, core.submit.count);
    expect(core.submit.sent(0)).toMatchObject({ input: 'Plan the launch' });
    expect(core.submit.sent(0)).not.toHaveProperty('reasoningEffort');
  });

  it('takes the same file again after the Task that had it was started', async () => {
    const user = userEvent.setup();
    const core = server();
    visit(core.client, '/needs-you');
    const dialog = await openNewTask(user);
    const plan = file('plan.txt');
    await replace(user, dialog.brief(), 'Plan the launch');
    await user.upload(dialog.files(), plan);
    await pressUnanswered(user, dialog.start, core.submit.count);
    await backToDraft(user, dialog);
    await core.submit.saved(0, accepted(CREATED));
    expect(dialog.brief()).toHaveValue('');
    expect(dialog.shows('plan.txt')).toBe(false);
    await user.upload(dialog.files(), plan);
    expect(dialog.shows('plan.txt')).toBe(true);
  });

  async function openFrom(user: User, place: 'More' | 'Work') {
    await user.click(
      await screen.findByRole('button', { name: place === 'More' ? 'More' : 'New Task' })
    );
    return place === 'More' ? openNewTask(user) : newTask();
  }
  it.each([
    ['More', 'Work'],
    ['Work', 'More'],
  ] as const)(
    'written in %s on the phone is the same in %s, and no notice ends it',
    async (from, to) => {
      width = 390;
      const user = userEvent.setup();
      const core = server({ creates: 'wait' });
      const { go } = visit(core.client, from === 'Work' ? '/work' : '/needs-you');
      const written = await openFrom(user, from);
      await replace(user, written.brief(), 'Plan the launch');
      await user.upload(written.files(), file('plan.txt'));
      await pressUnanswered(user, written.start, core.create.count);
      await written.close(user);
      await go(to === 'Work' ? '/work' : '/needs-you');

      const other = await openFrom(user, to);
      const expectBrief = (dialog: typeof other) => {
        expect(dialog.brief()).toHaveValue('Plan the launch');
        expect(dialog.shows('plan.txt')).toBe(true);
      };
      expectBrief(other);
      await leaveChange(user, other);
      await core.create.saved(0, thread(CREATED));
      for (const dismiss of screen.queryAllByRole('button', { name: 'Dismiss' }))
        await user.click(dismiss);
      expectBrief(other);
      await other.close(user);
      await go(from === 'Work' ? '/work' : '/needs-you');
      expectBrief(await openFrom(user, from));
      expect(core.submit.count()).toBe(0);
    }
  );

  it.each([
    ['the first one', 0, 1],
    ['the second one', 1, 0],
  ])(
    'can end each of two creations without an answer, %s saved first',
    async (_which, first, second) => {
      const user = userEvent.setup();
      const core = server({ creates: 'wait' });
      visit(core.client, '/needs-you');
      const dialog = await openNewTask(user);
      for (const brief of ['Plan the launch', 'Plan the party']) {
        await replace(user, dialog.brief(), brief);
        await pressUnanswered(user, dialog.start, core.create.count);
        await leaveChange(user, dialog);
      }
      await replace(user, dialog.brief(), 'Plan the summer');
      const created = [CREATED, CREATED_LATER];
      await core.create.saved(first, thread(created[first]!));
      await core.create.saved(second, thread(created[second]!));
      const links = () =>
        dialog
          .queryAllByRole('link', { name: 'Open conversation' })
          .map((l) => l.getAttribute('href'));
      expect(links().sort()).toEqual(created.map(conversation).sort());
      const ends = () => dialog.getAllByRole('button', { name: 'Dismiss' });
      expect(ends()).toHaveLength(2);
      const [ended, stays] = links();
      await user.click(ends()[0]!);
      expect(links()).toEqual([stays]);
      expect(ended).not.toBe(stays);
      await user.click(ends()[0]!);
      expect(links()).toEqual([]);
      expect(dialog.brief()).toHaveValue('Plan the summer');
      expect(core.submit.count()).toBe(0);
    }
  );

  it('and the notice of an earlier Task never shows in the conversation of a later one', async () => {
    const user = userEvent.setup();
    const core = server({ creates: [CREATED, CREATED_LATER] });
    const { go } = visit(core.client, '/needs-you');
    const dialog = await openNewTask(user);
    await replace(user, dialog.brief(), 'Plan the launch');
    await pressUnanswered(user, dialog.start, core.submit.count);
    await backToDraft(user, dialog);
    await replace(user, dialog.brief(), 'Plan the party');
    core.state.listed.push(CREATED_LATER);
    await press(user, dialog.start, core.submit.count);
    expect(core.submit.sent(1)).toMatchObject({ threadId: CREATED_LATER });
    await core.submit.saved(1, accepted(CREATED_LATER));
    await waitFor(() => expect(location()).toBe(conversation(CREATED_LATER)));
    await messageField();
    expect(message()).toHaveValue('');
    await core.submit.saved(0, accepted(CREATED));
    const page = within(screen.getByRole('main', { name: 'Workspace' }));
    expect(page.queryByText(draftNotice.kept)).toBeNull();
    expect(page.queryByText(draftNotice.cleared)).toBeNull();
    expect(page.queryByText(/earlier change was saved/)).toBeNull();
    await go(conversation(CREATED));
    expect(message()).toHaveValue('');
  });
});

// A-web-draft-one-owner-13, -14, DR7
describe('a note to a running Task', () => {
  const steerButton = () => screen.getByRole('button', { name: 'Steer' });
  const unknownNote = "We don't know if the Worker received your note.";

  async function noted(user: User) {
    const core = server({ listed: [TASK] });
    const app = visit(core.client, conversation(TASK));
    await screen.findByRole('button', { name: 'Steer' });
    await write(user, 'Use the new logo');
    await pressUnanswered(user, steerButton, core.steer.count);
    expect(await screen.findByText(unknownNote)).toBeVisible();
    async function change(next: Partial<typeof core.state>) {
      Object.assign(core.state, next);
      await app.refresh();
    }
    const recorded = (state: string) =>
      change({ note: { state, requestId: core.steer.sent(0).requestId } });
    return { ...core, change, recorded };
  }

  it.each([
    { evidence: 'accepted', after: '' },
    { evidence: 'not-delivered', after: 'Use the new logo' },
  ])(
    'stays locked when the run ends, until the record says $evidence',
    async ({ evidence, after }) => {
      const user = userEvent.setup();
      const { steer, submit, change, recorded } = await noted(user);
      await change({ running: false });
      expect(message()).toHaveValue('Use the new logo');
      expect(message()).toBeDisabled();
      await recorded(evidence);
      await waitFor(() => expect(message()).toBeEnabled());
      expect(message()).toHaveValue(after);
      expect(steer.count()).toBe(1);
      expect(submit.count()).toBe(0);
    }
  );

  // DR9
  it.each([
    { first: 'a note', offers: 'a message', running: false },
    { first: 'a note', offers: 'a note to a later run', running: 'again' },
    { first: 'a message', offers: 'a note', running: true },
  ] as const)(
    'without an answer is repeated unchanged, also when the page offers something else: $first, then $offers',
    async ({ first, offers, running }) => {
      const user = userEvent.setup();
      const core = server({ listed: [TASK] });
      core.state.running = first === 'a note';
      const app = visit(core.client, conversation(TASK));
      const button = first === 'a note' ? steerButton : send;
      const [same, other] =
        first === 'a note' ? [core.steer, core.submit] : [core.submit, core.steer];
      await waitFor(button);
      await write(user, 'Use the new logo');
      await pressUnanswered(user, button, same.count);
      await backToDraft(user);
      core.state.running = running;
      await app.refresh();
      expect(screen.getByText(draftNotice.sameAgain)).toBeVisible();
      expect(ways()).toEqual([repeatLabel]);
      await pressUnanswered(user, again, same.count);
      expect(same.sent(1)).toEqual(same.sent(0));
      expect(other.count()).toBe(0);

      await backToDraft(user);
      await user.click(message());
      await user.paste(' today');
      const [next, now] = offers === 'a message' ? [send, core.submit] : [steerButton, core.steer];
      const before = now.count();
      await press(user, next, now.count);
      expect(now.sent(before)).toMatchObject({
        input: 'Use the new logo today',
        ...(offers === 'a message'
          ? { threadId: TASK }
          : { turnId: running === 'again' ? LATER_RUN : RUN }),
      });
      expect(now.sent(before).requestId).not.toBe(same.sent(0).requestId);
    }
  );

  // DR10
  it('that was not delivered is one draft with the Retry of its row: locked with it, used up with it', async () => {
    const user = userEvent.setup();
    const { steer, submit, recorded } = await noted(user);
    await backToDraft(user);
    await recorded('not-delivered');
    expect(message()).toHaveValue('Use the new logo');
    await press(user, () => screen.getByRole('button', { name: 'Retry' }), steer.count);
    expect(steer.sent(1)).toMatchObject({ turnId: RUN, input: 'Use the new logo' });
    expect(message()).toBeDisabled();
    expect(ways()).toEqual([]);
    await steer.saved(1, { delivery: 'accepted' });
    await waitFor(() => expect(message()).toHaveValue(''));
    expect(ways()).toEqual([]);
    expect(steer.count()).toBe(2);
    expect(submit.count()).toBe(0);
  });

  // DR12
  it('that was discarded comes back with Undo only after the Retry of its row has ended', async () => {
    const user = userEvent.setup();
    const { steer, recorded } = await noted(user);
    await backToDraft(user);
    await recorded('not-delivered');
    const undo = () => screen.getByRole('button', { name: 'Undo' });
    // The time for Undo does not pass in this case.
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    await user.click(screen.getByRole('button', { name: 'Add artifact or upload attachment' }));
    await user.click(await screen.findByRole('button', { name: 'Discard draft' }));
    expect(undo()).toBeEnabled();
    await press(user, () => screen.getByRole('button', { name: 'Retry' }), steer.count);
    expect(steer.sent(1)).toMatchObject({ turnId: RUN, input: 'Use the new logo' });
    await user.click(undo());
    expect(undo()).toBeDisabled();
    expect(message()).toHaveValue('');
    await steer.refused(1);
    await user.click(undo());
    expect(message()).toHaveValue('Use the new logo');
    expect(message()).toBeEnabled();
    expect(steer.count()).toBe(2);
  });

  it.each(['sending', 'unknown'])(
    'taken back while the record already names it (%s) is checked, not repeated',
    async (state) => {
      const user = userEvent.setup();
      const { steer, recorded } = await noted(user);
      await recorded(state);
      await backToDraft(user);
      const notice = within(screen.getByText(draftNotice.changeForNew));
      expect(screen.queryByText(draftNotice.sameAgain)).toBeNull();
      expect(ways()).toEqual([]);
      expect(notice.getByRole('button', { name: lookLabel })).toBeEnabled();
      await user.click(message());
      await user.paste(' today');
      await press(user, steerButton, steer.count);
      expect(steer.sent(1)).toMatchObject({ turnId: RUN, input: 'Use the new logo today' });
      expect(steer.sent(1).requestId).not.toBe(steer.sent(0).requestId);
    }
  );
});
