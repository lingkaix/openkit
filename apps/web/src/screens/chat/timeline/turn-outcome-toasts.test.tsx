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
import { resetToastPolicy } from './toast-policy';

const WORKSPACE_ID = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
const THREAD_A = 'th_00000000-0000-70a0-9cde-4561f64881c6';
const THREAD_B = 'th_00000000-0000-70a0-9cde-4561f64881c7';
const TURN_1 = 'tu_00000000-0000-7da3-a7fc-80982f9b215e';
const TURN_2 = 'tu_00000000-0000-7da3-a7fc-80982f9b215f';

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
  initialPath = `/w/${WORKSPACE_ID}/t/${THREAD_A}`
) {
  useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_ID });
  const subscribeWorkspaceTurnOutcomes = vi.fn().mockReturnValue(stream.iterable);
  const client = {
    core: {
      meta: vi.fn().mockResolvedValue({ version: '0.7.0' }),
      subscribeWorkspaceTurnOutcomes,
    },
    operations: {
      'workspace.list': vi.fn().mockResolvedValue({
        items: [
          {
            workspace: {
              id: WORKSPACE_ID,
              name: 'Main',
              kind: 'project',
              createdAt: '2026-12-24T00:00:00.000Z',
              updatedAt: '2026-12-24T00:00:00.000Z',
            },
            access: { role: 'owner', effectiveOperations: ['workspace.read', 'workspace.write'] },
            registryRevision: 1,
          },
        ],
      }),
      'attention.list': vi.fn().mockResolvedValue({ items: [] }),
      'thread.list': vi.fn().mockResolvedValue({ items: [] }),
    },
  } as unknown as CoreClient;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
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
    expect(toastQueue.visibleToasts[0]?.content.message).toContain('Run failed');
    expect(toastQueue.visibleToasts[0]?.content.message).toContain('Release checklist');
  });

  it('toasts completed Turns when opted in, deduplicates across tabs, and clears on 403 revocation', async () => {
    writeNotifyOnCompletion(true);
    const stream = createStreamChannel();
    mountToasts(stream, `/w/${WORKSPACE_ID}/t/${THREAD_A}`);

    // Pre-claim TURN_1 as if another tab already toasted it -> must be skipped.
    expect(claimCrossTabToast(`turn-outcome:${TURN_1}`)).toBe(true);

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
    expect(toastQueue.visibleToasts[0]?.content.message).toContain('Run finished');
    expect(toastQueue.visibleToasts[0]?.content.message).toContain('Background analysis');

    // Revoking Workspace access (403) clears visible toasts immediately.
    await act(async () => {
      stream.fail(new ApiCallError(403, 'workspace_access_denied', 'Access revoked'));
    });

    await waitFor(() => {
      expect(toastQueue.visibleToasts).toHaveLength(0);
    });
  });
});
