// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  removeMember,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;
beforeAll(async () => {
  team = await seedTeam();
  await placeVaultKey(team.dataRoot);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
});
afterAll(async () => {
  await disposeCores();
});

function newItem() {
  return {
    secretKind: 'api-key',
    peopleMaySee: true,
    workersMayHold: false,
    fields: [{ id: 'key', type: 'concealed', value: randomUUID() }],
  };
}

it('keeps personal items under their owner’s control and allows administrative inspection and withdrawal', async () => {
  // A-POL-74, A-VLT-3
  const { workspaceId, member, administrator, owner } = team;
  const input = newItem();
  const { referenceId } = ok(await core.call('vault.user-secret-create', input, member.session));
  const history = await core.call('audit.server-list', { limit: 100 }, administrator.session);
  type Event = {
    action: string;
    resource: string;
    requestId: string | null;
    outcome: string;
    subject: { kind: string; id: string };
  };
  const changes: Event[] = ok(history).auditEvents.filter(
    (event: Event) =>
      event.action === 'vault.user-secret-create' &&
      event.resource === `vault-reference:${referenceId}`
  );
  expect(changes.map((event) => event.outcome).sort()).toEqual(['succeeded', 'unknown']);
  expect(changes[0]?.requestId).toBeTruthy();
  for (const event of changes) {
    expect(event.requestId).toBe(changes[0]?.requestId);
    expect(event.subject).toEqual({ kind: 'user', id: member.userId });
  }
  expect(history.raw.includes(input.fields[0]!.value)).toBe(false);
  const targetUserId = member.userId;
  const item = { referenceId, targetUserId };
  const shown = ok(
    await core.call('vault.user-secret-reveal', { referenceId, confirmed: true }, member.session)
  );
  expect(shown.fields[0].value === input.fields[0]!.value).toBe(true);
  const attempted = await core.call(
    'vault.user-secret-reveal',
    { ...item, confirmed: true },
    await openOperator(core, administrator)
  );
  expect(attempted.status, attempted.body?.code).toBe(403);
  for (const [operation, params] of [
    ['vault.user-secret-create', input],
    ['vault.user-secret-edit', { referenceId, displayName: 'Updated' }],
    ['vault.user-secret-rotate', { referenceId, fields: newItem().fields }],
    ['vault.user-secret-reveal', { referenceId, confirmed: true }],
    ['vault.share-create', { referenceId, workspaceId }],
  ] as const) {
    expect(
      (await core.call(operation, { ...params, targetUserId }, administrator.session)).status,
      operation
    ).toBe(403);
  }
  for (const operation of [
    'vault.user-reference-list',
    'vault.user-use-list',
    'vault.share-list',
  ]) {
    expect((await core.call(operation, { targetUserId }, owner.session)).status).toBe(403);
    ok(await core.call(operation, { targetUserId }, administrator.session));
  }
  ok(
    await core.call(
      'vault.user-secret-rotate',
      { referenceId, fields: newItem().fields },
      member.session
    )
  );
  ok(
    await core.call('vault.user-secret-edit', { referenceId, peopleMaySee: false }, member.session)
  );
  const preview = ok(await core.call('vault.user-withdrawal-preview', item, administrator.session));
  expect(preview.workersWithValue).toMatchObject({
    shownToPerson: true,
    turns: [],
    hiddenCount: 0,
  });
  expect(ok(await core.call('vault.user-secret-revoke', item, administrator.session)).status).toBe(
    'revoked'
  );
});

it('allows delegated inspection and ordinary withdrawal while reserving emergency withdrawal for a person', async () => {
  // A-VLT-3, A-POL-74
  const { member, administrator } = team;
  const operator = await openOperator(core, administrator);
  const item = async () => ({
    targetUserId: member.userId,
    referenceId: ok(await core.call('vault.user-secret-create', newItem(), member.session))
      .referenceId,
  });
  const first = await item();
  ok(await core.call('vault.user-withdrawal-preview', first, operator));
  expect((await core.call('vault.user-secret-emergency-revoke', first, operator)).status).toBe(403);
  expect(ok(await core.call('vault.user-secret-revoke', first, operator)).status).toBe('revoked');
  const second = await item();
  ok(
    await core.call(
      'vault.user-secret-reveal',
      { referenceId: second.referenceId, confirmed: true },
      member.session
    )
  );
  const result = ok(
    await core.call('vault.user-secret-emergency-revoke', second, administrator.session)
  );
  expect(result.status).toBe('revoked');
  expect(result.stillMayHave).toMatchObject({ shownToPerson: true, turns: [], hiddenCount: 0 });
  expect(result.stoppedTurns).not.toHaveProperty('shownToPerson');
});

it('refuses a personal share outside the Workspace and records no consent', async () => {
  // A-VLT-34, A-POL-26
  const { workspaceId, outsider } = team;
  const created = await core.call('vault.user-secret-create', newItem(), outsider.session);
  expect(created.status).toBe(200);
  const { referenceId } = created.body;
  expect(referenceId).toBeTypeOf('string');
  const item = { workspaceId, referenceId };
  const reply = await core.call('vault.share-create', item, outsider.session);
  const listed = await core.call('vault.share-list', {}, outsider.session);
  expect(listed.status).toBe(200);
  expect(
    listed.body.items.some(
      (share: { referenceId: string; workspaceId: string }) =>
        share.referenceId === referenceId && share.workspaceId === workspaceId
    )
  ).toBe(false);
  expect({ status: reply.status, code: reply.body?.code }).toEqual({
    status: 403,
    code: 'workspace_access_denied',
  });
});

