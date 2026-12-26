import type { AttentionListRow } from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import type { TurnOutcomeStreamEvent } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../../app/core-client';
import { writeNotifyOnCompletion } from '../../../app/notification-prefs';
import { toastQueue } from '../../../primitives/Toast';
import { useWorkspaceStore } from '../../workspace-store';
import { TimelineToasts } from './TimelineToasts';
import { claimCrossTabToast, clearCrossTabToastClaims } from './toast-broadcast';
import { getToastSession, resetToastPolicy } from './toast-policy';

function toastMessage(entry: (typeof toastQueue.visibleToasts)[number] | undefined): string {
  const content = entry?.content;
  if (!content) return '';
  return typeof content === 'string' ? content : content.message;
}

const WORKSPACE_ID = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
const OTHER_WORKSPACE_ID = 'ws_00000000-0000-7b10-9af8-12fd37a880e1';
const THREAD_A = 'th_00000000-0000-70a0-9cde-4561f64881c6';
const THREAD_B = 'th_00000000-0000-70a0-9cde-4561f64881c7';
const TURN_1 = 'tu_00000000-0000-7da3-a7fc-80982f9b215e';
const TURN_2 = 'tu_00000000-0000-7da3-a7fc-80982f9b215f';

function blockedRowFor(turnId: string, title = 'Run failed'): AttentionListRow {
  const queueEntryId = `queue-${turnId}`;
  return {
    id: `scheduler-admission:${queueEntryId}`,
    workspaceId: WORKSPACE_ID,
    kind: 'blocked_turn',
    threadId: THREAD_B,
    turnId,
    title,
    summary: 'Worker could not continue.',
    severity: 'blocked',
    blocking: false,
    createdAt: '2026-12-24T00:00:01.000Z',
    ageSeconds: 1,
    origin: {
      startedBy: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      startedAt: '2026-12-24T00:00:00.000Z',
      viewerStartedRun: true,
      viewerCausedHandoff: false,
      viewerWaitsOn: true,
    },
    source: {
      type: 'scheduler_admission',
      queueEntryId,
      status: 'denied',
      requestedAgentId: 'worker',
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_B,
      turnId,
    },
    actions: [{ kind: 'open_thread', label: 'Open', method: 'GET' }],
  };
}

function closingAttempt(disposition: 'accepted' | 'unknown'): AttentionListRow {
  const attemptId = 'attempt_00000000-0000-7000-8000-000000000009';
  return {
    ...blockedRowFor(TURN_1),
    id: `execution-attempt:${attemptId}`,
    title: 'Worker attempt needs recovery review',
    summary: `Execution attempt is closing with ${disposition} acceptance.`,
    severity: 'risk',
    source: {
      type: 'execution_attempt',
      attemptId,
      backendId: 'nanohost',
      phase: 'closing',
      disposition,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_B,
      turnId: TURN_1,
    },
  };
}

function createStreamChannel() {
  const values: TurnOutcomeStreamEvent[] = [];
  const errors: unknown[] = [];
  const waiters: Array<() => void> = [];
  let closed = false;

  const wake = () => {
    for (const resolve of waiters.splice(0)) resolve();
  };

  return {
    push(event: TurnOutcomeStreamEvent) {
      values.push(event);
      wake();
    },
    fail(error: unknown) {
      errors.push(error);
      closed = true;
      wake();
    },
    close() {
      closed = true;
      wake();
    },
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<TurnOutcomeStreamEvent>> {
            while (true) {
              const v = values.shift();
              if (v !== undefined) return { value: v, done: false };
              const e = errors.shift();
              if (e !== undefined) throw e;
              if (closed) return { value: undefined, done: true };
              await new Promise<void>((resolve) => waiters.push(resolve));
            }
          },
          async return(): Promise<IteratorResult<TurnOutcomeStreamEvent>> {
            closed = true;
            wake();
            return { value: undefined, done: true };
          },
        };
      },
    },
  };
}

