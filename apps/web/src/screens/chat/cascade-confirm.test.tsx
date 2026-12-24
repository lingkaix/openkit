import type { CascadePreviewResponse } from '@openkit/app-api-schemas';
import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { CascadeImpactList } from './CascadeImpactList';

const WORKSPACE_ID = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
const THREAD_ID = 'th_00000000-0000-70a0-9cde-4561f64881c6';
const TURN_ID = 'tu_00000000-0000-7da3-a7fc-80982f9b215e';

const RUNNING_DIGEST = `sha256:${'a'.repeat(64)}`;

const RUNNING_PREVIEW: CascadePreviewResponse = {
  workspaceId: WORKSPACE_ID,
  action: 'goal.cancel',
  confirmationRequired: true,
  confirmationDigest: RUNNING_DIGEST,
  agentBlockedByDefault: true,
  affected: {
    goals: [
      {
        goalId: 'goal_1',
        threadId: THREAD_ID,
        intent: 'Ship rc7 release',
        running: true,
      },
    ],
    cards: [
      {
        cardId: 'card_1',
        goalId: 'goal_1',
        description: 'Verify web UI',
        running: true,
      },
    ],
    tasks: [
      {
        taskId: 'th_00000000-0000-70a0-9cde-4561f64881c7',
        threadId: 'th_00000000-0000-70a0-9cde-4561f64881c7',
        cardId: 'card_1',
        name: 'Run Playwright suite',
        running: true,
      },
    ],
    threads: [
      {
        threadId: THREAD_ID,
        name: 'Ship rc7 release',
        status: 'active',
        running: true,
      },
    ],
    turns: [
      {
        turnId: TURN_ID,
        threadId: THREAD_ID,
        status: 'running',
        agentId: 'codex-default',
        running: true,
      },
    ],
    workers: [
      {
        workerId: 'codex-default',
        threadId: THREAD_ID,
        turnId: TURN_ID,
        role: 'worker',
        running: true,
      },
    ],
    pendingRequests: [
      {
        requestId: 'req_1',
        threadId: THREAD_ID,
        kind: 'approval',
        label: 'Approval request',
      },
    ],
    totalAffectedCount: 7,
    runningCount: 1,
    hasRunningDescendants: true,
  },
};

