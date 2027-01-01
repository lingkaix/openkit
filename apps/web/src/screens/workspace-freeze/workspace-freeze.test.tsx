import type { WorkspaceFreezeRefusal } from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { boardDefaults } from '../../test/goal-fixtures';
import { lookLabel, unknownOutcome } from '../../test/sent-change';
import { GoalScreen } from '../goal/GoalScreen';
import { RecoveryScreen } from '../operations/RecoveryScreen';
import { workspaceBlockerReferenceLabel } from './labels';
import { parseWorkspaceFreezeRefusal } from './parse';
import {
  inspectQuickActionHref,
  isInspectQuickAction,
  workspaceQuickActionLabel,
} from './quick-actions';
import { WorkspaceFreezeRefusalPanel } from './WorkspaceFreezeRefusalPanel';

const workspaceId = allocateEntityId('ws');
const threadId = allocateEntityId('th');
const turnId = allocateEntityId('tu');
const requestId = '0a37c5a6-6df4-4bcf-a714-09e42e4e8bd2';

const blockedRefusal: WorkspaceFreezeRefusal = {
  workspaceId,
  operation: 'archive' as const,
  retryable: false,
  blockers: [
    {
      kind: 'turn' as const,
      reason: 'active-work' as const,
      reference: { threadId, turnId },
      actions: [
        {
          operationId: 'turn.interrupt' as const,
          input: { workspaceId, threadId, turnId, requestId },
        },
      ],
    },
    {
      kind: 'unavailable' as const,
      reason: 'unavailable' as const,
      actions: [],
    },
  ],
};

const frozenRefusal: WorkspaceFreezeRefusal = {
  workspaceId,
  operation: 'capture',
  retryable: true,
  blockers: [
    {
      kind: 'snapshot',
      reason: 'frozen',
      reference: { backupId: allocateEntityId('wsbak') },
      actions: [],
    },
  ],
};

function renderPanel(refusal: WorkspaceFreezeRefusal, client: CoreClient, onRetry = vi.fn()) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}
    >
      <CoreClientProvider client={client}>
        <MemoryRouter>
          <WorkspaceFreezeRefusalPanel refusal={refusal} onRetry={onRetry} />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
}

describe('parseWorkspaceFreezeRefusal', () => {
  it('parses workspace_blocked and workspace_frozen details', () => {
    for (const code of ['workspace_blocked', 'workspace_frozen'] as const) {
      const error = new ApiCallError(409, 'private', { code, details: blockedRefusal });
      expect(parseWorkspaceFreezeRefusal(error)).toEqual(blockedRefusal);
    }
  });

  it('returns null for unrelated errors', () => {
    expect(
      parseWorkspaceFreezeRefusal(new ApiCallError(409, 'x', { code: 'conflict' }))
    ).toBeNull();
    expect(parseWorkspaceFreezeRefusal(new Error('x'))).toBeNull();
  });
});

