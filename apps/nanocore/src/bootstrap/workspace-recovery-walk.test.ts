import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  assertScopeAdmitted,
  computeBootReadinessSnapshot,
  computeCurrentReadiness,
  isScopeAdmitted,
} from './readiness.js';
import { recoverWorkspaces } from './workspace-recovery-walk.js';

vi.mock('../storage/workspace-target.js', () => ({
  activeWorkspaceTargets: async () => [{ dbKey: 'workspace:broken' }, { dbKey: 'workspace:whole' }],
}));

afterEach(() => vi.restoreAllMocks());

// A-FLT-68
it('holds the Workspace that cannot be recovered, names it, and recovers the others', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const dataRoot = `recovery-walk-${randomUUID()}`;
  const recovered: string[] = [];
  await recoverWorkspaces(dataRoot, 'assistant-turn-recovery', undefined, async (workspaceId) => {
    if (workspaceId === 'broken') throw new Error('The list cannot be read.');
    recovered.push(workspaceId);
  });

  expect(recovered).toEqual(['whole']);
  expect(isScopeAdmitted(dataRoot, 'workspace', 'broken')).toBe(false);
  expect(isScopeAdmitted(dataRoot, 'workspace', 'whole')).toBe(true);
  const readiness = computeCurrentReadiness({
    snapshot: computeBootReadinessSnapshot({ bootId: 'boot_walk' }),
    dataRoot,
    vaultHealth: 'available',
    llmGatewayAvailable: true,
  });
  expect(readiness.acceptingProductWork).toBe(true);
  expect(readiness.subsystems.storage).toMatchObject({
    state: 'degraded',
    reasons: [{ blocks: ['workspace:broken'] }],
  });
  expect(JSON.stringify(log.mock.calls)).toContain('assistant-turn-recovery');
});

it('ends when Core stops, and holds no Workspace for it', async () => {
  const dataRoot = `recovery-walk-${randomUUID()}`;
  const shutdown = new AbortController();
  const walk = recoverWorkspaces(dataRoot, 'assistant-turn-recovery', shutdown.signal, async () => {
    shutdown.abort(new Error('stop'));
    throw new Error('The database is closed.');
  });
  await expect(walk).rejects.toThrow('stop');
  expect(isScopeAdmitted(dataRoot, 'workspace', 'broken')).toBe(true);
});

it('holds a Workspace whose recovery step hits storage unavailability as 503 while recovering its sibling', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const dataRoot = `recovery-walk-busy-${randomUUID()}`;
  const recovered: string[] = [];
  await recoverWorkspaces(dataRoot, 'worker-turn-recovery', undefined, async (workspaceId) => {
    if (workspaceId === 'broken') throw new ControlStoreWorkerError('busy', 'not-committed');
    recovered.push(workspaceId);
  });

  expect(recovered).toEqual(['whole']);
  expect(isScopeAdmitted(dataRoot, 'workspace', 'broken')).toBe(false);
  expect(isScopeAdmitted(dataRoot, 'workspace', 'whole')).toBe(true);
  expect(() => assertScopeAdmitted(dataRoot, 'workspace', 'broken')).toThrow(
    expect.objectContaining({ code: 'operation_storage_unavailable', status: 503 })
  );
  const readiness = computeCurrentReadiness({
    snapshot: computeBootReadinessSnapshot({ bootId: 'boot_walk_busy' }),
    dataRoot,
    vaultHealth: 'available',
    llmGatewayAvailable: true,
  });
  expect(readiness.subsystems.storage).toMatchObject({
    state: 'degraded',
    reasons: [
      {
        code: 'storage.scope-unavailable',
        message: expect.stringContaining('reason=unavailable.'),
        blocks: ['workspace:broken'],
      },
    ],
  });
});
