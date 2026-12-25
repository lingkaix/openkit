import { type HumanAttentionRow, ListHumanAttentionResponseSchema } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import type { QueryClient } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider, toastQueue } from '../../../primitives';
import { useWorkspaceStore } from '../../workspace-store';
import { chatKeys } from '../data';
import { Harness, queryOwner } from './__fixtures__/tw57fix';
import { TimelineToasts } from './TimelineToasts';
import { getToastSession, resetToastPolicy } from './toast-policy';
import { tw8Client, tw8Fixture } from './tw8-verify-fixture';

/*
 * Notices that come from the rows of "Needs you", as a person sees them on the screen. The rules
 * alone are in `toast-policy.test.ts`; notices of the stream of run outcomes are in
 * `turn-outcome-toasts.test.tsx`.
 */

type Fixture = ReturnType<typeof tw8Fixture>;
const RUN_START = '2026-11-08T10:02:00.000Z';
const OTHER_TIME = '2026-11-08T11:11:00.000Z';
const NEXT_TURN = 'tu_00000000-0000-7000-8000-000000000006';
const NEXT_ITEM = 'it_00000000-0000-7000-8000-000000000007';
const QUESTION_ID = '00000000-0000-7000-8000-000000000008';
const caches: QueryClient[] = [];

beforeEach(() => {
  resetToastPolicy();
  toastQueue.clear();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('min-width: 800'),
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
  for (const cache of caches.splice(0)) cache.clear();
  resetToastPolicy();
  toastQueue.clear();
  useWorkspaceStore.setState({ currentWorkspaceId: null, selectionUserKey: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function attentionRow(value: unknown): HumanAttentionRow {
  return ListHumanAttentionResponseSchema.parse({ items: [value] }).items[0]!;
}

function runOrigin(userId: string, startedAt = RUN_START) {
  return {
    startedBy: { kind: 'user' as const, id: userId },
    startedAt,
    viewerStartedRun: true,
    viewerWaitsOn: true,
    viewerCausedHandoff: false,
  };
}

/** Matches the existing unresolved-attempt attention source, not a fabricated protocol failure Item. */
function unknownOutcome({ workspaceId, threadId, turnId, userId }: Fixture) {
  return attentionRow({
    id: 'execution-attempt:00000000-0000-7000-8000-000000000009',
    kind: 'blocked_turn',
    workspaceId,
    threadId,
    turnId,
    title: 'Worker attempt needs recovery review',
    summary: 'Execution attempt is closing with unknown acceptance.',
    severity: 'risk',
    createdAt: OTHER_TIME,
    blocking: false,
    origin: runOrigin(userId),
    source: {
      type: 'execution_attempt',
      attemptId: 'attempt_00000000-0000-7000-8000-000000000009',
      backendId: 'nanohost',
      phase: 'closing',
      disposition: 'unknown',
      workspaceId,
      threadId,
      turnId,
    },
    actions: [{ kind: 'open_thread', label: 'Open', method: 'GET' }],
  });
}

function laterDecision({ workspaceId, threadId, userId }: Fixture) {
  return attentionRow({
    id: `question:${QUESTION_ID}`,
    kind: 'question',
    workspaceId,
    threadId,
    turnId: NEXT_TURN,
    itemId: NEXT_ITEM,
    title: 'Answer the deployment question',
    summary: 'Answer the question on its pending request.',
    severity: 'needs_input',
    createdAt: OTHER_TIME,
    blocking: true,
    origin: runOrigin(userId, '2026-11-08T10:03:00.000Z'),
    source: {
      type: 'protocol_item',
      itemType: 'user-input-request',
      workspaceId,
      threadId,
      turnId: NEXT_TURN,
      itemId: NEXT_ITEM,
    },
    actions: [{ kind: 'answer_question', label: 'Answer', method: 'POST' }],
  });
}

/** Shows the notices of a Workspace that has no row yet. `publish` gives the next rows. */
async function openToasts(f: Fixture, overrides: Record<string, unknown> = {}) {
  const cache = queryOwner();
  caches.push(cache);
  let rows: readonly HumanAttentionRow[] = [];
  const api = tw8Client(f, { 'attention.list': async () => ({ items: rows }), ...overrides });
  useWorkspaceStore.setState({ currentWorkspaceId: f.workspaceId, selectionUserKey: null });
  render(
    <Harness api={api} cache={cache} entry="/artifacts">
      <ToastProvider />
      <TimelineToasts />
    </Harness>
  );
  await waitFor(() => expect(getToastSession().priming).toBe(false));
  return {
    cache,
    async publish(next: readonly HumanAttentionRow[]) {
      rows = next;
      await act(async () => {
        await cache.refetchQueries({ type: 'active' });
      });
      // The rows are read, which says nothing about the notices.
      await waitFor(() => {
        for (const row of next) expect(getToastSession().seen.has(row.id)).toBe(true);
      });
    },
  };
}

const toasts = () => screen.queryAllByRole('alertdialog');

describe('notices of the rows that need a person', () => {
  it('a visible toast closes in the shared queue when its source becomes denied', async () => {
    const f = tw8Fixture();
    let open = true;
    const feed = await openToasts(f, {
      'conversation.navigation': async () => (open ? f.navigation() : { items: [] }),
    });
    const first = f.attention('first');
    await feed.publish([first]);
    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(toasts()[0]).toHaveTextContent('Approve the report');
    open = false;
    // The independent source read changes admission; the old attention row stays cached.
    await act(async () => {
      await feed.cache.refetchQueries({ queryKey: chatKeys.navigation(f.workspaceId) });
    });
    await waitFor(() => expect(toasts()).toHaveLength(0));
  });

  it('decisions in successive polls update the visible Thread toast to the merged count', async () => {
    const f = tw8Fixture();
    const feed = await openToasts(f);
    const first = f.attention('first');
    await feed.publish([first]);
    await waitFor(() => expect(toasts()).toHaveLength(1));
    await feed.publish([first, f.attention('second')]);
    await waitFor(() => {
      expect(toasts()).toHaveLength(1);
      expect(toasts()[0]).toHaveTextContent('2 decisions need you in Launch notes');
    });
  });

  it('overflow keeps earlier hidden decisions when another Thread arrives', async () => {
    const f = tw8Fixture();
    const ids = Array.from({ length: 5 }, () => allocateEntityId('th'));
    const feed = await openToasts(f, {
      'conversation.navigation': async () => f.navigation(ids),
    });
    const rows = ids
      .slice(0, 4)
      .map((id, index) => f.attention(`request-${index}`, id, `Approve lane ${index + 1}`));
    await feed.publish(rows);
    await waitFor(() =>
      expect(
        toasts().find((toast) => toast.textContent?.includes('Open Needs you'))
      ).toHaveTextContent('+2 more')
    );
    await feed.publish([...rows, f.attention('request-4', ids[4], 'Approve lane 5')]);
    await waitFor(() => {
      expect(toasts()).toHaveLength(3);
      expect(
        toasts().find((toast) => toast.textContent?.includes('Open Needs you'))
      ).toHaveTextContent('+3 more');
    });
  });

  it('a blocking decision after an unknown outcome is counted once and does not expire', async () => {
    // P7 gives failure/unknown-outcome toasts eight seconds; blocking decisions never time out.
    // Capture only that browser timer. The positive control is the failure toast closing when
    // its captured callback runs; no wall clock or machine-speed budget is involved.
    const lifetimeCallbacks: Array<() => void> = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.stubGlobal(
      'setTimeout',
      vi.fn((callback: TimerHandler, timeout?: number, ...args: unknown[]) => {
        if (timeout === 8_000 && typeof callback === 'function') {
          lifetimeCallbacks.push(() => callback(...args));
          return {} as ReturnType<typeof setTimeout>;
        }
        return realSetTimeout(callback, timeout, ...args);
      })
    );
    const f = tw8Fixture();
    const feed = await openToasts(f);
    const outcome = unknownOutcome(f);
    await feed.publish([outcome]);
    expect(
      (await screen.findAllByText(/Worker attempt needs recovery review · Launch notes/)).length
    ).toBeGreaterThan(0);
    const decision = laterDecision(f);
    // The old recovery row can disappear after recovery; its eight-second toast is still visible.
    await feed.publish([decision]);
    await waitFor(() => {
      expect(getToastSession().visible.some((toast) => toast.objectIds.includes(decision.id))).toBe(
        true
      );
    });
    // Conversation Timeline / Notifications: an earlier outcome is not another decision.
    expect
      .soft(
        screen.queryAllByText(/2 decisions need you/),
        'One blocking decision must not count the earlier unknown outcome as another decision'
      )
      .toHaveLength(0);
    expect(
      lifetimeCallbacks.length,
      'The failure or unknown-outcome toast must arm its owned eight-second lifetime'
    ).toBeGreaterThan(0);
    await act(async () => {
      for (const close of lifetimeCallbacks.splice(0)) close();
    });
    expect(screen.queryByText(/Worker attempt needs recovery review · Launch notes/)).toBeNull();
    expect(
      screen.getAllByText(/Answer the deployment question · Launch notes/).length,
      'The blocking decision must remain visible after the failure lifetime closes'
    ).toBeGreaterThan(0);
  });

  it('a handoff-looking attention row alone is not an admitted handoff event', async () => {
    const f = tw8Fixture();
    const { workspaceId, threadId, turnId, userId } = f;
    const feed = await openToasts(f);
    // Deliberate read-boundary fault injection, NOT a producer positive or a retained handoff record.
    // Even true run-origin facts do not create the missing admitted handoff event/notification feed.
    const candidate = attentionRow({
      id: 'budget:handoff-looking',
      kind: 'agent_readiness',
      workspaceId,
      threadId,
      turnId,
      title: 'Hand off the deployment work',
      summary: 'A row label is not a published handoff event.',
      severity: 'info',
      createdAt: OTHER_TIME,
      blocking: false,
      origin: { ...runOrigin(userId), viewerCausedHandoff: true },
      source: {
        type: 'protocol_item',
        itemType: 'agent-handoff',
        workspaceId,
        threadId,
        turnId,
        itemId: NEXT_ITEM,
      },
      actions: [{ kind: 'open_thread', label: 'Open', method: 'GET' }],
    });
    await feed.publish([candidate]);
    expect(
      screen.queryAllByRole('alertdialog'),
      'An attention row alone must not manufacture the missing handoff notification'
    ).toHaveLength(0);
  });
});
