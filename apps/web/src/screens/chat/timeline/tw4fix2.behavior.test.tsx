import { OPERATION_DEFINITIONS, THREAD_TIMELINE_PLACEMENT } from '@openkit/app-api-schemas';
import type { CoreClient } from '@openkit/core-client';
import { allocateEntityId, type ItemType } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../../app/core-client';
import { deferred } from '../../../test/deferred';
import { chatKeys } from '../data';
import { ThreadStream } from '../ThreadStream';
import {
  approval,
  client,
  Harness,
  ITEM,
  queryOwner,
  THREAD,
  TURN,
  WS,
} from './__fixtures__/tw57fix';
import { eventPipe, type TimelineRead, timelineFixture } from './tw4fix2-fixture';
import { anchorFromSearch, type TimelineAnchorRequest } from './window';

// Owner: conversation_timeline, Two-level windows, Opening/Rendering, and Phone.
// Doubles stop at Core Client operations; production query, stream, and renderer code stays real.
let width = 1280;
const clients: QueryClient[] = [];
beforeEach(() => {
  width = 1280;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('min-width: 800')
      ? width >= 800
      : query.includes('max-width: 799')
        ? width < 800
        : false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => true,
  }));
});
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.unstubAllGlobals();
});

function mount(
  f: ReturnType<typeof timelineFixture>,
  read: TimelineRead,
  options: {
    props?: Partial<ComponentProps<typeof ThreadStream>>;
    attention?: ReturnType<typeof f.attention>;
    running?: boolean;
    body?: ReturnType<typeof f.item>;
    bodies?: ReturnType<typeof f.item>[];
    streamed?: ReturnType<typeof f.item>[];
  } = {}
) {
  const pipe = eventPipe();
  const operations = {
    'thread.timeline': vi.fn(async (input: Parameters<TimelineRead>[0]) => read(input)),
    'thread.dashboard': vi.fn(async () => {
      const runs = read({ workspaceId: f.workspaceId, threadId: f.threadId }).runs;
      const dashboard = f.dashboard(runs);
      if (options.running && dashboard.turns[0]) {
        dashboard.turns[0].status = 'running';
        dashboard.turns[0].completedAt = null;
      }
      return dashboard;
    }),
    'attention.list': vi.fn(async () => options.attention ?? { items: [] }),
    'thread.items': vi.fn(async () => ({ items: [], nextCursor: null })),
    'thread.item-body': vi.fn(async ({ itemId }) => {
      const item = [options.body, ...(options.bodies ?? [])].find((item) => item?.id === itemId);
      if (!item) throw new Error('Unexpected full body request');
      return OPERATION_DEFINITIONS['thread.item-body'].outputSchema.parse({
        workspaceId: f.workspaceId,
        threadId: f.threadId,
        turnId: item.turnId,
        item,
      });
    }),
    'thread.read-state': vi.fn(async () => ({
      scope: 'window',
      readItemIds: [],
      unreadItemIds: [],
    })),
    'conversation.targets': vi.fn(async () => ({ targets: [], defaultTargetRef: null })),
  };
  const subscribe = vi.fn(() => pipe);
  const client = {
    core: { meta: async () => ({}), subscribeTurnEvents: subscribe },
    operations,
  } as unknown as CoreClient;
  const query = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  clients.push(query);
  const tree = (props = options.props) => (
    <QueryClientProvider client={query}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[`/w/${f.workspaceId}/t/${f.threadId}`]}>
          <ThreadStream workspaceId={f.workspaceId} threadId={f.threadId} mode="chat" {...props} />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  const view = render(tree());
  // The live snapshot subscribes to cache updates after the Thread mounts.
  if (options.streamed)
    query.setQueryData(chatKeys.items(f.workspaceId, f.threadId), options.streamed);
  return {
    ...view,
    stream: (items: ReturnType<typeof f.item>[]) =>
      query.setQueryData(chatKeys.items(f.workspaceId, f.threadId), items),
    change: (props: Partial<ComponentProps<typeof ThreadStream>>) => view.rerender(tree(props)),
  };
}

type StepType = {
  [Type in ItemType]: (typeof THREAD_TIMELINE_PLACEMENT)[Type] extends 'step' ? Type : never;
}[ItemType];
const stepTypes = (Object.keys(THREAD_TIMELINE_PLACEMENT) as ItemType[]).filter(
  (type): type is StepType => THREAD_TIMELINE_PLACEMENT[type] === 'step'
);

