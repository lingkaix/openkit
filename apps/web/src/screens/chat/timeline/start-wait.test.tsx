import { ApiCallError } from '@openkit/core-client';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadStream } from '../ThreadStream';
import {
  AT,
  dashboard as baseDashboard,
  client,
  Harness,
  page,
  queryOwner,
  THREAD,
  TURN,
  USER,
  WS,
} from './__fixtures__/tw57fix';
import { lintTimelineCopy } from './copy';
import { deriveNow, nowFromThread } from './now';

const NOW = Date.parse('2026-11-08T12:02:30.000Z');
const SINCE = '2026-11-08T12:00:00.000Z';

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

function pendingTimeline() {
  return {
    ...page('Queued', 'runs'),
    runs: [
      {
        ...page('Queued', 'runs').runs[0]!,
        status: 'pending' as const,
        startedAt: null,
        narrative: [],
        statistics: {
          steps: 0,
          failedStepCount: 0,
          failedCommandCount: 0,
          filesChanged: 0,
          messages: 0,
          itemCounts: {},
          coverage: 'complete' as const,
        },
      },
    ],
  };
}

function pendingDashboard(
  startWait?: { readonly reason: string; readonly since?: string | null } | null,
  status: 'pending' | 'running' = 'pending'
) {
  const base = baseDashboard();
  return {
    ...base,
    serverTime: new Date(NOW).toISOString(),
    turns: [
      {
        ...base.turns[0]!,
        status,
        startedAt: status === 'running' ? new Date(NOW - 30_000).toISOString() : null,
      },
    ],
    now: {
      turnId: TURN,
      status,
      step: null,
      lastEventAt: status === 'running' ? new Date(NOW - 10_000).toISOString() : null,
      stepsReportedLive: null,
      ...(startWait ? { startWait } : {}),
    },
    workStatus: {
      selectedAgentId: 'agent_codex_host',
      activeTurnStatus: status,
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

describe('startWait in Now and ThreadStream', () => {
  const cases = [
    ['agent_work_paused', 'Waiting · an administrator paused agent work · 2 min'],
    ['no_host_connected', 'Waiting · no execution host is connected · 2 min'],
    ['host_places_in_use', 'Waiting for a free place to run · 2 min'],
    ['earlier_worker_ending', 'Waiting for the earlier worker to finish · 2 min'],
  ] as const;

  it('keeps shipped timeline copy free of banned words and identifiers', () => {
    expect(lintTimelineCopy()).toEqual([]);
  });

  it.each(cases)('projects %s in deriveNow with existing waiting-to-start kind', (reason, text) => {
    const model = deriveNow({
      now: NOW,
      readFailed: false,
      stopPending: false,
      blockingCount: 0,
      steps: [],
      turn: { id: TURN, status: 'pending' },
      startWait: { reason, since: SINCE },
    });
    expect(model).toEqual({ kind: 'waiting-to-start', text });
  });

  it('falls back to general waiting text on unknown reason and drops time on unreadable since', () => {
    expect(
      deriveNow({
        now: NOW,
        readFailed: false,
        stopPending: false,
        blockingCount: 0,
        steps: [],
        turn: { id: TURN, status: 'pending' },
        startWait: { reason: 'future_reason_code', since: SINCE },
      })
    ).toEqual({ kind: 'waiting-to-start', text: 'Waiting for a free worker' });

    expect(
      deriveNow({
        now: NOW,
        readFailed: false,
        stopPending: false,
        blockingCount: 0,
        steps: [],
        turn: { id: TURN, status: 'pending' },
        startWait: { reason: 'no_host_connected', since: 'not-a-time' },
      })
    ).toEqual({
      kind: 'waiting-to-start',
      text: 'Waiting · no execution host is connected',
    });

    expect(
      deriveNow({
        now: NOW,
        readFailed: false,
        stopPending: false,
        blockingCount: 0,
        steps: [],
        turn: { id: TURN, status: 'pending' },
        startWait: { reason: 'host_places_in_use' },
      })
    ).toEqual({
      kind: 'waiting-to-start',
      text: 'Waiting for a free place to run',
    });
  });

  it('lets an open step, a started answer, or a read failure win over startWait', () => {
    const step = nowFromThread({
      now: NOW,
      readFailed: false,
      stopPending: false,
      blockingCount: 0,
      turns: [{ id: TURN, status: 'pending' }],
      items: [
        {
          type: 'command-execution',
          turnId: TURN,
          status: 'in_progress',
          createdAt: new Date(NOW - 10_000).toISOString(),
          exitCode: null,
          completedAt: null,
        },
      ],
      startWait: { reason: 'host_places_in_use', since: SINCE },
    });
    expect(step.kind).toBe('step');
    expect(step.text).toBe('Running a command · 10 s');

    const startedAnswer = nowFromThread({
      now: NOW,
      readFailed: false,
      stopPending: false,
      blockingCount: 0,
      turns: [{ id: TURN, status: 'pending' }],
      items: [
        {
          type: 'assistant-message',
          turnId: TURN,
          status: 'in_progress',
          createdAt: new Date(NOW - 5_000).toISOString(),
        },
      ],
      startWait: { reason: 'host_places_in_use', since: SINCE },
    });
    expect(startedAnswer.kind).toBe('thinking');
    expect(startedAnswer.text).not.toContain('Waiting');

    const failed = nowFromThread({
      now: NOW,
      readFailed: true,
      stopPending: false,
      blockingCount: 0,
      turns: [{ id: TURN, status: 'pending' }],
      items: [],
      startWait: { reason: 'agent_work_paused', since: SINCE },
    });
    expect(failed.kind).toBe('unavailable');
    expect(failed.text).toBe('Status unavailable');
  });

  it.each(cases)(
    'shows %s on ThreadStream and clears it when the run starts',
    async (reason, expected) => {
      const cache = queryOwner();
      owners.push(cache);
      let currentDashboard = pendingDashboard({ reason, since: SINCE }, 'pending');
      const api = client({
        'thread.timeline': async () => pendingTimeline(),
        'thread.dashboard': async () => currentDashboard,
      });
      render(
        <Harness api={api} cache={cache}>
          <ThreadStream workspaceId={WS} threadId={THREAD} mode="task" />
        </Harness>
      );

      await screen.findByText(expected);

      // Wait ends -> turn runs -> old startWait text disappears.
      currentDashboard = pendingDashboard(null, 'running');
      await act(async () => {
        await cache.refetchQueries({ type: 'active' });
      });
      expect(screen.queryByText(expected)).not.toBeInTheDocument();
    }
  );

  it('shows unavailable instead of an old startWait when ThreadStream dashboard refresh fails', async () => {
    const cache = queryOwner();
    owners.push(cache);
    let failDashboard = false;
    const api = client({
      'thread.timeline': async () => pendingTimeline(),
      'thread.dashboard': async () => {
        if (failDashboard) throw new ApiCallError(503, 'Server busy');
        return pendingDashboard({ reason: 'no_host_connected', since: SINCE }, 'pending');
      },
    });
    render(
      <Harness api={api} cache={cache}>
        <ThreadStream workspaceId={WS} threadId={THREAD} mode="task" />
      </Harness>
    );

    await screen.findByText('Waiting · no execution host is connected · 2 min');

    failDashboard = true;
    await act(async () => {
      await cache.refetchQueries({ type: 'active' });
    });
    expect(
      screen.queryByText('Waiting · no execution host is connected · 2 min')
    ).not.toBeInTheDocument();
    await screen.findByText(/Status unavailable/);
    expect(AT).toBeTruthy();
  });
});
