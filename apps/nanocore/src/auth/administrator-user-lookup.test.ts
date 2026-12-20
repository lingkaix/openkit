import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCoreClient } from '@openkit/core-client';
import { CreateWorkspaceInvitationRequestSchema } from '@openkit/protocol/retained';
import { expect, it, onTestFinished } from 'vitest';
import { createApp, createLoopbackAppFetch } from '../test-support/app.js';
import { createTestOperationsAdministrator } from '../test-support/operations-delegation.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from '../test-support/store.js';
import { createPlacementTestAccount } from '../test-support/workspace-membership-location.js';

// Identity / Invitation and Policy / Administrator Eligibility. Use the same JSON calls as the CLI.
async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'account-lookup-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  const operator = await createTestOperationsAdministrator(coreDb);
  const store = createTestStore({ dataRoot });
  const app = createApp({ mode: 'server', dataRoot, coreDb, store });
  const client = (secret: string) =>
    createCoreClient({
      baseUrl: 'http://127.0.0.1',
      fetch: createLoopbackAppFetch(app),
      headers: { authorization: `Bearer ${secret}` },
    }).operations;
  return {
    coreDb,
    client,
    admin: client(operator.token.secret),
    target: createPlacementTestAccount(coreDb),
  };
}

it('resolves one exact account without returning a contact address and refuses ambiguous names', async () => {
  const { admin, coreDb, target } = await fixture();
  const lookup = admin['user.lookup'];
  const found = await lookup({ selector: { email: target.email } });
  expect(found).toEqual({
    userId: target.userId,
    displayName: 'Membership placement fixture',
    status: 'active',
  });
  const selector = { displayName: found.displayName! };
  expect(await lookup({ selector })).toEqual(found);
  createPlacementTestAccount(coreDb);
  await expect(lookup({ selector })).rejects.toMatchObject({ status: 404 });
  expect(await lookup({ selector: { targetUserId: target.userId } })).toEqual(found);
});

it('keeps lookup and invitation by ID out of a User delegate even in its own Workspace', async () => {
  const { admin, client, target } = await fixture();
  const issued = await admin['token.create']({
    scope: 'user',
    expiresAt: '2099-01-01T00:00:00.000Z',
  });
  const user = client(issued.token);
  await expect(
    user['user.lookup']({ selector: { targetUserId: target.userId } })
  ).rejects.toMatchObject({ status: 403 });
  const workspace = await user['workspace.create']({ requestId: randomUUID(), name: 'Reports' });
  const invitation = {
    workspaceId: workspace.id,
    requestId: randomUUID(),
    inviteeUserId: target.userId,
  };
  await expect(user['workspace.invitation-create'](invitation)).rejects.toMatchObject({
    status: 403,
  });
  expect((await admin['workspace.invitation-list']({ workspaceId: workspace.id })).items).toEqual(
    []
  );
  const result = await admin['workspace.invitation-create'](invitation);
  expect(result.invitation).toMatchObject({
    inviteeUserId: target.userId,
    effectiveStatus: 'pending',
  });
  expect(await admin['workspace.invitation-create'](invitation)).toEqual(result);
  expect(
    (await admin['workspace.member-list']({ workspaceId: workspace.id })).items.some(
      (member) => member.userId === target.userId
    )
  ).toBe(false);
});

it('refuses an invitation with no recipient or competing recipient selectors', async () => {
  const { target } = await fixture();
  const requestId = randomUUID();
  expect(CreateWorkspaceInvitationRequestSchema.safeParse({ requestId }).success).toBe(false);
  expect(
    CreateWorkspaceInvitationRequestSchema.safeParse({
      requestId,
      inviteeUserId: target.userId,
      inviteeEmail: target.email,
    }).success
  ).toBe(false);
});
