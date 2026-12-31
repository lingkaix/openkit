import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import {
  resolveSessionDeploymentAdminTokenIdOffMain,
  writeBetterAuthOffMain,
} from '../auth/identity-storage.js';
import { commandSender } from '../catalog/catalog-operations.js';

/** Open an administrator session for direct Supply setup on an already seeded deployment. */
export async function supplyAdministrator(dataRoot: string, userId: string) {
  const adminTokenId = await resolveSessionDeploymentAdminTokenIdOffMain(dataRoot, userId);
  if (!adminTokenId) throw new Error('Supply setup requires a current administrator grant.');
  const sessionId = allocateEntityId('auth');
  const now = new Date();
  const created = await writeBetterAuthOffMain(dataRoot, {
    kind: 'session-create',
    record: {
      id: sessionId,
      userId,
      token: randomUUID(),
      createdAt: now,
      updatedAt: now,
      expiresAt: new Date(now.getTime() + 3_600_000),
    },
  });
  if (!created.ok) throw new Error('Supply setup session refused.');
  const caller = { kind: 'user', userId, isDeploymentAdministrator: true } as const;
  const sender = commandSender({
    kind: 'public',
    modelRole: null,
    caller,
    scope: { kind: 'server' },
    actor: { kind: 'session', userId, sessionId, adminTokenId },
    actorRef: { kind: 'user', id: userId },
  });
  return { caller, sender };
}
