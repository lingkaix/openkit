import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { createBetterAuth } from '../auth/better-auth.js';
import { ensureServerBootstrapToken } from '../auth/bootstrap-token.js';
import type { Actor } from '../auth/identity.js';
import { createOperationInvocation } from '../operation-composition.js';
import type { CoreDb } from '../storage/db.js';
import { signInFixtureAccount } from './user-session.js';

/** Uses the original owner ceremony and the public grant operation on a fresh Core. */
export async function createTestOperationsAdministrator(
  coreDb: CoreDb,
  ownerUserId = allocateEntityId('usr')
) {
  const invoke = createOperationInvocation({ coreDb, mode: 'server' });
  const expiresAt = '2099-01-01T00:00:00.000Z';
  const bootstrap = ensureServerBootstrapToken(coreDb)!;
  const email = ['owner', 'example.invalid'].join('@');
  const password = randomUUID();
  const original = await invoke(
    'bootstrap.consume',
    {
      ownerUserId,
      token: bootstrap.token,
      displayName: 'Owner',
      email,
      password,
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
  const grantOperations = (tokenId: string) =>
    invoke(
      'token.set-delegation',
      { tokenId, enabled: true },
      { kind: 'public', actor: { ...actor, tokenId: original.record.tokenId } }
    );
  await grantOperations(token.tokenId);
  const signInOwner = () =>
    signInFixtureAccount(createBetterAuth(coreDb, { env: {} }), ownerUserId, email, password);
  return { token, actor, grantOperations, signInOwner };
}

/** A non-administrator MCP client with the same principal and issuer as a User-issued Token. */
export function createTestUserClient(
  coreDb: CoreDb,
  ownerUserId: string,
  expiresAt = '2099-01-01T00:00:00.000Z'
) {
  const tokenId = allocateEntityId('tok');
  return createOpenKitAccessTokenRecord(coreDb, {
    tokenId,
    ownerUserId,
    scope: 'user',
    workspaceIds: [],
    expiresAt,
    principalRef: { kind: 'integration', id: tokenId },
    issuerRef: { kind: 'user', id: ownerUserId },
  });
}
