import { expect, it, vi } from 'vitest';
import { getControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { createAttentionListDeploymentAdminLossFixture } from './storage/test-support/attention-list-deployment-admin-loss.fixture.js';

it('returns the member-owned attention row and withholds the foreign approval from a member who is not a deployment administrator', async () => {
  const fixture = await createAttentionListDeploymentAdminLossFixture();
  try {
    const attention = await fixture.listAttention(fixture.memberActor);
    const ids = attention.items.map((item) => item.id);
    expect(ids).toContain(fixture.memberRowId);
    expect(ids).not.toContain(fixture.adminRowId);
  } finally {
    await fixture.dispose();
  }
});

it('omits admin-projected attention rows when a dual-role caller loses only deployment-admin during readNanoHostSnapshot', async () => {
  const fixture = await createAttentionListDeploymentAdminLossFixture();
  const client = getControlStoreWorkerClient();
  const originalReadNanoHostSnapshot = client.readNanoHostSnapshot.bind(client);
  let revoked = false;
  const spy = vi
    .spyOn(client, 'readNanoHostSnapshot')
    .mockImplementation(async (dataRoot, query, args) => {
      const snapshot = await originalReadNanoHostSnapshot(dataRoot, query, args);
      if (
        !revoked &&
        query === 'nanohost.rejected-evidence' &&
        Array.isArray(args) &&
        args[0] === fixture.workspaceId
      ) {
        revoked = true;
        fixture.revokeDeploymentAdmin();
      }
      return snapshot;
    });
  try {
    const attention = await fixture.listAttention(fixture.dualRoleActor);
    const ids = attention.items.map((item) => item.id);
    expect(revoked).toBe(true);
    expect(ids).toContain(fixture.memberRowId);
    expect(ids).not.toContain(fixture.adminRowId);
  } finally {
    spy.mockRestore();
    await fixture.dispose();
  }
});
