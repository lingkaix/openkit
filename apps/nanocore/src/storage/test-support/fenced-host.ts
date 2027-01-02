import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { appendAuditEvent, prepareAuditEvent } from '../../audit-events.js';
import { FENCE_REQUEST_ACTION, hostResource } from '../../hosts/host-fence-records.js';
import { hostFenceStorageOperations } from '../../hosts/host-fence-storage.js';
import { getCoreStorageClient } from '../core-write-entry.js';
import { coreDbPath } from '../fs-layout.js';
import { CORE_CALLER } from '../storage-caller.js';
import { nanohostTarget } from '../workspace-target.js';

const { ops } = hostFenceStorageOperations;

/**
 * Prepares the request of one person to fence a Host as Core does, without the checks before it. The
 * returned function stores it at once, for a case that needs it at an exact moment.
 */
export async function prepareHostFence(
  dataRoot: string,
  hostId: string,
  userId: string = allocateEntityId('usr')
): Promise<() => string> {
  const target = nanohostTarget(dataRoot);
  const host = await getCoreStorageClient(dataRoot).read(target, ops.facts, {
    ...{ caller: CORE_CALLER, hostId },
  });
  if (!host) throw new Error(`There is no Host ${hostId}.`);
  const request = prepareAuditEvent({
    actor: { kind: 'user', id: userId },
    action: FENCE_REQUEST_ACTION,
    resource: hostResource(hostId),
    outcome: 'unknown',
    severity: 'warning',
    summary: JSON.stringify({
      ...{
        schemaVersion: 1,
        hostId,
        requested: 'a request of this test',
        hostRevision: host.hostRevision,
      },
      ends: {
        turns: 0,
        sandboxes: 0,
        threadStorages: 0,
        storagesInRemoval: 0,
        transportTokens: 0,
      },
    }),
  });
  return () => {
    const core = new Database(coreDbPath(dataRoot));
    core.pragma('busy_timeout = 5000');
    try {
      const run = (sql: string, ...values: unknown[]) => core.prepare(sql).run(...values);
      appendAuditEvent({ run } as never, request);
    } finally {
      core.close();
    }
    return request.id;
  };
}

/** Stores the request of one person to fence a Host. */
export async function requestHostFence(
  ...request: Parameters<typeof prepareHostFence>
): Promise<string> {
  return (await prepareHostFence(...request))();
}

/** Fences a Host by the decision of one person. Its outcome is not written yet, as after a loss of Core. */
export async function fenceHost(dataRoot: string, hostId: string, userId?: string): Promise<void> {
  const requestEventId = await requestHostFence(dataRoot, hostId, userId);
  await getCoreStorageClient(dataRoot).write(nanohostTarget(dataRoot), ops.decide, {
    ...{ caller: CORE_CALLER, hostId, requestEventId },
  });
}
