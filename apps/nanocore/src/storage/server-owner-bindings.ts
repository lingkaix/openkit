import { BootConfigError } from '../config/mode.js';
import type { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { readWorkspaceLifecycleAtRoot } from './db.js';
import { ensureUserLayout, userDbPath } from './fs-layout.js';

type ControlStoreClient = ReturnType<typeof getControlStoreWorkerClient>;

/** Advisory Main lifecycle check plus pure in-memory mutation scope entry (SUP-W1-RULEB-SCOPE-1214 rev3, main-sync-io-1213). */
export function enterWorkspaceMutationGate(
  client: ControlStoreClient,
  dataRoot: string,
  workspaceId: string,
  exclusion: 'ordinary' | 'capture' = 'ordinary'
): (() => void) | null {
  if (exclusion === 'ordinary') {
    const current = readWorkspaceLifecycleAtRoot(dataRoot, workspaceId);
    if (current && current.state !== 'active') return null;
  }
  return client.enterWorkspaceMutation(dataRoot, workspaceId, exclusion);
}

/** Advisory Main lifecycle check plus pure in-memory mutation scope status (SUP-W1-RULEB-SCOPE-1214 rev3, main-sync-io-1213). */
export function isWorkspaceMutationGateClosed(
  client: ControlStoreClient,
  dataRoot: string,
  workspaceId: string,
  exclusion: 'ordinary' | 'capture' = 'ordinary'
): boolean {
  if (client.isWorkspaceMutationClosed(dataRoot, workspaceId, exclusion)) return true;
  if (exclusion !== 'ordinary') return false;
  const current = readWorkspaceLifecycleAtRoot(dataRoot, workspaceId);
  return current !== undefined && current.state !== 'active';
}

/** Only mutation paths can provision a missing User. Never retry an uncertain original OPEN. */
export async function initializeUserStorage(
  client: ControlStoreClient,
  dataRoot: string,
  userId: string
): Promise<void> {
  const result = await client.readUserSnapshot(dataRoot, userId, 'user.readiness', []);
  if (result.state === 'ready' && result.value) return;
  if (result.state === 'unavailable' && result.reason === 'unsupported')
    throw new BootConfigError(
      'migration_unsupported_user',
      'Unsupported user native Drizzle ledger identity.'
    );
  if (result.state !== 'unavailable' || result.reason !== 'missing')
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  ensureUserLayout(dataRoot, userId);
  const path = userDbPath(dataRoot, userId);
  await client.open({ database: `user:${path}`, path, create: true, initialize: 'user' });
}