function mountToasts(
  stream: ReturnType<typeof createStreamChannel>,
  initialPath = `/w/${WORKSPACE_ID}/t/${THREAD_A}`,
  options: {
    attentionRows?: () => AttentionListRow[];
  } = {}
) {
  useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_ID });
  const subscribeWorkspaceTurnOutcomes = vi.fn().mockReturnValue(stream.iterable);
  const attentionList = vi
    .fn()
    .mockImplementation(async () => ({ items: options.attentionRows?.() ?? [] }));
  const conversationNavigation = vi.fn().mockResolvedValue({
    items: [
      {
        thread: {
          id: THREAD_B,
          name: 'Release checklist',
        },
        activity: 'idle',
      },
    ],
  });
  const client = {
    core: {
      meta: vi.fn().mockResolvedValue({ version: '0.7.0' }),
      subscribeWorkspaceTurnOutcomes,
    },
    operations: {
      'workspace.list': vi.fn().mockResolvedValue({
        items: [WORKSPACE_ID, OTHER_WORKSPACE_ID].map((id) => ({
          workspace: {
            id,
            name: id === WORKSPACE_ID ? 'Main' : 'Other',
            kind: 'project',
            createdAt: '2026-12-24T00:00:00.000Z',
            updatedAt: '2026-12-24T00:00:00.000Z',
          },
          access: { role: 'owner', effectiveOperations: ['workspace.read', 'workspace.write'] },
          registryRevision: 1,
        })),
      }),
      'attention.list': attentionList,
      'conversation.navigation': conversationNavigation,
      'thread.list': vi.fn().mockResolvedValue({ items: [] }),
    },
  } as unknown as CoreClient;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    queryClient,
    attentionList,
    conversationNavigation,
    subscribeWorkspaceTurnOutcomes,
    ...render(
      <MemoryRouter initialEntries={[initialPath]}>
        <QueryClientProvider client={queryClient}>
          <CoreClientProvider client={client}>
            <TimelineToasts />
          </CoreClientProvider>
        </QueryClientProvider>
      </MemoryRouter>
    ),
  };
}

beforeEach(() => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  resetToastPolicy();
  clearCrossTabToastClaims();
  toastQueue.clear();
  writeNotifyOnCompletion(false);
});

afterEach(() => {
  vi.restoreAllMocks();
  resetToastPolicy();
  clearCrossTabToastClaims();
  toastQueue.clear();
});