/** One recorded step of each type, its line in the list, and words of it in the run details. */
function stepBodies(itemId: string): Record<StepType, [Record<string, unknown>, string, RegExp]> {
  const digest = `sha256:${'a'.repeat(64)}`;
  const sourceRange = {
    ...{ firstItemId: itemId, lastItemId: itemId, itemCount: 1 },
    ...{ sourceDigest: digest, evidenceDigest: digest },
  };
  return {
    'context-summary': [
      {
        ...{ logicalModelId: 'standard', strategy: 'rolling', text: 'Earlier summary' },
        ...{ environmentDigest: digest, sourceRange },
      },
      'Summarized the conversation',
      /Continuation summary|Earlier summary/,
    ],
    'knowledge-injection': [
      { knowledgeEntryIds: [], summary: 'One source', policySummary: null },
      'Used Knowledge',
      /Sources used|One source/,
    ],
    reasoning: [
      { summary: ['Compare both results'], content: [] },
      'Thought through the task',
      /Compare both results/,
    ],
    'command-execution': [
      {
        ...{ command: 'pnpm test', cwd: '.', durationMs: 1000 },
        ...{ output: 'Recorded output', exitCode: 0 },
      },
      'Ran a command',
      /pnpm test/,
    ],
    'file-change': [
      { path: 'docs/report.md', changeKind: 'modified' },
      'Changed a file',
      /report\.md/,
    ],
    'tool-call': [
      { tool: 'review', server: null, arguments: {}, result: null, error: null, durationMs: 120 },
      'Used a tool',
      /review/,
    ],
  };
}

const stepRow = (item: { id: string }) => document.getElementById(`timeline-item-${item.id}`);

/** Opens the steps of a run. A phone shows them in a sheet. */
async function openSteps(user: ReturnType<typeof userEvent.setup>, name: RegExp) {
  await user.click(await screen.findByRole('button', { name }));
  return width < 800 ? within(await screen.findByRole('dialog', { name: 'Steps' })) : screen;
}

/** Opens the run details from one step. */
async function openStep(user: ReturnType<typeof userEvent.setup>, item: { id: string }) {
  await waitFor(() => expect(stepRow(item)).not.toBeNull());
  await user.click(within(stepRow(item)!).getByRole('button'));
  return within(
    await screen.findByRole(width < 800 ? 'dialog' : 'complementary', { name: 'Run details' })
  );
}

function ApprovalLink() {
  const { search } = useLocation();
  return (
    <>
      <Link to="?approvalRequest=approval-one">Open approval</Link>
      <ThreadStream workspaceId={WS} threadId={THREAD} anchor={anchorFromSearch(search)} />
    </>
  );
}

