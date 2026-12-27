import { describe, expect, it, vi } from 'vitest';
import { createExecutionAttentionSource } from './execution-attention.js';
import {
  listOpenWorkerAttemptsOffMain,
  type OpenWorkerAttemptSummary,
} from './execution-turn-storage-ops.js';

vi.mock('./execution-turn-storage-ops.js', () => ({ listOpenWorkerAttemptsOffMain: vi.fn() }));
vi.mock('./scheduler-storage-ops.js', () => ({
  listWorkspaceSchedulerAdmissionsOffMain: () => [],
}));
vi.mock('./worker-checkpoint-storage-ops.js', () => ({
  listWorkspaceWorkerRecoveryOffMain: () => [],
}));

describe('execution attempt recovery attention', () => {
  it('does not report a normal close that finishes while open attempts are being read', async () => {
    const workspaceId = 'workspace_1';
    const attemptId = 'attempt_1';
    const live = new Map([[attemptId, Date.now() + 60_000]]);
    const attention = createExecutionAttentionSource('data', () => new Map(live));
    vi.mocked(listOpenWorkerAttemptsOffMain).mockImplementationOnce(async () => {
      live.delete(attemptId);
      return [
        {
          workspaceId,
          attemptId,
          phase: 'closing',
          disposition: 'accepted',
        } as OpenWorkerAttemptSummary,
      ];
    });
    expect(await attention({ workspaceId, context: {} as never })).toEqual([]);
  });

  it.each([
    ['waiting for a place', 'open', 'not_accepted', null, false],
    ['ordinary placement', 'open', 'not_accepted', 'live', false],
    ['pending acceptance', 'open', 'unknown', 'live', false],
    ['expired placement', 'open', 'not_accepted', 'expired', true],
    ['expired acceptance', 'open', 'unknown', 'expired', true],
    ['expired placement before start acknowledgement', 'open', 'accepted', 'expired', true],
    ['acknowledged run within its execution limit', 'open', 'accepted', 'live', false],
    ['accepted but orphaned start', 'open', 'accepted', 'orphan', true],
    ['orphaned start', 'open', 'unknown', 'orphan', true],
    ['ordinary close', 'closing', 'accepted', 'live', false],
    ['expired close', 'closing', 'accepted', 'expired', true],
    ['unconfirmed close', 'closing', 'unknown', 'live', true],
    ['restart after the report', 'closing', 'accepted', 'orphan', true],
  ] as const)('%s', async (_, phase, disposition, limit, needsReview) => {
    const attemptId = 'attempt_1';
    const workspaceId = 'workspace_1';
    vi.mocked(listOpenWorkerAttemptsOffMain).mockResolvedValue([
      {
        workspaceId,
        attemptId,
        threadId: 'thread_1',
        turnId: 'turn_1',
        phase,
        disposition,
        terminalCause: phase === 'closing' ? 'completed' : null,
        createdAt: '2020-01-01T00:00:00.000Z',
      } as OpenWorkerAttemptSummary,
    ]);
    const deadlines = new Map<string, number | null>();
    if (limit !== 'orphan') {
      deadlines.set(
        attemptId,
        limit === null ? null : Date.now() + (limit === 'live' ? 60_000 : -1)
      );
    }
    const attention = createExecutionAttentionSource('data', () => deadlines);
    const rows = await attention({ workspaceId, context: {} as never });
    expect(rows.map((row) => row.id)).toEqual(
      needsReview ? [`execution-attempt:${attemptId}`] : []
    );
  });
});