describe('CascadeImpactList (#978)', () => {
  it('renders every affected object category and highlights running descendants', () => {
    render(
      <StrictMode>
        <CascadeImpactList
          action="goal.cancel"
          preview={RUNNING_PREVIEW}
          isLoading={false}
          isError={false}
        />
      </StrictMode>
    );

    expect(screen.getByText('What this will affect')).toBeInTheDocument();
    expect(screen.getByText('1 running item')).toBeInTheDocument();
    expect(screen.getAllByText('Ship rc7 release').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Verify web UI')).toBeInTheDocument();
    expect(screen.getByText('Run Playwright suite')).toBeInTheDocument();
    expect(screen.getByText('codex-default')).toBeInTheDocument();
    expect(screen.getByText('Approval request')).toBeInTheDocument();
  });

  it('shows empty guidance when nothing is affected and retry alert on error', () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <StrictMode>
        <CascadeImpactList
          action="workspace.delete"
          preview={{
            ...RUNNING_PREVIEW,
            action: 'workspace.delete',
            confirmationRequired: true,
            agentBlockedByDefault: false,
            affected: {
              goals: [],
              cards: [],
              tasks: [],
              threads: [],
              turns: [],
              workers: [],
              pendingRequests: [],
              totalAffectedCount: 0,
              runningCount: 0,
              hasRunningDescendants: false,
            },
          }}
          isLoading={false}
          isError={false}
        />
      </StrictMode>
    );

    expect(
      screen.getByText('No active work or waiting requests will be affected.')
    ).toBeInTheDocument();

    rerender(
      <StrictMode>
        <CascadeImpactList
          action="workspace.delete"
          isLoading={false}
          isError={true}
          onRetry={onRetry}
        />
      </StrictMode>
    );

    expect(screen.getByText("Couldn't load the list of affected work.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows blast radius before confirming Goal cancel and sends confirmCascadeDigest', async () => {
    const { GoalScreen } = await import('../goal/GoalScreen');
    const goalCancel = vi.fn().mockResolvedValue({
      goal: {
        goalId: 'goal_1',
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        responsibleUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
        responsibleActorContext: {
          userId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
          kind: 'session',
        },
        intent: 'Ship rc7 release',
        intentRevision: 0,
        intentHistory: [],
        proposedPlanVersionId: null,
        activePlanVersionId: null,
        disposition: 'cancelled',
        changeRevision: 2,
        consideredRevision: 0,
        createdAt: '2026-12-24T00:00:00.000Z',
        updatedAt: '2026-12-24T00:00:00.000Z',
      },
      cards: [],
      versions: [],
      tasks: [],
      requests: [],
      affected: RUNNING_PREVIEW.affected,
    });
    const cascadePreview = vi.fn().mockResolvedValue(RUNNING_PREVIEW);
    const client = {
      core: {
        health: vi.fn().mockResolvedValue({ status: 'ok' }),
        meta: vi.fn().mockResolvedValue({ version: '0.7.0' }),
      },
      health: vi.fn().mockResolvedValue({ status: 'ok' }),
      operations: {
        'work.cascade-preview': cascadePreview,
        'goal.cancel': goalCancel,
        'goal.read': vi.fn().mockResolvedValue({
          goal: {
            goalId: 'goal_1',
            workspaceId: WORKSPACE_ID,
            threadId: THREAD_ID,
            responsibleUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
            responsibleActorContext: {
              userId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
              kind: 'session',
            },
            intent: 'Ship rc7 release',
            intentRevision: 0,
            intentHistory: [],
            proposedPlanVersionId: null,
            activePlanVersionId: null,
            disposition: null,
            changeRevision: 1,
            consideredRevision: 0,
            createdAt: '2026-12-24T00:00:00.000Z',
            updatedAt: '2026-12-24T00:00:00.000Z',
          },
          cards: [],
          versions: [],
          tasks: [],
          requests: [],
        }),
        'attention.list': vi.fn().mockResolvedValue({ items: [] }),
        'thread.dashboard': vi.fn().mockResolvedValue({
          thread: {
            id: THREAD_ID,
            owner: { kind: 'workspace', workspaceId: WORKSPACE_ID },
            name: 'Ship rc7 release',
            preview: 'Ship rc7 release',
            status: 'active',
            visibility: 'workspace',
            createdAt: '2026-12-24T00:00:00.000Z',
            updatedAt: '2026-12-24T00:00:00.000Z',
          },
          turns: [],
          artifacts: [],
          pendingRequests: [],
          workStatus: { state: 'idle', activeTurnId: null, activeTurnStatus: null },
          composer: { disabled: false, defaultAgentId: null },
          itemLog: { itemCount: 0, hasMore: false },
          participants: [],
          viewerUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
        }),
        'thread.items': vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
        'thread.timeline': vi.fn().mockResolvedValue({
          runs: [],
          hasEarlier: false,
          hasLater: false,
          digest: null,
          earlierUnread: null,
        }),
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
      },
    } as unknown as CoreClient;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <StrictMode>
        <MemoryRouter initialEntries={[`/w/${WORKSPACE_ID}/t/${THREAD_ID}`]}>
          <QueryClientProvider client={queryClient}>
            <CoreClientProvider client={client}>
              <Routes>
                <Route path="/w/:workspaceId/t/:threadId" element={<GoalScreen />} />
              </Routes>
            </CoreClientProvider>
          </QueryClientProvider>
        </MemoryRouter>
      </StrictMode>
    );

    const user = userEvent.setup();
    const reasonInput = await screen.findByRole('textbox', { name: 'Goal cancellation reason' });
    await waitFor(() => expect(reasonInput).not.toBeDisabled());
    await user.type(reasonInput, 'Superseding release');
    await user.click(screen.getByRole('button', { name: 'Cancel Goal' }));

    expect(await screen.findByText('What this will affect')).toBeInTheDocument();
    expect(screen.getByText('Run Playwright suite')).toBeInTheDocument();
    expect(goalCancel).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Confirm cancel' }));

    await waitFor(() => {
      expect(goalCancel).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          goalId: 'goal_1',
          reason: 'Superseding release',
          confirmCascadeDigest: RUNNING_DIGEST,
        })
      );
    });
  });

  it('renders plain hiddenWorkNotice without leaking hidden counts when only hidden work runs (A5)', () => {
    render(
      <StrictMode>
        <CascadeImpactList
          action="workspace.archive"
          preview={{
            workspaceId: WORKSPACE_ID,
            action: 'workspace.archive',
            confirmationRequired: true,
            confirmationDigest: RUNNING_DIGEST,
            agentBlockedByDefault: true,
            affected: {
              goals: [],
              cards: [],
              tasks: [],
              threads: [],
              turns: [],
              workers: [],
              pendingRequests: [],
              totalAffectedCount: 0,
              runningCount: 0,
              hasRunningDescendants: true,
              hiddenWorkNotice: 'Other work that you cannot view will also be stopped.',
            },
          }}
          isLoading={false}
          isError={false}
        />
      </StrictMode>
    );

    expect(screen.getByText('Running work')).toBeInTheDocument();
    expect(screen.getByTestId('cascade-hidden-work-notice')).toHaveTextContent(
      'Other work that you cannot view will also be stopped.'
    );
    expect(screen.queryByText(/0 running/i)).not.toBeInTheDocument();
  });

  it('stops a non-cascading Turn immediately with no confirmation modal (N4)', async () => {
    const { ThreadScreen } = await import('./ThreadScreen');
    const turnInterrupt = vi.fn().mockResolvedValue({
      id: TURN_ID,
      threadId: THREAD_ID,
      status: 'interrupted',
    });
    const cascadePreview = vi.fn().mockResolvedValue({
      workspaceId: WORKSPACE_ID,
      action: 'turn.interrupt',
      confirmationRequired: false,
      confirmationDigest: RUNNING_DIGEST,
      agentBlockedByDefault: true,
      affected: {
        goals: [],
        cards: [],
        tasks: [],
        threads: [],
        turns: [
          {
            turnId: TURN_ID,
            threadId: THREAD_ID,
            status: 'running',
            agentId: 'codex-default',
            running: true,
          },
        ],
        workers: [
          {
            workerId: 'codex-default',
            threadId: THREAD_ID,
            turnId: TURN_ID,
            role: 'worker',
            running: true,
          },
        ],
        pendingRequests: [],
        totalAffectedCount: 2,
        runningCount: 1,
        hasRunningDescendants: true,
      },
    });
    const client = {
      core: {
        health: vi.fn().mockResolvedValue({ status: 'ok' }),
        meta: vi.fn().mockResolvedValue({ version: '0.7.0' }),
      },
      health: vi.fn().mockResolvedValue({ status: 'ok' }),
      subscribeTurnEvents: vi.fn().mockReturnValue(() => {}),
      operations: {
        'work.cascade-preview': cascadePreview,
        'turn.interrupt': turnInterrupt,
        'thread.dashboard': vi.fn().mockResolvedValue({
          thread: {
            id: THREAD_ID,
            owner: { kind: 'workspace', workspaceId: WORKSPACE_ID },
            name: 'Direct run',
            preview: 'Direct run',
            status: 'active',
            visibility: 'workspace',
            createdAt: '2026-12-24T00:00:00.000Z',
            updatedAt: '2026-12-24T00:00:00.000Z',
          },
          turns: [
            {
              id: TURN_ID,
              threadId: THREAD_ID,
              owner: { kind: 'workspace', workspaceId: WORKSPACE_ID },
              status: 'running',
              triggerActor: { kind: 'user', id: 'usr_00000000-0000-7609-aed5-db4b5c95e76c' },
              agentId: 'codex-default',
              error: null,
              startedAt: '2026-12-24T00:00:00.000Z',
              completedAt: null,
              durationMs: null,
            },
          ],
          artifacts: [],
          pendingRequests: [],
          workStatus: { state: 'running', activeTurnId: TURN_ID, activeTurnStatus: 'running' },
          composer: { disabled: false, defaultAgentId: 'codex-default' },
          itemLog: { itemCount: 0, hasMore: false },
          participants: [],
          viewerUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
        }),
        'thread.items': vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
        'thread.timeline': vi.fn().mockResolvedValue({
          runs: [],
          hasEarlier: false,
          hasLater: false,
          digest: null,
          earlierUnread: null,
        }),
        'conversation.targets': vi.fn().mockResolvedValue({ targets: [] }),
        'attention.list': vi.fn().mockResolvedValue({ items: [] }),
        'goal.read': vi
          .fn()
          .mockResolvedValue({ goal: null, cards: [], versions: [], tasks: [], requests: [] }),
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
      },
    } as unknown as CoreClient;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <StrictMode>
        <MemoryRouter initialEntries={[`/w/${WORKSPACE_ID}/t/${THREAD_ID}`]}>
          <QueryClientProvider client={queryClient}>
            <CoreClientProvider client={client}>
              <Routes>
                <Route path="/w/:workspaceId/t/:threadId" element={<ThreadScreen />} />
              </Routes>
            </CoreClientProvider>
          </QueryClientProvider>
        </MemoryRouter>
      </StrictMode>
    );

    const user = userEvent.setup();
    const stopButton = await screen.findByRole('button', { name: 'Stop run' });
    await waitFor(() => expect(cascadePreview).toHaveBeenCalled());
    await user.click(stopButton);

    await waitFor(() => {
      expect(turnInterrupt).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          turnId: TURN_ID,
        })
      );
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
