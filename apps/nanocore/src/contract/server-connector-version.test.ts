// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, expect, it, type TestContext } from 'vitest';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { inspectServerConnectorGrant } from '../vault/vault-port.js';

afterAll(disposeCores);

async function stagedConnector({ onTestFinished }: Pick<TestContext, 'onTestFinished'>) {
  const { dataRoot, administrator, workspaceId, outsider } = await seedTeam();
  onTestFinished(() => shutdownCoreStorageClient(dataRoot));
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const operator = await openOperator(core, administrator);
  const entryId = 'orders';
  const destination = 'https://orders.example.test';
  const endpoint = `${destination}/api`;
  const authentication = { kind: 'header', headerName: 'Authorization', scheme: 'bearer' };
  const declaration = {
    kind: 'http-openapi',
    authentication,
    connectionFields: [{ name: 'org', required: true, maxLength: 64 }],
    actions: [
      {
        id: 'lookup',
        purpose: 'List orders.',
        effect: 'read',
        objectType: 'order',
        targets: ['org'],
        dataClass: 'workspace',
        openapi: {
          method: 'GET',
          path: '/orgs/{org}/orders',
          parameters: [
            { name: 'org', in: 'path', required: true, schema: { connectionField: 'org' } },
          ],
          response: {
            successStatus: [200],
            schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
          },
        },
      },
    ],
  };
  const review = ok(
    await core.call(
      'action.connector-check',
      { entryId, workspaceId, endpoint, declaration },
      operator
    )
  );
  const { versionDigest } = ok(
    await core.call(
      'administration.connector-stage',
      {
        catalogScope: { kind: 'server' },
        entryId,
        expectedRevision: review.catalogRevision,
        declaration,
        proposedEndpoint: endpoint,
        expectedProposalDigest: review.proposalDigest,
        expectedPolicyWrites: review.policyWrites,
      },
      operator
    )
  );
  const connection = {
    kind: 'http-openapi',
    connectionId: 'orders-east',
    endpoint,
    accountId: 'east',
    connectionValues: { org: 'shop' },
    workspaceIds: [workspaceId],
  };
  const target = {
    entryId,
    versionDigest,
    slot: 'secret',
    authentication,
    audience: 'people',
    connection,
  };
  const created = ok(
    await core.call(
      'vault.server-mcp-secret-create',
      { material: randomUUID(), destinations: [destination] },
      operator
    )
  );
  const { referenceId, currentVersion } = created;
  const grant = (expectedVersion: number, audience = 'people', requestId = randomUUID()) =>
    core.call(
      'vault.server-mcp-grant-create',
      { referenceId, connectorTarget: { ...target, audience, expectedVersion } },
      operator,
      requestId
    );
  const rotate = (expectedVersion: number, extra: object = {}) =>
    core.call(
      'vault.server-mcp-secret-rotate',
      { referenceId, expectedVersion, material: randomUUID(), ...extra },
      operator
    );
  return {
    core,
    dataRoot,
    operator,
    outsider,
    target,
    referenceId,
    currentVersion,
    destination,
    connection,
    grant,
    rotate,
  };
}

it('requires the reviewed version and preserves only individually confirmed accounts before selection (A-VLT-12/32/33)', async ({
  onTestFinished,
}) => {
  const {
    core,
    dataRoot,
    operator,
    target,
    referenceId,
    currentVersion,
    destination,
    connection,
    grant,
    rotate,
  } = await stagedConnector({ onTestFinished });
  const people = ok(await grant(currentVersion));
  const workers = ok(await grant(currentVersion, 'workers'));
  const unrelated = ok(
    await core.call('vault.server-mcp-grant-create', { referenceId, destination }, operator)
  );
  const inspect = (grantId: string, targetCapabilityId: string, expectedVersion: number) =>
    inspectServerConnectorGrant(dataRoot, {
      grantId,
      targetCapabilityId,
      destination,
      expectedVersion,
    });
  const confirmation = { grantId: people.grantId, connectorTarget: target };
  expect(
    (await rotate(currentVersion, { confirmedAccounts: [confirmation, confirmation] })).status
  ).toBe(400);
  expect(
    (
      await rotate(currentVersion, {
        confirmedAccounts: [
          {
            ...confirmation,
            connectorTarget: { ...target, connection: { ...connection, accountId: 'west' } },
          },
        ],
      })
    ).status
  ).toBe(400);
  const next = ok(await rotate(currentVersion, { confirmedAccounts: [confirmation] }));
  expect(next).toMatchObject({
    referenceId,
    currentVersion: currentVersion + 1,
    endedConnectorGrantIds: [workers.grantId],
  });
  expect(await inspect(people.grantId, people.targetCapabilityId, currentVersion)).toBeNull();
  expect(
    await inspect(people.grantId, people.targetCapabilityId, next.currentVersion)
  ).toMatchObject({ referenceId, secretVersion: next.currentVersion });
  expect(
    await inspect(workers.grantId, workers.targetCapabilityId, next.currentVersion)
  ).toBeNull();
  expect(await inspect(people.grantId, workers.targetCapabilityId, next.currentVersion)).toBeNull();
  for (const stale of [await rotate(currentVersion), await grant(currentVersion)]) {
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      code: 'vault_version_conflict',
      details: { currentVersion: next.currentVersion, endedConnectorGrantIds: [] },
    });
  }
  const id = randomUUID();
  const fresh = ok(await grant(next.currentVersion, 'workers', id));
  expect(fresh.grantId).not.toBe(workers.grantId);
  expect((await grant(currentVersion, 'workers', id)).body.code).toBe('idempotency_key_conflict');
  expect(
    (
      await rotate(next.currentVersion, {
        confirmedAccounts: [
          { grantId: workers.grantId, connectorTarget: { ...target, audience: 'workers' } },
        ],
      })
    ).status
  ).toBe(400);
  const all = ok(await rotate(next.currentVersion));
  expect(all.endedConnectorGrantIds.toSorted()).toEqual([people.grantId, fresh.grantId].sort());
  const empty = ok(await rotate(all.currentVersion));
  expect(empty.endedConnectorGrantIds).toEqual([]);
  expect(ok(await core.call('vault.server-mcp-grant-list', {}, operator)).items).toContainEqual(
    expect.objectContaining({ grantId: unrelated.grantId, status: 'active' })
  );
  const [raceGrant, raceRotate] = await Promise.all([
    grant(empty.currentVersion),
    rotate(empty.currentVersion),
  ]);
  const winner = ok(raceRotate);
  if (raceGrant.status === 409) {
    expect(raceGrant.body.code).toBe('vault_version_conflict');
    expect(winner.endedConnectorGrantIds).toEqual([]);
  } else {
    expect(winner.endedConnectorGrantIds).toEqual([ok(raceGrant).grantId]);
  }
});