describe('TW4FIX2 independent behavior regressions', () => {
  it.each(['approval-request', 'user-input-request', 'attention'] as const)(
    'focuses the resolved Item of an explicit %s link',
    async (kind) => {
      const f = timelineFixture();
      const turn = allocateEntityId('tu');
      const item =
        kind === 'approval-request'
          ? f.item(turn, {
              type: 'approval-request',
              approvalRequestId: 'request',
              title: 'Approve the change',
              description: 'Update the draft once.',
              kind: 'permission',
            })
          : f.question(turn, 'Choose the next step');
      const run = f.run(1, turn, [f.detail(f.message(turn, 'Begin')), f.detail(item)]);
      const anchor =
        kind === 'approval-request'
          ? { kind, approvalRequestId: 'request' }
          : kind === 'attention'
            ? { kind, rowId: `question:${item.id}` }
            : {
                kind,
                userInputRequestId:
                  item.type === 'user-input-request' ? item.userInputRequestId : '',
              };
      mount(f, () => f.page([run], { anchor: { turnId: turn, itemId: item.id } }), {
        props: { anchor },
      });
      await waitFor(() => expect(document.activeElement?.id).toBe(`timeline-item-${item.id}`));
    }
  );

  // DESIGN.md §§3.3, 9.1, 10. The addressed read decides which request receives focus.
  it('waits for the addressed approval before focusing a matching loaded card', async () => {
    const f = timelineFixture(WS, THREAD);
    const runs = [f.run(1, TURN, [f.detail(f.message(TURN, 'Begin')), f.detail(approval())])];
    const pending = deferred<ReturnType<typeof f.page>>();
    const read = vi.fn(async ({ anchor }: { anchor?: TimelineAnchorRequest }) => {
      if (anchor?.kind === 'approval-request' && anchor.approvalRequestId === 'approval-one') {
        return pending.promise;
      }
      return f.page(runs);
    });
    const api = client({
      'thread.timeline': read,
      'thread.dashboard': async () => f.dashboard(runs),
    });
    const cache = queryOwner();
    clients.push(cache);

    render(
      <Harness api={api} cache={cache}>
        <ApprovalLink />
      </Harness>
    );
    expect(await screen.findByText('Publish the summary')).toBeVisible();
    const link = screen.getByRole('link', { name: 'Open approval' });
    await userEvent.setup().click(link);
    await waitFor(() =>
      expect(read).toHaveBeenCalledWith(
        expect.objectContaining({
          anchor: { kind: 'approval-request', approvalRequestId: 'approval-one' },
        })
      )
    );
    expect(screen.getByText('Publish the summary')).toBeVisible();
    expect(link).toHaveFocus();

    pending.resolve(f.page(runs, { anchor: { turnId: TURN, itemId: ITEM } }));
    await waitFor(() => {
      expect(document.activeElement).toContainElement(screen.getByText('Publish the summary'));
      expect(document.activeElement).not.toContainElement(screen.getByText('Begin'));
    });
  });

  it.each([false, true])(
    'keeps the earlier link until the cached answer has a displayed run, displayed=%s',
    async (displayed) => {
      const f = timelineFixture();
      const a = allocateEntityId('tu');
      const b = allocateEntityId('tu');
      const answer = f.item(a, { type: 'assistant-message', text: 'Earlier streamed answer' });
      const current = f.item(b, { type: 'assistant-message', text: 'Current streamed answer' });
      const runs = [f.run(2, b, [f.detail(f.message(b, 'Current request'))])];
      if (displayed) runs.unshift(f.run(1, a, [f.detail(f.message(a, 'Earlier request'))]));
      mount(
        f,
        () =>
          f.page(runs, {
            earlierUnread: { count: 1, capped: false, oldest: { turnId: a, itemId: answer.id } },
          }),
        { streamed: [answer, current] }
      );
      expect(await screen.findByText('Current streamed answer')).toBeVisible();
      const link = screen.queryByRole('link', { name: 'Earlier new messages · Load' });
      if (displayed) {
        expect(screen.getByText('Earlier streamed answer')).toBeVisible();
        expect(link).toBeNull();
      } else {
        expect(screen.queryByText('Earlier streamed answer')).toBeNull();
        expect(link).toHaveAttribute('href', expect.stringContaining(answer.id));
      }
    }
  );

  it('R2 each run opens its own steps', async () => {
    const f = timelineFixture();
    const old = allocateEntityId('tu'),
      latest = allocateEntityId('tu');
    const a = f.command(old, 'Historical inspection command');
    const b = f.command(latest, 'Latest inspection command');
    const runs = [
      f.run(1, old, [f.detail(f.message(old, 'Historical request'))], 1),
      f.run(2, latest, [f.detail(f.message(latest, 'Latest request'))], 1),
    ];
    mount(f, (input) =>
      input.view === 'items'
        ? f.page([], { view: 'items', items: [f.detail(input.turnId === old ? a : b)] })
        : f.page(runs)
    );
    const user = userEvent.setup();
    const [first, second] = await screen.findAllByRole('button', { name: /\b1 step$/ });
    await user.click(first!);
    const earlier = await openStep(user, a);
    expect(await earlier.findByText('Historical inspection command')).toBeVisible();
    expect(earlier.queryByText('Latest inspection command')).toBeNull();
    await user.click(second!);
    const later = await openStep(user, b);
    expect(await later.findByText('Latest inspection command')).toBeVisible();
    expect(later.queryByText('Historical inspection command')).toBeNull();
  });

  it('R3 a second Item anchor in the same run pages from that Item, not the first anchor', async () => {
    const f = timelineFixture(),
      turn = allocateEntityId('tu');
    const a = f.command(turn, 'First anchored command'),
      b = f.command(turn, 'Second anchored command');
    const nextA = f.command(turn, 'Neighbor of first anchor'),
      nextB = f.command(turn, 'Neighbor of second anchor');
    const runs = [f.run(1, turn, [f.detail(f.message(turn, 'Anchor request'))], 4)];
    const read: TimelineRead = (input) => {
      if (input.cursor)
        return f.page([], {
          view: 'items',
          items: [f.detail(input.cursor === 'after-second' ? nextB : nextA)],
        });
      const second = input.anchor?.kind === 'item' && input.anchor.itemId === b.id;
      return f.page(runs, {
        anchor: { turnId: turn, itemId: second ? b.id : a.id },
        itemWindow: {
          turnId: turn,
          items: [f.detail(second ? b : a)],
          beforeCursor: null,
          afterCursor: second ? 'after-second' : 'after-first',
        },
      });
    };
    const view = mount(f, read, {
      props: { anchor: { kind: 'item', itemId: a.id } },
    });
    await waitFor(() => expect(stepRow(a)).toBeVisible());
    view.change({ anchor: { kind: 'item', itemId: b.id } });
    await waitFor(() => expect(stepRow(b)).toBeVisible());
    await userEvent.setup().click(screen.getByRole('button', { name: 'Load later' }));
    await waitFor(() => expect(stepRow(nextB)).toBeVisible());
    expect(stepRow(nextA)).toBeNull();
  });

  it('reveals a new step link in a manually collapsed run only once', async () => {
    const f = timelineFixture();
    const turn = allocateEntityId('tu');
    const first = f.detail(f.command(turn, 'First link'));
    const second = f.detail(f.command(turn, 'Second link'));
    const run = f.run(1, turn, [f.detail(f.message(turn, 'Follow the links'))], 2);
    const view = mount(
      f,
      (input) => {
        const target =
          input.anchor?.kind === 'item' && input.anchor.itemId === second.id ? second : first;
        return f.page([run], {
          anchor: { turnId: turn, itemId: target.id },
          itemWindow: { turnId: turn, items: [target], beforeCursor: null, afterCursor: null },
        });
      },
      { props: { anchor: { kind: 'item', itemId: first.id } } }
    );
    const user = userEvent.setup();
    await waitFor(() => expect(stepRow(first)).toBeVisible());
    const fold = screen.getByRole('button', { name: /\b2 steps$/ });
    await user.click(fold);
    expect(stepRow(first)).toBeNull();
    view.change({ anchor: { kind: 'item', itemId: second.id } });
    await waitFor(() => expect(stepRow(second)).toHaveFocus());
    await user.click(fold);
    expect(stepRow(second)).toBeNull();
  });

  it('splits two consecutive previews at the request, even after both expand', async () => {
    const f = timelineFixture();
    const turn = allocateEntityId('tu');
    const request = f.message(turn, 'Whole request');
    const answer = f.item(turn, { type: 'assistant-message', text: 'Whole answer' });
    const narrative = [request, answer].map((item, index) => {
      const row = f.detail(item);
      row.detail = {
        kind: 'preview',
        field: 'text',
        text: index ? 'Short answer' : 'Short request',
        sizeBytes: 6500,
        side: 'head',
        truncated: true,
      };
      return row;
    });
    const run = f.run(1, turn, narrative, 1);
    mount(f, () => f.page([run]), { bodies: [request, answer] });
    const user = userEvent.setup();
    for (const label of ['Short', 'Whole']) {
      const before = await screen.findByText(`${label} request`);
      const after = await screen.findByText(`${label} answer`);
      const fold = screen.getByRole('button', { name: /\b1 step$/ });
      expect(before.compareDocumentPosition(fold) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(fold.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      if (label === 'Short') {
        const expand = { name: 'Show the full text' };
        await user.click(screen.getAllByRole('button', expand)[0]!);
        await screen.findByText('Whole request');
        await user.click(screen.getByRole('button', expand));
      }
    }
  });

  it.each(stepTypes.flatMap((type) => [[type, 360] as const, [type, 1280] as const]))(
    'counts a %s as one step and shows that step at %i px',
    async (type, viewport) => {
      width = viewport;
      const f = timelineFixture();
      const turn = allocateEntityId('tu');
      const request = f.message(turn, 'Inspect the results');
      const [fields, label, shown] = stepBodies(request.id)[type];
      const step = f.detail(f.item(turn, { type, ...fields }));
      const run = f.run(1, turn, [f.detail(request)], 1);
      mount(f, (input) =>
        input.view === 'items' ? f.page([], { view: 'items', items: [step] }) : f.page([run])
      );
      const user = userEvent.setup();
      const view = await openSteps(user, /\b1 step$/);
      await view.findByRole('button', { name: label });
      expect(view.getAllByRole('listitem')).toHaveLength(1);
      expect(view.queryByText(shown)).toBeNull();
      const details = await openStep(user, step);
      expect((await details.findAllByText(shown))[0]).toBeVisible();
    }
  );

  it('names declined and failed tools without showing inputs in the steps or the plan', async () => {
    const f = timelineFixture();
    const turn = allocateEntityId('tu');
    const plan = f.detail(
      f.item(turn, {
        type: 'plan',
        title: 'Review',
        summary: null,
        steps: [{ id: 'check', title: 'Check results', status: 'completed' }],
      })
    );
    const tool = (status: 'declined' | 'failed') =>
      f.item(turn, {
        type: 'tool-call',
        status,
        tool: 'review',
        server: null,
        arguments: { note: 'Review draft notes' },
        result: null,
        error: status === 'failed' ? 'Unavailable' : null,
        durationMs: 120,
      });
    const items = [f.command(turn, 'print draft output'), tool('declined'), tool('failed')].map(
      (item, index) => ({ ...f.detail(item), firstPublicationSequence: index + 3 })
    );
    const run = f.run(1, turn, [f.detail(f.message(turn, 'Review the report'))], items.length, {
      plan,
      planSegments: {
        coverage: 'complete',
        segments: [
          {
            planItemId: plan.id,
            planRevision: 1,
            stepId: 'check',
            title: 'Check results',
            startSequence: 2,
            endSequence: 6,
            steps: items.length,
          },
        ],
      },
    });
    run.statistics.failedStepCount = 1;
    mount(f, (input) =>
      input.view === 'items' ? f.page([], { view: 'items', items }) : f.page([run])
    );
    const user = userEvent.setup();
    const inputs = /print draft output|Review draft notes/;
    const fold = await screen.findByRole('button', { name: /3 steps.*failed/ });
    expect(document.body).not.toHaveTextContent(inputs);
    await user.click(fold);
    const labels = ['Ran a command', 'Tool call was declined', 'Tool call failed'];
    for (const name of labels) expect(await screen.findByRole('button', { name })).toBeVisible();
    expect(document.body).not.toHaveTextContent(inputs);
    const progress = within(screen.getByRole('list', { name: 'Plan progress' }));
    await user.click(progress.getByRole('button', { name: /Check results/ }));
    for (const label of labels) expect(await progress.findByText(label)).toBeVisible();
    expect(document.body).not.toHaveTextContent(inputs);
  });

  it.each([360, 1280])(
    'opens the full bodies of reasoning and of a structured step at %i px',
    async (viewport) => {
      width = viewport;
      const f = timelineFixture();
      const turn = allocateEntityId('tu');
      const request = f.message(turn, 'Inspect the results');
      const lines = ['Beginning', 'Recorded progress '.repeat(300), 'End'];
      const reasoning = f.item(turn, { type: 'reasoning', summary: [], content: lines });
      const expectedArguments = { note: 'Recorded note '.repeat(400) };
      const call = f.item(turn, {
        type: 'tool-call',
        tool: 'review',
        server: null,
        arguments: { ...expectedArguments },
        result: null,
        error: null,
        durationMs: 120,
      });
      const note = f.detail(reasoning);
      const structured = f.detail(call);
      note.detail = {
        kind: 'preview',
        field: 'content',
        text: 'Progress preview',
        sizeBytes: 5300,
        side: 'head',
        truncated: true,
      };
      structured.detail = { ...note.detail, field: 'json', text: 'Call preview' };
      const run = f.run(1, turn, [f.detail(request)], 2);
      mount(
        f,
        (input) =>
          input.view === 'items'
            ? f.page([], { view: 'items', items: [note, structured] })
            : f.page([run]),
        { bodies: [reasoning, call] }
      );
      const user = userEvent.setup();
      await openSteps(user, /\b2 steps$/);
      const view = await openStep(user, note);
      await view.findByText('Progress preview');
      expect(view.getByText('Call preview')).toBeVisible();
      for (const button of view.getAllByRole('button', { name: 'Show the full text' }))
        await user.click(button);
      await waitFor(() => expect(view.queryByText('Call preview')).toBeNull());
      const thought = view.getByRole('group', { name: 'Step 1' });
      await user.click(await within(thought).findByText('Full reasoning'));
      for (const part of lines) expect(thought).toHaveTextContent(part.trim());
      const tool = within(view.getByRole('group', { name: 'Step 2' }));
      const recorded = await tool.findByText(/Recorded note/);
      expect(recorded).toBeVisible();
      expect(JSON.parse(recorded.textContent!)).toEqual(expectedArguments);
    }
  );

  it('keeps the step disclosure before the answer preview and its full body', async () => {
    const f = timelineFixture();
    const turn = allocateEntityId('tu');
    const body = f.item(turn, { type: 'assistant-message', text: 'Full report' });
    const answer = f.detail(body);
    answer.detail = {
      kind: 'preview',
      field: 'text',
      text: 'Report preview',
      sizeBytes: 6000,
      side: 'head',
      truncated: true,
    };
    const run = f.run(1, turn, [f.detail(f.message(turn, 'Read the report')), answer], 1);
    mount(f, () => f.page([run]), { body });
    const fold = await screen.findByRole('button', { name: /\b1 step$/ });
    const follows = (node: HTMLElement) =>
      expect(fold.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    follows(screen.getByText('Report preview'));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Show the full text' }));
    follows(await screen.findByText('Full report'));
  });

  it.each([360, 1280])(
    'keeps the first, last and only step preview readable at %i px',
    async (viewport) => {
      width = viewport;
      const f = timelineFixture();
      const turn = allocateEntityId('tu');
      const body = f.command(turn, 'First command');
      const first = f.detail(body);
      const last = f.detail(f.command(turn, 'Last command'));
      first.detail = {
        kind: 'preview',
        field: 'output',
        text: 'First preview',
        sizeBytes: 6000,
        side: 'head',
        truncated: true,
      };
      last.detail = { ...first.detail, text: 'Last preview' };
      const run = f.run(1, turn, [f.detail(f.message(turn, 'Check the output'))], 3);
      mount(
        f,
        (input) =>
          input.cursor
            ? f.page([], {
                view: 'items',
                items: [f.detail(f.command(turn, 'Middle command')), last],
              })
            : input.view === 'items'
              ? f.page([], { view: 'items', items: [first], afterCursor: 'more-steps' })
              : f.page([run]),
        { body }
      );
      const user = userEvent.setup();
      await openSteps(user, /\b3 steps$/);
      const view = await openStep(user, first);
      const firstStep = within(await view.findByRole('group', { name: 'Step 1' }));
      expect(await firstStep.findByText('First preview')).toBeVisible();
      await user.click(firstStep.getByRole('button', { name: 'Show the full text' }));
      const firstText = await firstStep.findByText('Recorded output');
      await user.click(view.getByRole('button', { name: 'Load later' }));
      const middle = await view.findByText('Middle command');
      expect(
        firstText.compareDocumentPosition(middle) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      expect(
        middle.compareDocumentPosition(view.getByText('Last preview')) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    }
  );

  it('opens the next step link in the same phone Thread after closing the steps', async () => {
    width = 360;
    const f = timelineFixture();
    const turn = allocateEntityId('tu');
    const step = f.detail(f.command(turn, 'Linked command'));
    const run = f.run(1, turn, [f.detail(f.message(turn, 'Check the steps'))], 1);
    const view = mount(f, (input) =>
      input.view === 'items'
        ? f.page([], { view: 'items', items: [step] })
        : f.page(
            [run],
            input.anchor?.kind === 'item'
              ? {
                  anchor: { turnId: turn, itemId: step.id },
                  itemWindow: {
                    turnId: turn,
                    items: [step],
                    beforeCursor: null,
                    afterCursor: null,
                  },
                }
              : {}
          )
    );
    const user = userEvent.setup();
    await openSteps(user, /\b1 step$/);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    view.change({ anchor: { kind: 'item', itemId: step.id } });
    const sheet = await screen.findByRole('dialog', { name: 'Steps' });
    await waitFor(() => expect(stepRow(step)).toHaveFocus());
    expect(sheet).toContainElement(stepRow(step));
  });

  it('shows a command preview and the steps of a large plan without its JSON', async () => {
    const f = timelineFixture(),
      turn = allocateEntityId('tu');
    const loaded = f.command(turn, 'Complete command proves the page arrived');
    const command = f.detail(f.command(turn, 'Large command'));
    command.detail = {
      kind: 'preview',
      field: 'output',
      text: 'Retained large command output preview',
      sizeBytes: 6000,
      side: 'head',
      truncated: true,
    };
    const planBody = f.item(turn, {
      type: 'plan',
      title: 'Large plan',
      summary: 'Inspect the recorded inputs. '.repeat(240),
      steps: [{ id: 's', title: 'Inspect inputs', status: 'completed' }],
    });
    const plan = f.detail(planBody);
    plan.detail = {
      kind: 'preview',
      field: 'json',
      text: '{"title":"Large plan",',
      sizeBytes: new TextEncoder().encode(JSON.stringify(planBody)).length,
      side: 'head',
      truncated: true,
    };
    const runs = [f.run(1, turn, [f.detail(f.message(turn, 'Preview request'))], 2, { plan })];
    mount(
      f,
      (input) =>
        input.view === 'items'
          ? f.page([], { view: 'items', items: [f.detail(loaded), command] })
          : f.page(runs),
      { body: planBody }
    );
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByText('Plan')).toBeVisible());
    expect(document.body).not.toHaveTextContent(plan.detail.text);
    await openSteps(user, /\b2 steps$/);
    expect(await screen.findByRole('list', { name: 'Plan' })).toHaveTextContent('Inspect inputs');
    expect(document.body).not.toHaveTextContent(plan.detail.text);
    const details = await openStep(user, command);
    expect(await details.findByText('Complete command proves the page arrived')).toBeVisible();
    expect(details.getByText('Retained large command output preview')).toBeVisible();
  });

  it.each([false, true])(
    'removes an ended approval from the phone bar and its open sheet, outside request=%s',
    async (outside) => {
      width = 360;
      const f = timelineFixture();
      const first = allocateEntityId('tu');
      const later = allocateEntityId('tu');
      const approval = f.item(first, {
        type: 'approval-request',
        approvalRequestId: 'approval-a',
        title: 'Approve the draft',
        description: 'Send the draft once.',
        kind: 'permission',
      });
      const ending = f.item(later, {
        type: 'status',
        level: 'info',
        causationId: approval.id,
        title: 'Request ended',
        summary: 'The draft request ended with its Turn.',
      });
      const runs = [
        f.run(1, first, [f.detail(approval)]),
        f.run(2, later, [f.detail(f.message(later, 'Next request'))]),
      ];
      const other = f.question(allocateEntityId('tu'), 'Which format?');
      const view = mount(f, () => f.page(runs), { attention: f.attention(outside ? [other] : []) });
      const user = userEvent.setup();
      await screen.findByText('Next request');
      const phoneButton = () => document.querySelector<HTMLButtonElement>('button[data-phone-bar]');
      await waitFor(() => expect(phoneButton()).toBeVisible());
      // The loaded approval can open before its attention row arrives.
      await user.click(phoneButton()!);
      const sheet = within(await screen.findByRole('dialog', { name: 'Decision' }));
      expect(await sheet.findByText('Approve the draft')).toBeVisible();
      view.stream([ending]);
      expect(await sheet.findByText('The draft request ended with its Turn.')).toBeVisible();
      expect(sheet.queryByText(/Request status is unavailable/)).toBeNull();
      expect(sheet.queryByRole('button', { name: 'Approve' })).toBeNull();
      await user.keyboard('{Escape}');
      if (outside) {
        await user.click(await screen.findByRole('button', { name: /1 needs you/ }));
        expect(
          await within(await screen.findByRole('dialog', { name: 'Decision' })).findByText(
            'Choose option 1'
          )
        ).toBeVisible();
      } else {
        expect(phoneButton()).toBeNull();
      }
    }
  );

  it('R6 the phone’s two-row bar offers the second attention row in its walk', async () => {
    width = 360;
    const f = timelineFixture(),
      turn = allocateEntityId('tu');
    const first = f.question(turn, 'Choose the export format'),
      second = f.question(turn, 'Choose the export destination');
    const runs = [f.run(1, turn, [f.detail(first)])];
    mount(f, () => f.page(runs), { attention: f.attention([first, second]) });
    const bar = await screen.findByRole('button', { name: /2 needs you/ });
    await userEvent.setup().click(bar);
    expect(screen.getByRole('dialog', { name: 'Decision' })).toBeVisible();
    const next = screen.getByRole('button', { name: 'Next decision (1 more) ›' });
    await userEvent.setup().click(next);
    expect(screen.getByText('Choose option 2')).toBeVisible();
  });
});
