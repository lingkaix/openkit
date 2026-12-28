import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { assertScopeAdmitted } from '../bootstrap/readiness.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
import { workspaceStorageOperations } from '../storage-operations/workspace.js';

/**
 * Finds every Workspace where a person asked to refuse Channels and Core could not store it, before
 * any Channel can act. A Workspace whose records cannot be read now counts as one, because they can
 * hold such a request. An archived one is included, because it can become active while Core runs.
 * (A-COM-40)
 */
export async function blockOpenChannelRefusals(
  dataRoot: string,
  block: (workspaceId: string) => void
): Promise<void> {
  const client = getCoreStorageClient(dataRoot);
  const { ops } = workspaceStorageOperations;
  const kept = await client.read(coreTarget(dataRoot), ops.coreRegistryRead, {
    caller: CORE_CALLER,
    query: { kind: 'kept-list' },
  });
  if (kept.kind !== 'kept-list') throw new Error('The registry answered another question.');
  for (const { workspaceId, lifecycleState } of kept.records) {
    try {
      assertScopeAdmitted(dataRoot, 'workspace', workspaceId);
      const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
      try {
        if (await client.read(target, ops.openChannelRefusal, { workspaceId })) block(workspaceId);
      } finally {
        // Boot leaves non-active Workspace databases clean at rest, even after this read.
        if (lifecycleState !== 'active') await client.closeDb(target.dbKey);
      }
    } catch (error) {
      logRedactedErrorCause('channel_refusal_unknown', error, { workspaceId });
      block(workspaceId);
    }
  }
}
