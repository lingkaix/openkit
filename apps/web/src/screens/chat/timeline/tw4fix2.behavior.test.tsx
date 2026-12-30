import type { CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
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
      return { item };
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

  it.each([false, true])(
    'drops the earlier link once Full displays its target, preview=%s',
    async (preview) => {
      const f = timelineFixture();
      const turn = allocateEntityId('tu');
      const latest = allocateEntityId('tu');
      const earlier = f.detail(f.message(turn, 'Earlier message'));
      if (preview)
        earlier.detail = {
          kind: 'preview',
          field: 'text',
          text: 'Earlier message',
          sizeBytes: 5000,
          side: 'head',
          truncated: true,
        };
      const runs = [
        f.run(1, turn, [f.detail(f.message(turn, 'Start'))]),
        f.run(2, latest, [f.detail(f.message(latest, 'Latest'))]),
      ];
      const read: TimelineRead = (input) =>
        input.view === 'items'
          ? f.page([], { view: 'items', items: input.turnId === turn ? [earlier] : [] })
          : f.page(runs, {
              earlierUnread: {
                count: 1,
                capped: false,
                oldest: { turnId: turn, itemId: earlier.id },
              },
            });
      const view = mount(f, read, { props: { lens: 'work' } });
      const link = await screen.findByRole('link', { name: 'Earlier new messages · Load' });
      expect(link).toBeVisible();
      view.change({ lens: 'full' });
      expect(await screen.findByText('Earlier message')).toBeVisible();
      expect(link).not.toBeInTheDocument();
    }
  );

  it('R2 Full shows each historical run’s own bounded steps', async () => {
    const f = timelineFixture();
    const old = allocateEntityId('tu'),
      latest = allocateEntityId('tu');
    const a = f.command(old, 'Historical inspection command');
    const b = f.command(latest, 'Latest inspection command');
    const runs = [
      f.run(1, old, [f.detail(f.message(old, 'Historical request'))], 1),
      f.run(2, latest, [f.detail(f.message(latest, 'Latest request'))], 1),
    ];
    mount(
      f,
      (input) =>
        input.view === 'items'
          ? f.page([], { view: 'items', items: [f.detail(input.turnId === old ? a : b)] })
          : f.page(runs),
      { props: { lens: 'full' } }
    );
    await screen.findByText('Latest inspection command');
    expect(await screen.findByText('Historical inspection command')).toBeVisible();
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
      props: { lens: 'full', anchor: { kind: 'item', itemId: a.id } },
    });
    await screen.findByText('First anchored command');
    view.change({ lens: 'full', anchor: { kind: 'item', itemId: b.id } });
    await screen.findByText('Second anchored command');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Load later' }));
    await screen.findByText('Neighbor of second anchor');
  });

  it('reveals a new step link in a manually collapsed Full run only once', async () => {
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
      { props: { lens: 'full', anchor: { kind: 'item', itemId: first.id } } }
    );
    const user = userEvent.setup();
    await screen.findByText('First link');
    const fold = screen.getByRole('button', { name: '2 steps' });
    await user.click(fold);
    expect(screen.queryByText('First link')).toBeNull();
    view.change({ lens: 'full', anchor: { kind: 'item', itemId: second.id } });
    const linked = await screen.findByText('Second link');
    await waitFor(() => expect(document.activeElement?.closest('li')).toContainElement(linked));
    await user.click(fold);
    expect(screen.queryByText('Second link')).toBeNull();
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
    const fold = await screen.findByRole('button', { name: '1 steps' });
    for (const label of ['Short', 'Whole']) {
      const before = await screen.findByText(`${label} request`);
      const after = await screen.findByText(`${label} answer`);
      expect(before.compareDocumentPosition(fold) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(fold.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      for (const button of screen.queryAllByRole('button', { name: 'Show the full text' }))
        await user.click(button);
    }
  });

  it.each([360, 1280])(
    'keeps reasoning and structured bodies after non-step rows at %i px',
    async (viewport) => {
      width = viewport;
      const f = timelineFixture();
      const turn = allocateEntityId('tu');
      const request = f.message(turn, 'Inspect the results');
      const digest = `sha256:${'a'.repeat(64)}`;
      const context = f.detail(
        f.item(turn, {
          type: 'context-summary',
          logicalModelId: 'standard',
          strategy: 'rolling',
          text: 'Earlier summary',
          environmentDigest: digest,
          sourceRange: {
            firstItemId: request.id,
            lastItemId: request.id,
            itemCount: 1,
            sourceDigest: digest,
            evidenceDigest: digest,
          },
        })
      );
      const knowledge = f.detail(
        f.item(turn, {
          type: 'knowledge-injection',
          knowledgeEntryIds: [],
          summary: 'One source',
          policySummary: null,
        })
      );
      context.placement = knowledge.placement = 'step';
      const lines = ['Beginning', 'Recorded progress '.repeat(300), 'End'];
      const reasoning = f.item(turn, { type: 'reasoning', summary: [], content: lines });
      const call = f.item(turn, {
        type: 'tool-call',
        tool: 'review',
        server: null,
        arguments: { note: 'Recorded note '.repeat(400) },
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
            ? f.page([], { view: 'items', items: [context, note, knowledge, structured] })
            : f.page([run]),
        { bodies: [reasoning, call] }
      );
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: '2 steps' }));
      const view =
        viewport === 360 ? within(await screen.findByRole('dialog', { name: 'Steps' })) : screen;
      await view.findByText('Progress preview');
      expect(view.getByText('Call preview')).toBeVisible();
      for (const button of view.getAllByRole('button', { name: 'Show the full text' }))
        await user.click(button);
      await waitFor(() => expect(view.queryByText('Call preview')).toBeNull());
      expect(view.getByText(/Beginning/).textContent).toBe(lines.join('\n'));
      expect(view.getByText(/Recorded note/).textContent).toBe(JSON.stringify(call));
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
    const fold = await screen.findByRole('button', { name: '1 steps' });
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
      await user.click(await screen.findByRole('button', { name: '3 steps' }));
      const view =
        viewport === 360 ? within(await screen.findByRole('dialog', { name: 'Steps' })) : screen;
      expect(await view.findByText('First preview')).toBeVisible();
      await user.click(view.getByRole('button', { name: 'Show the full text' }));
      const firstText = await view.findByText('Recorded output');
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

  it('opens the next step link in the same phone Thread after closing All activity', async () => {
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
    await user.click(await screen.findByRole('button', { name: 'All activity' }));
    await screen.findByRole('dialog', { name: 'Steps' });
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    view.change({ anchor: { kind: 'item', itemId: step.id } });
    const sheet = await screen.findByRole('dialog', { name: 'Steps' });
    await waitFor(() =>
      expect(document.activeElement).toContainElement(within(sheet).getByText('Linked command'))
    );
  });

  it('R5 renders a Level-2 command preview and the run’s plan preview', async () => {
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
    const plan = f.detail(
      f.item(turn, {
        type: 'plan',
        title: 'Large plan',
        summary: 'Inspect the recorded inputs',
        steps: [{ id: 's', title: 'Inspect inputs', status: 'pending' }],
      })
    );
    plan.detail = {
      kind: 'preview',
      field: 'json',
      text: 'Retained large plan preview',
      sizeBytes: 6000,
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
      { props: { lens: 'full' } }
    );
    await screen.findByText('Complete command proves the page arrived');
    expect.soft(screen.queryByText('Retained large command output preview')).toBeVisible();
    expect.soft(screen.queryByText('Retained large plan preview')).toBeVisible();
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
