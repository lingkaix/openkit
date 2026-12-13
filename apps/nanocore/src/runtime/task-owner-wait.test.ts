import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceTask } from '../storage/workspace-task-native.js';
import { waitForTerminalWorkerTask } from './task-turn-wait.js';

const stopping: WorkspaceTask = {
  taskId: 'original-task',
  workspaceId: 'workspace',
  dbGeneration: 1,
  threadId: 'thread',
  agentScopeKey: 'scope',
  originalKey: 'admission',
  state: 'Stopping',
  revision: 2,
  parent: { kind: 'standalone' },
  target_terminal: 'Cancelled',
  terminalReason: 'Stop requested',
  stopObligations: null,
  cleanup_unresolved: false,
  unresolvedIds: [],
  terminalReceiptKey: null,
};
const store = { getDataRoot: () => null };

describe('Worker Task outcome', () => {
  it('waits past a Stopping Task, and resolves on K7 without a Turn event', async () => {
    let task = stopping;
    const readTaskForTurn = vi.fn(() => task);
    const received = vi.fn();
    const keepAlive = setTimeout(() => {}, 2_000);
    try {
      const waiting = waitForTerminalWorkerTask(
        store,
        'workspace',
        'original-turn',
        readTaskForTurn
      );
      void waiting.then(received);
      await Promise.resolve();
      expect(received).not.toHaveBeenCalled();
      expect(readTaskForTurn).toHaveBeenCalledWith('workspace', 'original-turn');
      task = {
        ...stopping,
        state: 'Cancelled',
        revision: 3,
        terminalReceiptKey: 'task-terminal:original-task',
      };
      await expect(waiting).resolves.toEqual({
        stopReason: 'aborted',
        diagnosticsSummary: 'Stop requested',
      });
    } finally {
      clearTimeout(keepAlive);
    }
  });

  it.each([
    [false, 'length'],
    [true, 'error'],
  ] as const)(
    'projects a length K6 receipt with cleanup_unresolved=%s as %s',
    async (unresolved, stopReason) => {
      const task: WorkspaceTask = {
        ...stopping,
        state: 'Failed',
        target_terminal: 'Failed',
        terminalReason: 'length',
        terminalReceiptKey: 'task-terminal:original-task',
        cleanup_unresolved: unresolved,
        unresolvedIds: unresolved ? ['original-participant'] : [],
      };
      await expect(
        waitForTerminalWorkerTask(store, 'workspace', 'original-turn', () => task)
      ).resolves.toEqual({
        stopReason,
        diagnosticsSummary: unresolved ? 'Task cleanup remains unresolved.' : 'length',
      });
    }
  );

  it.each([
    ['Completed', 'completed'],
    ['Failed', 'error'],
  ] as const)('maps the retained %s receipt to %s', async (state, stopReason) => {
    const readTaskForTurn = () => ({
      ...stopping,
      state,
      terminalReceiptKey: 'task-terminal:original-task',
    });
    await expect(
      waitForTerminalWorkerTask(store, 'workspace', 'original-turn', readTaskForTurn)
    ).resolves.toMatchObject({ stopReason });
  });
});