describe('WorkspaceFreezeRefusalPanel', () => {
  it('renders blocked guidance and every safe blocker field', () => {
    const client = {
      operations: { 'turn.interrupt': vi.fn().mockResolvedValue({}) },
    } as unknown as CoreClient;
    renderPanel(blockedRefusal, client);

    expect(screen.getByLabelText('Workspace blocked')).toBeInTheDocument();
    expect(screen.getByText(/resolve the blockers below/i)).toBeInTheDocument();
    expect(screen.getByText('Turn')).toBeInTheDocument();
    expect(screen.getByText('Active work')).toBeInTheDocument();
    expect(
      screen.getByText(workspaceBlockerReferenceLabel(blockedRefusal.blockers[0]!)!)
    ).toBeInTheDocument();
    expect(screen.getByText('Unavailable obstruction')).toBeInTheDocument();
    expect(screen.queryByText(/private/i)).not.toBeInTheDocument();
  });

  it('renders frozen guidance and a retry action', async () => {
    const onRetry = vi.fn();
    renderPanel(frozenRefusal, { operations: {} } as unknown as CoreClient, onRetry);
    expect(screen.getByLabelText('Workspace temporarily frozen')).toBeInTheDocument();
    expect(screen.getByText(/backup is in progress/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry shortly' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('keeps a pending interruption with its original Turn when blockers reorder', async () => {
    let resolveInterrupt!: (value: unknown) => void;
    const pending = new Promise<unknown>((resolve) => {
      resolveInterrupt = resolve;
    });
    const interrupt = vi.fn().mockReturnValue(pending);
    const client = { operations: { 'turn.interrupt': interrupt } } as unknown as CoreClient;
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const original = blockedRefusal.blockers[0]!;
    const otherTurnId = allocateEntityId('tu');
    const other: WorkspaceFreezeRefusal['blockers'][number] = {
      kind: 'turn',
      reason: 'active-work',
      reference: { threadId, turnId: otherTurnId },
      actions: [
        {
          operationId: 'turn.interrupt',
          input: { workspaceId, threadId, turnId: otherTurnId, requestId },
        },
      ],
    };
    const panel = (blockers: WorkspaceFreezeRefusal['blockers']) => (
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <MemoryRouter>
            <WorkspaceFreezeRefusalPanel refusal={{ ...blockedRefusal, blockers }} />
          </MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );
    const { rerender, unmount } = render(panel([original, other]));
    const actionFor = (blocker: WorkspaceFreezeRefusal['blockers'][number]) => {
      const label = workspaceBlockerReferenceLabel(blocker)!;
      const row = screen
        .getAllByRole('listitem')
        .find((candidate) => within(candidate).queryByText(label));
      return within(row!).getByRole('button', { name: 'Interrupt turn' });
    };

    try {
      await userEvent.click(actionFor(original));
      await waitFor(() => {
        expect(interrupt).toHaveBeenCalledWith({
          workspaceId,
          threadId,
          turnId,
          requestId: expect.any(String),
        });
        expect(actionFor(original)).toBeDisabled();
        expect(actionFor(other)).toBeEnabled();
      });
      rerender(panel([other, original]));
      await waitFor(() => {
        expect(actionFor(original)).toBeDisabled();
        expect(actionFor(other)).toBeEnabled();
      });
      expect(interrupt).toHaveBeenCalledTimes(1);
    } finally {
      resolveInterrupt({ owner: { kind: 'workspace', workspaceId }, threadId, id: turnId });
      await waitFor(() => {
        expect(actionFor(original)).toBeEnabled();
        expect(actionFor(other)).toBeEnabled();
      });
      unmount();
      queryClient.clear();
    }
  });

  it.each(['goal.cancel', 'scheduler.cancel'] as const)(
    'holds an unanswered %s on its own page after leaving the blockers',
    async (operation) => {
      const goalId = 'goal_trail';
      const queueEntryId = 'q_queued';
      const goal = operation === 'goal.cancel';
      const blocker: WorkspaceFreezeRefusal['blockers'][number] = goal
        ? {
            kind: 'goal-task',
            reason: 'active-work',
            reference: { goalId },
            actions: [
              {
                operationId: 'goal.cancel',
                input: {
                  workspaceId,
                  threadId,
                  goalId,
                  expectedRevision: 1,
                  reason: 'Stop mapping',
                  requestId,
                },
              },
            ],
          }
        : {
            kind: 'scheduler-admission',
            reason: 'active-work',
            reference: { queueEntryId },
            actions: [{ operationId: 'scheduler.cancel', input: { workspaceId, queueEntryId } }],
          };
      const cancel = vi.fn().mockRejectedValue(new TypeError('private cancellation detail'));
      const userId = allocateEntityId('usr');
      const at = '2026-12-01T12:00:00.000Z';
      const client = {
        core: { meta: async () => ({}) },
        operations: {
          [operation]: cancel,
          'workspace.list': async () => ({
            items: [
              {
                membershipStatus: 'active',
                accessCause: 'membership',
                workspace: { id: workspaceId, name: 'Trails' },
                isOwner: true,
                membershipRevision: 1,
                ownerUserId: userId,
                registryRevision: 1,
              },
            ],
          }),
          'recovery.worker-list': async () => ({ items: [] }),
          'scheduler.list': async () => ({
            items: [
              {
                queueEntryId,
                workspaceId,
                threadId,
                turnId,
                status: 'queued',
                requestId,
                requestedAgentId: 'agent_scout',
                profileRef: 'scout/default',
                modelId: null,
                enqueuedAt: at,
                denialReason: null,
                queuePosition: 1,
              },
            ],
          }),
          'goal.read': async () => ({
            goal: {
              ...boardDefaults,
              workspaceId,
              threadId,
              goalId,
              responsibleUserId: userId,
              responsibleActorContext: { kind: 'local', userId },
              intent: 'Map the trail',
              intentRevision: 0,
              intentHistory: [
                {
                  revision: 0,
                  intent: 'Map the trail',
                  actorId: userId,
                  at,
                  commandRequestId: requestId,
                  delegation: null,
                },
              ],
              disposition: null,
              changeRevision: 1,
              consideredRevision: 1,
              createdAt: at,
              updatedAt: at,
            },
            cards: [],
            requests: [],
            tasks: [],
            board: { cardStates: {}, issues: [] },
          }),
          'caller.read': async () => ({ userId, credential: { kind: 'local', scope: null } }),
          'workspace.resources': async () => ({ agents: [] }),
          'credential.list': async () => ({ canManageServerCredentials: false, tokens: [] }),
          'thread.items': async () => ({ items: [], nextCursor: null }),
          'thread.timeline': async () => ({
            workspaceId,
            threadId,
            view: 'runs',
            runs: [],
            items: [],
            beforeCursor: null,
            afterCursor: null,
            itemWindow: null,
            anchor: null,
            catchUpAnchor: null,
            digest: { lines: [], coverage: 'complete' },
            restrictedReferences: false,
          }),
          'attention.list': async () => ({ items: [] }),
          'thread.read-state': async () => ({
            scope: 'window',
            readItemIds: [],
            unreadItemIds: [],
          }),
        },
      } as unknown as CoreClient;
      const openOwnPage = () =>
        render(
          <QueryClientProvider
            client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
          >
            <CoreClientProvider client={client}>
              <MemoryRouter
                initialEntries={[goal ? `/w/${workspaceId}/t/${threadId}` : '/recovery']}
              >
                <Routes>
                  <Route path="/w/:workspaceId/t/:threadId" element={<GoalScreen />} />
                  <Route path="/recovery" element={<RecoveryScreen />} />
                </Routes>
              </MemoryRouter>
            </CoreClientProvider>
          </QueryClientProvider>
        );
      const draft = 'Weather changed';
      if (goal) {
        const page = openOwnPage();
        await userEvent.type(await screen.findByLabelText('Goal cancellation reason'), draft);
        expect(screen.getByLabelText('Goal cancellation reason')).toHaveValue(draft);
        page.unmount();
      }
      const panel = renderPanel(
        { ...blockedRefusal, blockers: [blocker, blockedRefusal.blockers[0]!] },
        client
      );
      const name = goal ? 'Cancel goal' : 'Cancel scheduler admission';
      await userEvent.click(screen.getByRole('button', { name }));
      const sentence = goal ? unknownOutcome.cancelGoal : unknownOutcome.scheduled;
      await screen.findByText(sentence);
      expect(screen.queryByText(/private cancellation detail/)).toBeNull();
      expect(screen.queryByRole('button', { name: lookLabel })).toBeNull();
      expect(screen.getByRole('button', { name: 'Interrupt turn' })).toBeEnabled();
      expect(cancel).toHaveBeenCalledOnce();
      panel.unmount();

      openOwnPage();
      await screen.findByText(sentence);
      if (goal) {
        expect(cancel.mock.calls[0]?.[0]).toMatchObject({ reason: 'Stop mapping', goalId });
        expect(await screen.findByText('Stop mapping')).toBeVisible();
        const field = screen.getByLabelText('Goal cancellation reason');
        expect(field).toHaveValue(draft);
        expect(field).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Cancel Goal' })).toBeDisabled();
      } else {
        const scheduler = await screen.findByRole('region', { name: 'Scheduler admissions' });
        expect(await within(scheduler).findByRole('button', { name: 'Cancel' })).toBeDisabled();
      }
      expect(cancel).toHaveBeenCalledOnce();
    }
  );

  it('maps inspect quick actions to existing views and mutating actions to operations', async () => {
    const interrupt = vi.fn().mockResolvedValue({});
    const withdraw = vi.fn().mockResolvedValue({});
    const cleanupHref = inspectQuickActionHref({
      operationId: 'administration.cleanup-read',
      input: {},
    });
    expect(cleanupHref).toBe('/settings/server-operations');
    expect(isInspectQuickAction('worker.list')).toBe(true);

    const refusal: WorkspaceFreezeRefusal = {
      workspaceId,
      operation: 'delete',
      retryable: false,
      blockers: [
        {
          kind: 'pending-request' as const,
          reason: 'active-work' as const,
          reference: { threadId, pendingRequestId: 'prq_owner' },
          actions: [
            {
              operationId: 'pending-request.withdraw' as const,
              input: { workspaceId, threadId, pendingRequestId: 'prq_owner', requestId },
            },
            {
              operationId: 'administration.cleanup-read' as const,
              input: {},
            },
          ],
        },
        {
          kind: 'synchronization' as const,
          reason: 'pending-publication' as const,
          reference: { reviewId: 'rev_owner' },
          actions: [
            {
              operationId: 'sync.review-read' as const,
              input: { workspaceId, reviewId: 'rev_owner' },
            },
          ],
        },
        {
          kind: 'scheduler-admission' as const,
          reason: 'active-work' as const,
          reference: { queueEntryId: 'queue_owner' },
          actions: [
            {
              operationId: 'scheduler.cancel' as const,
              input: { workspaceId, queueEntryId: 'queue_owner' },
            },
          ],
        },
      ],
    };

    const client = {
      operations: {
        'pending-request.withdraw': withdraw,
        'scheduler.cancel': vi.fn().mockResolvedValue({}),
        'turn.interrupt': interrupt,
      },
    } as unknown as CoreClient;

    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}
      >
        <CoreClientProvider client={client}>
          <MemoryRouter>
            <WorkspaceFreezeRefusalPanel refusal={refusal} />
          </MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );

    expect(
      screen.getByRole('link', {
        name: workspaceQuickActionLabel(refusal.blockers[0]!.actions[1]!),
      })
    ).toHaveAttribute('href', '/settings/server-operations');
    expect(screen.getByRole('link', { name: 'Open workspace changes' })).toHaveAttribute(
      'href',
      '/workspace-changes'
    );

    await userEvent.click(screen.getByRole('button', { name: 'Withdraw pending request' }));
    await waitFor(() =>
      expect(withdraw).toHaveBeenCalledWith({
        workspaceId,
        threadId,
        pendingRequestId: 'prq_owner',
        requestId: expect.any(String),
      })
    );
  });
});
