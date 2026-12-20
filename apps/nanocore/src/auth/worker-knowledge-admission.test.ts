import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ActorRef } from '@openkit/protocol';
import { expect, it } from 'vitest';
import { FsStore } from '../lib/store.js';
import { canReadServerKnowledge } from '../retrieval-knowledge-adapter.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import { createPlacementTestAccount } from '../test-support/workspace-membership-location.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from './access-token-store.js';
import { admittedServerKnowledgeActor } from './operation-authorizer.js';

// A-POL-74, A-POL-77, A-POL-79 and A-POL-80. Only the original credential can supply Server eligibility.
it('keeps Worker Knowledge reads bound to the admitted client and its current administrator credential', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'worker-knowledge-'));
  const coreDb = createTestCoreDb(dataRoot);
  try {
    const store = new FsStore({ dataRoot });
    const userId = ensureLocalUser(coreDb);
    const otherUserId = createPlacementTestAccount(coreDb).userId;
    const issue = () =>
      createOpenKitAccessTokenRecord(coreDb, {
        scope: 'server-admin',
        workspaceIds: [],
        ownerUserId: userId,
        expiresAt: '2099-01-01T00:00:00Z',
      }).tokenId;
    const original = issue();
    const sibling = issue();
    const client = (id: string) => ({
      kind: 'integration' as const,
      id,
      responsibleUserId: userId,
    });
    const admitted = (id: string) => ({
      triggerActor: client(id),
      credentialRef: { kind: 'token' as const, id },
      serverAdminTokenId: id,
    });
    type Admission = Parameters<typeof admittedServerKnowledgeActor>[0];
    const canRead = (admission: Admission, actor: ActorRef = client(original)) =>
      canReadServerKnowledge({
        access: {
          store,
          coreDb,
          actor,
          serverKnowledgeActor: admittedServerKnowledgeActor(admission, actor),
        },
      });
    const first = admitted(original);
    expect(canRead(first)).toBe(true);
    expect(canRead(null)).toBe(false);
    expect(canRead({ ...first, serverAdminTokenId: null })).toBe(false);
    expect(canRead({ ...first, credentialRef: null })).toBe(false);
    expect(canRead({ ...first, credentialRef: { kind: 'token', id: sibling } })).toBe(false);
    expect(canRead({ ...first, serverAdminTokenId: sibling })).toBe(false);
    expect(canRead(first, client(sibling))).toBe(false);
    const wrongOwner = { ...first.triggerActor, responsibleUserId: otherUserId };
    expect(canRead({ ...first, triggerActor: wrongOwner }, wrongOwner)).toBe(false);
    expect(revokeOpenKitAccessTokenRecord(coreDb, original)?.status).toBe('revoked');
    expect(canRead(first)).toBe(false);
    expect(canRead(admitted(sibling), client(sibling))).toBe(true);
  } finally {
    await disposeTestStore(dataRoot, coreDb);
  }
});