describe('TimelineToasts Turn outcome stream (#644)', () => {
  it('toasts failed Turns outside the viewed Thread and suppresses completed Turns unless opted in', async () => {
    const stream = createStreamChannel();
    mountToasts(stream, `/w/${WORKSPACE_ID}/t/${THREAD_A}`);

    await waitFor(() => {
      expect(toastQueue.visibleToasts).toHaveLength(0);
    });

    // Completed turn while opted OUT -> no toast.
    await act(async () => {
      stream.push({ type: 'primed', cursor: 10 });
      stream.push({
        type: 'turn-outcome',
        cursor: 11,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_B,
        threadName: 'Release checklist',
        turnId: TURN_1,
        outcome: 'completed',
        status: 'completed',
        title: 'Run finished',
        summary: null,
        completedAt: '2026-12-24T00:00:00.000Z',
        viewerWaitsOn: true,
      });
    });
    expect(toastQueue.visibleToasts).toHaveLength(0);

    // Failed turn outside viewed thread -> toasts immediately.
    await act(async () => {
      stream.push({
        type: 'turn-outcome',
        cursor: 12,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_B,
        threadName: 'Release checklist',
        turnId: TURN_2,
        outcome: 'failed',
        status: 'failed',
        title: 'Run failed',
        summary: null,
        completedAt: '2026-12-24T00:00:01.000Z',
        viewerWaitsOn: true,
      });
    });

    await waitFor(() => {
      expect(toastQueue.visibleToasts).toHaveLength(1);
    });
    expect(toastMessage(toastQueue.visibleToasts[0])).toContain('Run failed');
    expect(toastMessage(toastQueue.visibleToasts[0])).toContain('Release checklist');
  });

  it('toasts completed Turns when opted in, deduplicates across tabs, and clears on 403 revocation', async () => {
    writeNotifyOnCompletion(true);
    const stream = createStreamChannel();
    mountToasts(stream, `/w/${WORKSPACE_ID}/t/${THREAD_A}`);

    // Pre-claim TURN_1 as if another tab already toasted it -> must be skipped.
    expect(claimCrossTabToast(`turn-completion:${TURN_1}`)).toBe(true);

    await act(async () => {
      stream.push({ type: 'primed', cursor: 20 });
      stream.push({
        type: 'turn-outcome',
        cursor: 21,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_B,
        threadName: 'Already claimed elsewhere',
        turnId: TURN_1,
        outcome: 'completed',
        status: 'completed',
        title: 'Run finished',
        summary: null,
        completedAt: '2026-12-24T00:00:00.000Z',
        viewerWaitsOn: true,
      });
    });
    expect(toastQueue.visibleToasts).toHaveLength(0);

    // Unclaimed completed Turn while opted IN -> toasts once.
    await act(async () => {
      stream.push({
        type: 'turn-outcome',
        cursor: 22,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_B,
        threadName: 'Background analysis',
        turnId: TURN_2,
        outcome: 'completed',
        status: 'completed',
        title: 'Run finished',
        summary: null,
        completedAt: '2026-12-24T00:00:02.000Z',
        viewerWaitsOn: true,
      });
    });

    await waitFor(() => {
      expect(toastQueue.visibleToasts).toHaveLength(1);
    });
    expect(toastMessage(toastQueue.visibleToasts[0])).toContain('Run finished');
    expect(toastMessage(toastQueue.visibleToasts[0])).toContain('Background analysis');

    // Revoking Workspace access (403) clears visible toasts immediately.
    await act(async () => {
      stream.fail(new ApiCallError(403, 'Access revoked', { code: 'workspace_access_denied' }));
    });

    await waitFor(() => {
      expect(toastQueue.visibleToasts).toHaveLength(0);
    });
  });

  it.each([
    { disposition: 'accepted', outcome: 'failed', notify: false, retain: true },
    { disposition: 'accepted', outcome: 'failed', notify: false, retain: false },
    { disposition: 'accepted', outcome: 'completed', notify: false, retain: true },
    { disposition: 'accepted', outcome: 'completed', notify: true, retain: true },
    { disposition: 'unknown', outcome: 'failed', notify: false, retain: true },
  ] as const)(
    'leaves the outcome to the stream after a closing attempt: $disposition, $outcome, notify=$notify, row retained=$retain',
    async ({ disposition, outcome, notify, retain }) => {
      writeNotifyOnCompletion(notify);
      const stream = createStreamChannel();
      let rows: AttentionListRow[] = [];
      const mounted = mountToasts(stream, undefined, { attentionRows: () => rows });
      await waitFor(() => expect(getToastSession().priming).toBe(false));
      await act(async () => {
        stream.push({ type: 'primed', cursor: 30 });
      });
      const attempt = closingAttempt(disposition);
      const id = attempt.id;
      rows = [attempt];
      await act(async () => {
        await mounted.queryClient.invalidateQueries();
      });
      await waitFor(() => expect(getToastSession().seen.has(id)).toBe(true));
      const recovery =
        disposition === 'unknown'
          ? [expect.stringContaining('Worker attempt needs recovery review · Release checklist')]
          : [];
      expect.soft(toastQueue.visibleToasts.map(toastMessage)).toEqual(recovery);
      if (!retain) {
        rows = [];
        await act(async () => {
          await mounted.queryClient.invalidateQueries();
        });
      }
      const title = outcome === 'failed' ? 'Run failed' : 'Run finished';
      await act(async () => {
        stream.push({
          type: 'turn-outcome',
          cursor: 31,
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_B,
          threadName: 'Release checklist',
          turnId: TURN_1,
          outcome,
          status: outcome,
          title,
          summary: null,
          completedAt: '2026-12-24T00:00:02.000Z',
          viewerWaitsOn: true,
        });
      });
      const expected =
        outcome === 'failed' || notify
          ? [expect.stringContaining(`${title} · Release checklist`)]
          : [];
      expect(toastQueue.visibleToasts.map(toastMessage)).toEqual(expect.arrayContaining(expected));
      expect(toastQueue.visibleToasts).toHaveLength(recovery.length + expected.length);
    }
  );

  it('notifies once when acceptance becomes unknown on the same closing attempt', async () => {
    let rows = [closingAttempt('accepted')];
    const mounted = mountToasts(createStreamChannel(), undefined, { attentionRows: () => rows });
    await waitFor(() => expect(getToastSession().seen.has(rows[0]!.id)).toBe(true));
    expect(toastQueue.visibleToasts).toHaveLength(0);
    rows = [closingAttempt('unknown')];
    await act(async () => {
      await mounted.queryClient.invalidateQueries();
    });
    await waitFor(() =>
      expect(toastMessage(toastQueue.visibleToasts[0])).toContain(
        'Worker attempt needs recovery review'
      )
    );
    await act(async () => {
      await mounted.queryClient.invalidateQueries();
    });
    expect(toastQueue.visibleToasts).toHaveLength(1);
  });

  it.each([
    ['recovery', closingAttempt('unknown')],
    ['failure', blockedRowFor(TURN_1)],
  ] as const)(
    'removes a visible %s notice on navigation denial with the row retained',
    async (_, row) => {
      let rows: AttentionListRow[] = [];
      const mounted = mountToasts(createStreamChannel(), undefined, { attentionRows: () => rows });
      await waitFor(() => expect(getToastSession().priming).toBe(false));
      rows = [row];
      await act(async () => {
        await mounted.queryClient.invalidateQueries();
      });
      await waitFor(() =>
        expect(toastMessage(toastQueue.visibleToasts[0])).toContain(
          `${row.title} · Release checklist`
        )
      );
      mounted.conversationNavigation.mockRejectedValue(new ApiCallError(403, 'denied'));
      await act(async () => {
        await mounted.queryClient.invalidateQueries();
      });
      await waitFor(() => expect(toastQueue.visibleToasts).toHaveLength(0));
    }
  );

  it('deduplicates one failed Turn across stream and attention.list in BOTH arrival orders and honors viewerWaitsOn', async () => {
    const agentFailure = (
      turnId: string,
      opts: { viewerStartedRun: boolean; viewerWaitsOn: boolean }
    ): AttentionListRow => ({
      ...blockedRowFor(turnId),
      origin: {
        startedBy: {
          kind: 'agent',
          id: 'goal-coordinator',
          responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
        },
        startedAt: '2026-12-24T00:00:00.000Z',
        viewerStartedRun: opts.viewerStartedRun,
        viewerCausedHandoff: false,
        viewerWaitsOn: opts.viewerWaitsOn,
      },
    });

    // Order A: stream event arrives FIRST, then attention.list returns blocked_turn for the SAME Turn.
    let currentAttention: AttentionListRow[] = [];
    const streamA = createStreamChannel();
    const mountedA = mountToasts(streamA, `/w/${WORKSPACE_ID}/t/${THREAD_A}`, {
      attentionRows: () => currentAttention,
    });
    await waitFor(() => {
      expect(mountedA.attentionList).toHaveBeenCalled();
    });

    await act(async () => {
      streamA.push({ type: 'primed', cursor: 30 });
      streamA.push({
        type: 'turn-outcome',
        cursor: 31,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_B,
        threadName: 'Release checklist',
        turnId: TURN_1,
        outcome: 'failed',
        status: 'failed',
        title: 'Run failed',
        summary: null,
        completedAt: '2026-12-24T00:00:01.000Z',
        viewerWaitsOn: true,
      });
    });
    await waitFor(() => {
      expect(toastQueue.visibleToasts).toHaveLength(1);
    });
    const firstToastMessage = toastMessage(toastQueue.visibleToasts[0]);
    expect(firstToastMessage).toContain('Run failed');

    // Dismiss the stream toast and advance past the 2-minute merge window; when attention.list
    // later delivers blocked_turn for TURN_1, it MUST NOT toast a second time (B-3 Order A).
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 180_000);
    await act(async () => {
      toastQueue.clear();
    });
    currentAttention = [agentFailure(TURN_1, { viewerStartedRun: true, viewerWaitsOn: true })];
    await act(async () => {
      await mountedA.queryClient.invalidateQueries();
    });
    await waitFor(() => {
      expect(mountedA.attentionList.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    expect(toastQueue.visibleToasts).toHaveLength(0);
    nowSpy.mockRestore();
    mountedA.unmount();

    // Reset state for Order B.
    resetToastPolicy();
    clearCrossTabToastClaims();
    toastQueue.clear();

    // Order B: attention.list returns blocked_turn FIRST (with viewerWaitsOn: true even though
    // viewerStartedRun: false — N5), then stream delivers the failed outcome for the SAME Turn
    // even after dismissal and past the merge window -> MUST NOT toast a second time (B-3 Order B).
    currentAttention = [];
    const streamB = createStreamChannel();
    const mountedB = mountToasts(streamB, `/w/${WORKSPACE_ID}/t/${THREAD_A}`, {
      attentionRows: () => currentAttention,
    });
    await waitFor(() => {
      expect(mountedB.attentionList).toHaveBeenCalled();
    });

    // Deliver attention row AFTER initial priming.
    currentAttention = [agentFailure(TURN_2, { viewerStartedRun: false, viewerWaitsOn: true })];
    await act(async () => {
      await mountedB.queryClient.invalidateQueries();
    });
    await waitFor(() => {
      expect(toastQueue.visibleToasts).toHaveLength(1);
    });
    expect(toastMessage(toastQueue.visibleToasts[0])).toContain('Run failed');

    // Dismiss and advance past merge window, then stream delivers TURN_2 -> MUST NOT toast again.
    const nowSpyB = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 180_000);
    await act(async () => {
      toastQueue.clear();
      streamB.push({ type: 'primed', cursor: 40 });
      streamB.push({
        type: 'turn-outcome',
        cursor: 41,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_B,
        threadName: 'Release checklist',
        turnId: TURN_2,
        outcome: 'failed',
        status: 'failed',
        title: 'Run failed',
        summary: null,
        completedAt: '2026-12-24T00:00:02.000Z',
        viewerWaitsOn: true,
      });
    });
    expect(toastQueue.visibleToasts).toHaveLength(0);
    nowSpyB.mockRestore();
    mountedB.unmount();
  });

  it('shows exactly one toast on return when a failure arrives while unfocused or behind a dialog, in both arrival orders', async () => {
    // Case 1: Unfocused -> stream arrives first -> attention row arrives -> window regains focus.
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    let currentAttention: AttentionListRow[] = [];
    const streamA = createStreamChannel();
    const mountedA = mountToasts(streamA, `/w/${WORKSPACE_ID}/t/${THREAD_A}`, {
      attentionRows: () => currentAttention,
    });
    await waitFor(() => expect(mountedA.attentionList).toHaveBeenCalled());

    // Lose focus.
    hasFocusSpy.mockReturnValue(false);
    await act(async () => {
      window.dispatchEvent(new Event('blur'));
    });

    // Stream delivers failed TURN_1 while unfocused.
    await act(async () => {
      streamA.push({ type: 'primed', cursor: 50 });
      streamA.push({
        type: 'turn-outcome',
        cursor: 51,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_B,
        threadName: 'Release checklist',
        turnId: TURN_1,
        outcome: 'failed',
        status: 'failed',
        title: 'Run failed',
        summary: null,
        completedAt: '2026-12-24T00:00:01.000Z',
        viewerWaitsOn: true,
      });
    });
    expect(toastQueue.visibleToasts).toHaveLength(0);

    // 5-second attention refresh delivers blocked:TURN_1 while STILL unfocused.
    currentAttention = [blockedRowFor(TURN_1)];
    await act(async () => {
      await mountedA.queryClient.invalidateQueries();
    });
    await waitFor(() => expect(mountedA.attentionList.mock.calls.length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(mountedA.conversationNavigation).toHaveBeenCalled());
    // Let the unfocused effect run with the loaded attention row + audience before returning.
    await act(async () => {
      await Promise.resolve();
    });
    expect(toastQueue.visibleToasts).toHaveLength(0);

    // Person returns (window regains focus) -> MUST show exactly 1 toast.
    hasFocusSpy.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(toastQueue.visibleToasts).toHaveLength(1));
    expect(toastMessage(toastQueue.visibleToasts[0])).toContain('Run failed');
    mountedA.unmount();

    // Case 2: Dialog open -> stream arrives first -> attention row arrives -> dialog closes.
    resetToastPolicy();
    clearCrossTabToastClaims();
    toastQueue.clear();
    currentAttention = [];
    const streamB = createStreamChannel();
    const mountedB = mountToasts(streamB, `/w/${WORKSPACE_ID}/t/${THREAD_A}`, {
      attentionRows: () => currentAttention,
    });
    await waitFor(() => expect(mountedB.attentionList).toHaveBeenCalled());

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    await act(async () => {
      document.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });

    await act(async () => {
      streamB.push({ type: 'primed', cursor: 60 });
      streamB.push({
        type: 'turn-outcome',
        cursor: 61,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_B,
        threadName: 'Release checklist',
        turnId: TURN_2,
        outcome: 'failed',
        status: 'failed',
        title: 'Run failed',
        summary: null,
        completedAt: '2026-12-24T00:00:02.000Z',
        viewerWaitsOn: true,
      });
    });
    expect(toastQueue.visibleToasts).toHaveLength(0);

    currentAttention = [blockedRowFor(TURN_2)];
    await act(async () => {
      await mountedB.queryClient.invalidateQueries();
    });
    await waitFor(() => expect(mountedB.attentionList.mock.calls.length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(mountedB.conversationNavigation).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    expect(toastQueue.visibleToasts).toHaveLength(0);

    dialog.remove();
    await act(async () => {
      document.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    await waitFor(() => expect(toastQueue.visibleToasts).toHaveLength(1));
    expect(toastMessage(toastQueue.visibleToasts[0])).toContain('Run failed');
    mountedB.unmount();

    // Case 3: Reverse order while unfocused -> attention row arrives first -> stream arrives -> focus returns -> 1 toast.
    resetToastPolicy();
    clearCrossTabToastClaims();
    toastQueue.clear();
    currentAttention = [];
    const streamC = createStreamChannel();
    const mountedC = mountToasts(streamC, `/w/${WORKSPACE_ID}/t/${THREAD_A}`, {
      attentionRows: () => currentAttention,
    });
    await waitFor(() => expect(mountedC.attentionList).toHaveBeenCalled());

    hasFocusSpy.mockReturnValue(false);
    await act(async () => {
      window.dispatchEvent(new Event('blur'));
    });

    currentAttention = [blockedRowFor(TURN_1)];
    await act(async () => {
      await mountedC.queryClient.invalidateQueries();
    });
    await waitFor(() => expect(mountedC.attentionList.mock.calls.length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(mountedC.conversationNavigation).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    expect(toastQueue.visibleToasts).toHaveLength(0);

    await act(async () => {
      streamC.push({ type: 'primed', cursor: 65 });
      streamC.push({
        type: 'turn-outcome',
        cursor: 66,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_B,
        threadName: 'Release checklist',
        turnId: TURN_1,
        outcome: 'failed',
        status: 'failed',
        title: 'Run failed',
        summary: null,
        completedAt: '2026-12-24T00:00:03.000Z',
        viewerWaitsOn: true,
      });
    });
    expect(toastQueue.visibleToasts).toHaveLength(0);

    hasFocusSpy.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(toastQueue.visibleToasts).toHaveLength(1));
    expect(toastMessage(toastQueue.visibleToasts[0])).toContain('Run failed');
    mountedC.unmount();
  });

  const show = (visibilityState: 'visible' | 'hidden') =>
    act(async () => {
      Object.defineProperty(document, 'visibilityState', {
        value: visibilityState,
        configurable: true,
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });

  it('gives its connection back while the tab is hidden, and tells what it missed when it is shown again', async () => {
    const before = createStreamChannel();
    const after = createStreamChannel();
    const { subscribeWorkspaceTurnOutcomes } = mountToasts(before);
    await waitFor(() => expect(subscribeWorkspaceTurnOutcomes).toHaveBeenCalledTimes(1));
    await act(async () => before.push({ type: 'primed', cursor: 10 }));

    await show('hidden');
    expect(subscribeWorkspaceTurnOutcomes.mock.calls[0]?.[0].signal.aborted).toBe(true);
    expect(subscribeWorkspaceTurnOutcomes).toHaveBeenCalledTimes(1);

    subscribeWorkspaceTurnOutcomes.mockReturnValue(after.iterable);
    await show('visible');
    expect(subscribeWorkspaceTurnOutcomes).toHaveBeenCalledTimes(2);
    expect(subscribeWorkspaceTurnOutcomes.mock.calls[1]?.[0]).toMatchObject({ since: 10 });
    await act(async () =>
      after.push({
        type: 'turn-outcome',
        cursor: 11,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_B,
        threadName: 'Release checklist',
        turnId: TURN_1,
        outcome: 'failed',
        status: 'failed',
        title: 'Run failed',
        summary: null,
        completedAt: '2026-12-24T00:00:00.000Z',
        viewerWaitsOn: true,
      })
    );
    await waitFor(() => expect(toastQueue.visibleToasts).toHaveLength(1));
  });

  it('reads another Workspace from its own start, not from the position in the one before', async () => {
    const before = createStreamChannel();
    const after = createStreamChannel();
    const { subscribeWorkspaceTurnOutcomes } = mountToasts(before);
    await waitFor(() => expect(subscribeWorkspaceTurnOutcomes).toHaveBeenCalledTimes(1));
    await act(async () => before.push({ type: 'primed', cursor: 10 }));

    subscribeWorkspaceTurnOutcomes.mockReturnValue(after.iterable);
    await act(async () => useWorkspaceStore.setState({ currentWorkspaceId: OTHER_WORKSPACE_ID }));
    await waitFor(() => expect(subscribeWorkspaceTurnOutcomes).toHaveBeenCalledTimes(2));
    const next = subscribeWorkspaceTurnOutcomes.mock.calls[1]?.[0];
    expect(next.workspaceId).toBe(OTHER_WORKSPACE_ID);
    expect(next.since).toBeUndefined();
  });

  it('enforces one cross-tab claim per failed Turn across both attention and stream, claiming only when a tab can show it', async () => {
    // Probe 1: Another tab already claimed TURN_1 -> neither stream nor attention toasts here.
    expect(claimCrossTabToast(`turn-failure:${TURN_1}`)).toBe(true);
    let currentAttention: AttentionListRow[] = [];
    const stream1 = createStreamChannel();
    const mounted1 = mountToasts(stream1, `/w/${WORKSPACE_ID}/t/${THREAD_A}`, {
      attentionRows: () => currentAttention,
    });
    await waitFor(() => expect(mounted1.attentionList).toHaveBeenCalled());

    await act(async () => {
      stream1.push({ type: 'primed', cursor: 70 });
      stream1.push({
        type: 'turn-outcome',
        cursor: 71,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_B,
        threadName: 'Release checklist',
        turnId: TURN_1,
        outcome: 'failed',
        status: 'failed',
        title: 'Run failed',
        summary: null,
        completedAt: '2026-12-24T00:00:01.000Z',
        viewerWaitsOn: true,
      });
    });
    currentAttention = [blockedRowFor(TURN_1)];
    await act(async () => {
      await mounted1.queryClient.invalidateQueries();
    });
    await waitFor(() => expect(mounted1.attentionList.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(toastQueue.visibleToasts).toHaveLength(0);

    // Probe 2: Attention row toasts TURN_2 here -> records cross-tab claim so another tab cannot claim TURN_2.
    currentAttention = [blockedRowFor(TURN_1), blockedRowFor(TURN_2)];
    await act(async () => {
      await mounted1.queryClient.invalidateQueries();
    });
    await waitFor(() => expect(toastQueue.visibleToasts).toHaveLength(1));
    expect(claimCrossTabToast(`turn-failure:${TURN_2}`)).toBe(false);
    mounted1.unmount();

    // Probe 3: Unfocused tab receives stream failure -> must NOT claim cross-tab while unfocused,
    // so the focused tab can still claim it; when the unfocused tab regains focus, it stays silent.
    resetToastPolicy();
    clearCrossTabToastClaims();
    toastQueue.clear();
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const stream3 = createStreamChannel();
    const mounted3 = mountToasts(stream3, `/w/${WORKSPACE_ID}/t/${THREAD_A}`, {
      attentionRows: () => [],
    });
    await waitFor(() => expect(mounted3.attentionList).toHaveBeenCalled());

    await act(async () => {
      stream3.push({ type: 'primed', cursor: 80 });
      stream3.push({
        type: 'turn-outcome',
        cursor: 81,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_B,
        threadName: 'Release checklist',
        turnId: TURN_1,
        outcome: 'failed',
        status: 'failed',
        title: 'Run failed',
        summary: null,
        completedAt: '2026-12-24T00:00:01.000Z',
        viewerWaitsOn: true,
      });
    });
    expect(toastQueue.visibleToasts).toHaveLength(0);

    // Focused second tab can still claim TURN_1 because unfocused Tab 1 did not steal it.
    expect(claimCrossTabToast(`turn-failure:${TURN_1}`)).toBe(true);

    // When Tab 1 regains focus, TURN_1 is already claimed by Tab 2 -> stays silent.
    hasFocusSpy.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(toastQueue.visibleToasts).toHaveLength(0);
    mounted3.unmount();
  });

  it('does not swallow a live failure present in the first attention read and does not toast pre-existing failures when a stream event arrives first', async () => {
    // (a) Live stream failure TURN_1 arrives alongside a first attention read that already holds
    // both live TURN_1 and pre-existing TURN_2 -> TURN_1 MUST toast once, pre-existing TURN_2 stays silent.
    let resolveFirstAttention!: (rows: AttentionListRow[]) => void;
    const firstAttentionPromise = new Promise<AttentionListRow[]>((resolve) => {
      resolveFirstAttention = resolve;
    });
    const streamA = createStreamChannel();
    const mountedA = mountToasts(streamA, `/w/${WORKSPACE_ID}/t/${THREAD_A}`, {
      attentionRows: () => {
        throw new Error('replaced below');
      },
    });
    mountedA.attentionList.mockReset();
    mountedA.attentionList.mockImplementation(async () => ({ items: await firstAttentionPromise }));
    await act(async () => {
      await mountedA.queryClient.resetQueries();
    });

    // Stream delivers live TURN_1 BEFORE first attention read resolves (also tests N8-B1(b)!).
    await act(async () => {
      streamA.push({ type: 'primed', cursor: 90 });
      streamA.push({
        type: 'turn-outcome',
        cursor: 91,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_B,
        threadName: 'Release checklist',
        turnId: TURN_1,
        outcome: 'failed',
        status: 'failed',
        title: 'Live failure',
        summary: null,
        completedAt: '2026-12-24T00:00:01.000Z',
        viewerWaitsOn: true,
      });
    });
    await waitFor(() => expect(toastQueue.visibleToasts).toHaveLength(1));
    expect(toastMessage(toastQueue.visibleToasts[0])).toContain('Live failure');

    // Now the first attention.list read resolves with BOTH live TURN_1 and old pre-existing TURN_2.
    // Pre-existing TURN_2 MUST be primed (silent), leaving exactly 1 toast!
    await act(async () => {
      resolveFirstAttention([
        blockedRowFor(TURN_1, 'Live failure'),
        blockedRowFor(TURN_2, 'Old pre-existing failure'),
      ]);
      await firstAttentionPromise;
    });
    await waitFor(() => expect(mountedA.attentionList).toHaveBeenCalled());
    expect(toastQueue.visibleToasts).toHaveLength(1);
    expect(toastMessage(toastQueue.visibleToasts[0])).toContain('Live failure');
    mountedA.unmount();

    // (a2) First attention read arrives WITH live TURN_1 and old TURN_2 in the same render as stream TURN_1.
    resetToastPolicy();
    clearCrossTabToastClaims();
    toastQueue.clear();
    const streamB = createStreamChannel();
    const mountedB = mountToasts(streamB, `/w/${WORKSPACE_ID}/t/${THREAD_A}`, {
      attentionRows: () => [
        blockedRowFor(TURN_1, 'Live failure'),
        blockedRowFor(TURN_2, 'Old pre-existing failure'),
      ],
    });
    await act(async () => {
      streamB.push({ type: 'primed', cursor: 95 });
      streamB.push({
        type: 'turn-outcome',
        cursor: 96,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_B,
        threadName: 'Release checklist',
        turnId: TURN_1,
        outcome: 'failed',
        status: 'failed',
        title: 'Live failure',
        summary: null,
        completedAt: '2026-12-24T00:00:01.000Z',
        viewerWaitsOn: true,
      });
    });
    await waitFor(() => expect(mountedB.attentionList).toHaveBeenCalled());
    await waitFor(() => expect(toastQueue.visibleToasts).toHaveLength(1));
    expect(toastMessage(toastQueue.visibleToasts[0])).toContain('Live failure');
    mountedB.unmount();

    // (a3) First attention read resolves BEFORE stream delivers live TURN_1 (alongside old TURN_2).
    // Old TURN_2 stays silent; live TURN_1 still toasts once when the stream frame arrives.
    resetToastPolicy();
    clearCrossTabToastClaims();
    toastQueue.clear();
    const streamC = createStreamChannel();
    const mountedC = mountToasts(streamC, `/w/${WORKSPACE_ID}/t/${THREAD_A}`, {
      attentionRows: () => [
        blockedRowFor(TURN_1, 'Live failure'),
        blockedRowFor(TURN_2, 'Old pre-existing failure'),
      ],
    });
    await waitFor(() => expect(mountedC.attentionList).toHaveBeenCalled());
    await waitFor(() => expect(mountedC.conversationNavigation).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    expect(toastQueue.visibleToasts).toHaveLength(0);

    await act(async () => {
      streamC.push({ type: 'primed', cursor: 97 });
      streamC.push({
        type: 'turn-outcome',
        cursor: 98,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_B,
        threadName: 'Release checklist',
        turnId: TURN_1,
        outcome: 'failed',
        status: 'failed',
        title: 'Live failure',
        summary: null,
        completedAt: '2026-12-24T00:00:02.000Z',
        viewerWaitsOn: true,
      });
    });
    await waitFor(() => expect(toastQueue.visibleToasts).toHaveLength(1));
    expect(toastMessage(toastQueue.visibleToasts[0])).toContain('Live failure');
    mountedC.unmount();
  });
});