it.for(['Agent', 'launch'] as const)(
  'refuses a %s restriction for general eligibility and confirmation but still ends the grant (A-VLT-3/32)',
  async (restriction, ctx) => {
    const {
      core,
      dataRoot,
      operator,
      target,
      referenceId,
      currentVersion,
      destination,
      grant,
      rotate,
    } = await stagedConnector(ctx);
    const unrestricted = ok(await grant(currentVersion));
    const original = ok(await grant(currentVersion));
    const constraints =
      restriction === 'Agent'
        ? { targetAgentId: 'agent-alpha' }
        : { targetLaunchId: allocateEntityId('launch') };
    const replacement = ok(
      await core.call(
        'vault.server-mcp-grant-narrow',
        { grantId: original.grantId, constraints },
        operator
      )
    );
    expect(replacement.revokedGrant).toMatchObject({
      grantId: original.grantId,
      status: 'revoked',
    });
    const restricted = replacement.grant;
    expect(restricted).toMatchObject({
      ...constraints,
      status: 'active',
      targetCapabilityId: original.targetCapabilityId,
      destination,
    });
    const inspect = (grantId: string, expectedVersion: number) =>
      inspectServerConnectorGrant(dataRoot, {
        grantId,
        targetCapabilityId: original.targetCapabilityId,
        destination,
        expectedVersion,
      });
    expect(await inspect(unrestricted.grantId, currentVersion)).toMatchObject({
      referenceId,
      secretVersion: currentVersion,
    });
    expect.soft(await inspect(restricted.grantId, currentVersion)).toBeNull();
    const rejected = await rotate(currentVersion, {
      confirmedAccounts: [{ grantId: restricted.grantId, connectorTarget: target }],
    });
    expect(rejected.status).toBe(400);
    expect(rejected.body.code).toBe('invalid_request');
    const next = ok(
      await rotate(currentVersion, {
        confirmedAccounts: [{ grantId: unrestricted.grantId, connectorTarget: target }],
      })
    );
    expect(next.endedConnectorGrantIds).toEqual([restricted.grantId]);
    expect(await inspect(unrestricted.grantId, next.currentVersion)).toMatchObject({
      referenceId,
      secretVersion: next.currentVersion,
    });
    expect(ok(await core.call('vault.server-mcp-grant-list', {}, operator)).items).toContainEqual(
      expect.objectContaining({ grantId: restricted.grantId, status: 'revoked' })
    );
  }
);

it('replays the ended grant before checking new destination limits under current authority (A-PRT-103/105, A-VLT-30/33)', async (ctx) => {
  const { core, operator, outsider, referenceId, currentVersion, target, grant, rotate } =
    await stagedConnector(ctx);
  const id = randomUUID();
  const first = ok(await grant(currentVersion, 'people', id));
  const next = ok(await rotate(currentVersion, { destinations: [] }));
  expect(next.endedConnectorGrantIds).toEqual([first.grantId]);
  const list = async () => ok(await core.call('vault.server-mcp-grant-list', {}, operator)).items;
  const before = await list();
  expect(before).toEqual([expect.objectContaining({ grantId: first.grantId, status: 'revoked' })]);
  for (const expectedVersion of [currentVersion, next.currentVersion]) {
    const denied = await core.call(
      'vault.server-mcp-grant-create',
      { referenceId, connectorTarget: { ...target, expectedVersion } },
      outsider.session,
      id
    );
    expect(denied.status).toBe(403);
    expect(denied.body).not.toHaveProperty('grantId');
  }
  const replay = await grant(currentVersion, 'people', id);
  expect.soft(replay.status).toBe(200);
  expect
    .soft(replay.body)
    .toMatchObject({ grantId: first.grantId, status: 'revoked', endedAt: before[0].endedAt });
  const changed = await grant(next.currentVersion, 'people', id);
  expect.soft([changed.status, changed.body.code]).toEqual([409, 'idempotency_key_conflict']);
  const stale = await grant(currentVersion);
  expect.soft(stale.status).toBe(409);
  expect.soft(stale.body).toMatchObject({
    code: 'vault_version_conflict',
    details: { currentVersion: next.currentVersion, endedConnectorGrantIds: [] },
  });
  const limited = await grant(next.currentVersion);
  expect([limited.status, limited.body.code]).toEqual([400, 'invalid_request']);
  expect(await list()).toEqual(before);
});
