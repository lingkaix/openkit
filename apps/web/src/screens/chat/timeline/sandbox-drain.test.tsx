import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadStream } from '../ThreadStream';
import {
  AT,
  dashboard as baseDashboard,
  client,
  Harness,
  ITEM,
  page,
  queryOwner,
  THREAD,
  TURN,
  USER,
  WS,
} from './__fixtures__/tw57fix';
import { timelineCopy } from './copy';

const NOTICE = timelineCopy.sandboxDrainNotice;
const NEXT_TURN = 'tu_00000000-0000-7000-8000-000000000099';
const WAITING = 'Waiting for you · 1 decision';

const owners: ReturnType<typeof queryOwner>[] = [];

beforeEach(() => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

afterEach(() => {
  cleanup();
  for (const cache of owners.splice(0)) cache.clear();
  vi.unstubAllGlobals();
});

function runningDashboard(
  turnId: string,
  sandboxDrain?: { readonly state: 'draining'; readonly cutoffAt: string | null }
) {
  const base = baseDashboard();
  return {
    ...base,
    turns: [{ ...base.turns[0]!, id: turnId, status: 'running' as const, startedAt: AT }],
    now: {
      turnId,
      status: 'running' as const,
      step: null,
      lastEventAt: AT,
      stepsReportedLive: true,
      ...(sandboxDrain ? { sandboxDrain } : {}),
    },
    workStatus: {
      selectedAgentId: 'agent_codex_host',
      activeTurnStatus: 'running',
      pendingApprovalCount: 0,
      pendingQuestionCount: 0,
      latestArtifact: null,
    },
    composer: { disabled: false, defaultAgentId: 'agent_codex_host' },
    itemLog: { href: '/api/app/operations/thread.timeline' },
    coverage: {
      turns: 'current-run',
      participants: 'current-run',
      artifacts: 'referenced-window',
      taskInputs: 'unavailable',
    },
    attention: { items: [], more: false, restricted: false },
    environment: {
      visibility: 'available',
      observationAvailability: 'unavailable',
      observation: null,
      model: null,
    },
    latestPlan: null,
    viewerUserId: USER,
  };
}

function pendingDashboard(sandboxDrain: {
  readonly state: 'draining';
  readonly cutoffAt: string | null;
}) {
  const base = runningDashboard(NEXT_TURN, sandboxDrain);
  return {
    ...base,
    turns: [{ ...base.turns[0]!, id: NEXT_TURN, status: 'pending' as const, startedAt: null }],
    now: {
      ...base.now,
      turnId: NEXT_TURN,
      status: 'pending' as const,
      lastEventAt: null,
    },
    workStatus: {
      ...base.workStatus,
      activeTurnStatus: 'pending',
    },
  };
}

function blockingAttention() {
  return {
    items: [
      {
        id: 'question:one',
        kind: 'question',
        workspaceId: WS,
        threadId: THREAD,
        turnId: TURN,
        itemId: ITEM,
        title: 'Choose a value',
        summary: 'Waiting',
        severity: 'needs_input',
        createdAt: AT,
        blocking: true,
        source: {
          type: 'protocol_item',
          workspaceId: WS,
          threadId: THREAD,
          turnId: TURN,
          itemId: ITEM,
          itemType: 'user-input-request',
        },
        actions: [],
      },
    ],
  };
}

function renderRun(
  currentDashboard: ReturnType<typeof runningDashboard> | ReturnType<typeof pendingDashboard>,
  attention: { items: unknown[] } = { items: [] }
) {
  const cache = queryOwner();
  owners.push(cache);
  let dashboard = currentDashboard;
  const api = client({
    'thread.timeline': async () => page('Working', 'runs'),
    'thread.dashboard': async () => dashboard,
    'attention.list': async () => attention,
  });
  render(
    <Harness api={api} cache={cache}>
      <ThreadStream workspaceId={WS} threadId={THREAD} mode="task" />
    </Harness>
  );
  return {
    cache,
    setDashboard(next: ReturnType<typeof runningDashboard> | ReturnType<typeof pendingDashboard>) {
      dashboard = next;
    },
  };
}

describe('sandbox drain notice on a run', () => {
  it('shows the closing sentence while the current run is draining, with a cutoff', async () => {
    renderRun(runningDashboard(TURN, { state: 'draining', cutoffAt: AT }));
    await screen.findByText(NOTICE);
  });

  it('shows the same sentence when the drain has no cutoff', async () => {
    renderRun(runningDashboard(TURN, { state: 'draining', cutoffAt: null }));
    await screen.findByText(NOTICE);
  });

  it('does not show the sentence when the dashboard omitted the drain field', async () => {
    renderRun(runningDashboard(TURN));
    await screen.findByText('Working');
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('takes the sentence away when the run changes', async () => {
    const { cache, setDashboard } = renderRun(
      runningDashboard(TURN, { state: 'draining', cutoffAt: AT })
    );
    await screen.findByText(NOTICE);

    setDashboard(runningDashboard(NEXT_TURN));
    await act(async () => {
      await cache.refetchQueries({ type: 'active' });
    });
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('keeps Waiting for you visible while the Sandbox is draining', async () => {
    renderRun(runningDashboard(TURN, { state: 'draining', cutoffAt: AT }), blockingAttention());
    await screen.findByText(WAITING);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('shows the closing sentence on a pending run that is already placed', async () => {
    renderRun(pendingDashboard({ state: 'draining', cutoffAt: null }));
    await screen.findByText(NOTICE);
    expect(screen.queryByText('Waiting for a free worker')).not.toBeInTheDocument();
  });
});