it('requires fresh consent for each Workspace grant without revealing the shared value', async () => {
  // A-VLT-34
  const { workspaceId, member, administrator, owner } = team;
  const { referenceId } = ok(
    await core.call('vault.user-secret-create', newItem(), member.session)
  );
  const item = { workspaceId, referenceId };
  expect(
    (await core.call('vault.share-create', { ...item, workersMayHold: true }, member.session))
      .status
  ).toBe(400);
  const a = ok(await core.call('vault.share-create', item, member.session));
  expect(a).toMatchObject({ audience: 'own-work', workersMayHold: false });
  const grant = { ...item, destination: 'https://tool.example.test', shareId: a.shareId };
  expect(ok(await core.call('vault.grant-create', grant, administrator.session)).shareId).toBe(
    a.shareId
  );
  expect(
    (await core.call('vault.secret-reveal', { ...item, confirmed: true }, owner.session)).status
  ).toBe(403);
  ok(await core.call('vault.share-revoke', { shareId: a.shareId }, member.session));
  const b = ok(await core.call('vault.share-create', item, member.session));
  expect(b.shareId).not.toBe(a.shareId);
  expect((await core.call('vault.grant-create', grant, administrator.session)).status).toBe(409);
  expect(
    ok(
      await core.call('vault.grant-create', { ...grant, shareId: b.shareId }, administrator.session)
    ).shareId
  ).toBe(b.shareId);
  ok(await core.call('vault.user-secret-revoke', { referenceId }, member.session));
  const shares = ok(await core.call('vault.share-list', {}, member.session));
  expect(
    shares.items.find((s: { shareId: string }) => s.shareId === b.shareId).endedAt
  ).toBeTruthy();
});

it('keeps the exact consent in a waiting decision and in its issued grant', async () => {
  // A-VLT-34
  const { workspaceId, member, administrator } = team;
  const { referenceId } = ok(
    await core.call('vault.user-secret-create', newItem(), member.session)
  );
  async function ask() {
    const { shareId } = ok(
      await core.call('vault.share-create', { workspaceId, referenceId }, member.session)
    );
    const { id: threadId } = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Shared use', visibility: 'workspace' },
        member.session
      )
    );
    const requestId = randomUUID();
    const terms = {
      referenceId,
      shareId,
      ownerScope: 'workspace',
      lifetime: 'workspace',
      injectionPath: 'gateway-only',
      destination: 'https://tool.example.test',
    };
    const { approvalRequestId, raisingTurnId: turnId } = ok(
      await core.call(
        'vault.grant-request',
        { workspaceId, threadId, requestId, terms },
        member.session,
        requestId
      )
    );
    const request = { workspaceId, threadId, approvalRequestId };
    const approve = () => {
      const id = randomUUID();
      return core.call(
        'approval.respond',
        { ...request, turnId, requestId: id, decision: 'granted' },
        administrator.session,
        id
      );
    };
    return {
      shareId,
      approve,
      issue: () => core.call('vault.grant-issue', request, administrator.session),
    };
  }
  const a = await ask();
  ok(await core.call('vault.share-revoke', { shareId: a.shareId }, member.session));
  const b = await ask();
  expect((await a.approve()).status).toBe(409);
  ok(await b.approve());
  const { grantId } = ok(await b.issue());
  const grants = ok(await core.call('vault.grant-list', { workspaceId }, administrator.session));
  expect(grants.items.find((g: { grantId: string }) => g.grantId === grantId)?.shareId).toBe(
    b.shareId
  );
});

it('keeps consent on transfer, permits withdrawal after leaving and requires new consent on return', async () => {
  // A-VLT-34
  const { member, owner, administrator } = team;
  const { id: workspaceId } = ok(
    await core.call('workspace.create', { name: 'Shared items' }, owner.session)
  );
  await joinWorkspace(core, workspaceId, owner, member);
  const { referenceId } = ok(
    await core.call('vault.user-secret-create', newItem(), member.session)
  );
  const share = async () =>
    ok(await core.call('vault.share-create', { workspaceId, referenceId }, member.session)).shareId;
  const a = await share(),
    b = await share();
  async function transfer(from: typeof owner, to: typeof owner) {
    const { items } = ok(await core.call('workspace.list', {}, administrator.session));
    const { registryRevision } = items.find(
      (row: { workspace: { id: string } }) => row.workspace.id === workspaceId
    );
    ok(
      await core.call(
        'workspace.ownership-transfer',
        { workspaceId, targetUserId: to.userId, expectedRegistryRevision: registryRevision },
        from.session
      )
    );
  }
  const active = async () =>
    ok(
      await core.call('vault.workspace-share-list', { workspaceId }, administrator.session)
    ).items.map((s: { shareId: string }) => s.shareId);
  await transfer(owner, member);
  expect(await active()).toEqual(expect.arrayContaining([a, b]));
  await transfer(member, owner);
  await removeMember(core, workspaceId, owner, member);
  expect(
    ok(await core.call('vault.share-revoke', { shareId: a }, member.session)).endedAt
  ).toBeTruthy();
  await joinWorkspace(core, workspaceId, owner, member);
  expect(await active()).toEqual([]);
  expect(await share()).not.toBe(b);
});
