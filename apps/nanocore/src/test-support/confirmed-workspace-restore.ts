import { expect } from 'vitest';
import { inspectWorkspaceRestoreComparison } from '../workspace/workspace-restore-evidence.js';
import { type Caller, type Core, ok } from './core-process.js';

/** Wait only on a read when storage is busy. Never resubmit the replacement here. */
export async function restorePreview(
  core: Core,
  target: { workspaceId: string; backupId: string; acceptDamagedState?: string },
  caller: Caller
) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call('workspace.backup-restore-preview', target, caller);
    if (
      reply.status === 503 &&
      reply.body.code === 'operation_storage_unavailable' &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    const { selected } = ok(reply);
    expect(selected.backup.backupId).toBe(target.backupId);
    return selected;
  }
}

/** Review the selected backup once. Keep this input unchanged for any retry. */
export async function reviewedRestore(
  core: Core,
  workspaceId: string,
  backupId: string,
  caller: Caller,
  acceptDamagedState?: string
) {
  const target = { workspaceId, backupId, ...(acceptDamagedState ? { acceptDamagedState } : {}) };
  const selected = await restorePreview(core, target, caller);
  expect(selected.canRestore, JSON.stringify(selected.blockers)).toBe(true);
  expect(selected.canonicalChoice).toMatchObject({ workspaceId, backupId });
  return { ...target, confirmedChoice: selected.canonicalChoice };
}

/** Storage cases control the swap or its faults directly, below the HTTP boundary. */
export async function reviewedStorageRestore(
  dataRoot: string,
  target: Pick<
    Parameters<typeof inspectWorkspaceRestoreComparison>[1],
    'caller' | 'actor' | 'recheck' | 'workspaceId' | 'backupId'
  >
) {
  const comparison = await inspectWorkspaceRestoreComparison(dataRoot, target);
  expect(comparison.canRestore, JSON.stringify(comparison.blockers)).toBe(true);
  expect(comparison.canonicalChoice).toMatchObject({
    workspaceId: target.workspaceId,
    backupId: target.backupId,
  });
  return { ...target, confirmedChoice: comparison.canonicalChoice! };
}
