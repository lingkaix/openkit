import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import { createOpenKitAccessTokenSecret } from '../auth/nanohost-transport-token.js';
import {
  enrollNanoHostTransportIdentity,
  verifyNanoHostTransportTokenRecord,
} from '../auth/nanohost-transport-token-store.js';
import { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';

const deploymentId = allocateEntityId('dep');
const now = new Date('2026-12-12T00:00:00.000Z');

function enroll(
  host: ReturnType<typeof openNanoHostTestOwner>,
  ownerNanoHostIdentityId: string,
  tokenId: string = allocateEntityId('nhtok')
) {
  return enrollNanoHostTransportIdentity(host.storage, {
    ownerNanoHostIdentityId,
    deploymentId,
    now,
    expiresAt: '2026-12-13T00:00:00.000Z',
    tokenId,
    secret: createOpenKitAccessTokenSecret(),
    responsibleServerAdminActorId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
  });
}

describe('NanoHost enrollment under one Data Root deployment', () => {
  it('retains two independent identities and refuses a duplicate after reopen', async () => {
    const host = openNanoHostTestOwner();
    const first = await enroll(host, 'host-a');
    const second = await enroll(host, 'host-b');
    await host.reopen();
    await expect(enroll(host, 'host-a')).rejects.toThrow('already enrolled');
    for (const [ownerNanoHostIdentityId, token] of [
      ['host-a', first],
      ['host-b', second],
    ] as const) {
      await expect(
        verifyNanoHostTransportTokenRecord(host.storage, token.secret, { now })
      ).resolves.toMatchObject({
        deploymentId,
        ownerNanoHostIdentityId,
        tokenId: token.tokenId,
      });
    }
    expect(
      host.sqlite.prepare('SELECT count(*) FROM nanohost_transport_tokens').pluck().get()
    ).toBe(2);
  });

  it('rolls back the second identity if its first Token cannot commit', async () => {
    const host = openNanoHostTestOwner();
    const first = await enroll(host, 'host-a');
    await expect(enroll(host, 'host-b', first.tokenId)).rejects.toThrow(
      /nanohost_transport_tokens.token_id/
    );
    await host.reopen();
    await expect(enroll(host, 'host-b')).resolves.toMatchObject({
      record: { ownerNanoHostIdentityId: 'host-b', deploymentId },
    });
  });

  it('keeps orphaned token history blocking only the exact enrollment', async () => {
    const host = openNanoHostTestOwner();
    await enroll(host, 'host-a');
    host.setup((sqlite) => {
      sqlite
        .prepare('DELETE FROM nanohost_integration_identities WHERE identity_id = ?')
        .run('host-a');
    });
    await expect(enroll(host, 'host-a')).rejects.toThrow(/NanoHost enrollment conflicts/);
    await expect(enroll(host, 'host-b')).resolves.toMatchObject({
      record: { ownerNanoHostIdentityId: 'host-b', deploymentId },
    });
  });
});
