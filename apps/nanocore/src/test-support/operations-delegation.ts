import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { ensureServerBootstrapToken } from '../auth/bootstrap-token.js';
import type { Actor } from '../auth/identity.js';
import { createOperationInvocation } from '../operation-composition.js';
import type { CoreDb } from '../storage/db.js';

/** Uses the original owner ceremony and the public grant operation on a fresh Core. */
export async function createTestOperationsAdministrator(
  coreDb: CoreDb,
  ownerUserId = allocateEntityId('usr')
) {
  const invoke = createOperationInvocation({ coreDb, mode: 'server' });
  const expiresAt = '2099-01-01T00:00:00.000Z';
  const bootstrap = ensureServerBootstrapToken(coreDb)!;
  const original = await invoke(
    'bootstrap.consume',
    {
      ownerUserId,
      token: bootstrap.token,
      displayName: 'Owner',
      email: ['owner', 'example.invalid'].join('@'),
      password: randomUUID(),
      tokenExpiresAt: expiresAt,
    },
    { kind: 'bootstrap' }
  );
  const token = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt,
  });
  const actor: Actor = {
    userId: ownerUserId,
    kind: 'token',
    tokenScope: 'server-admin',
    tokenId: token.tokenId,
  };
  await invoke(
    'token.set-delegation',
    { tokenId: token.tokenId, enabled: true },
    { kind: 'public', actor: { ...actor, tokenId: original.record.tokenId } }
  );
  return { token, actor };
}
