// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import type {
  GeneralConnectorAction,
  GeneralConnectorConnection,
  GeneralConnectorDeclaration,
} from '@openkit/config-schema/action-declaration';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, expect, it } from 'vitest';
import {
  inspectGeneralConnectorGrant,
  openGeneralConnectorCredentials,
} from '../runtime/team-tool-credentials.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';

afterAll(disposeCores);

const authentication = { kind: 'header', headerName: 'Authorization', scheme: 'bearer' } as const;
const declaration: GeneralConnectorDeclaration = {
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

// The public Server issues and selects. The Gateway consumes those grants, not a locally computed target.
it('A-VLT-3/32/33: both audiences require their own exact issued connection at selection, inspection and use', async () => {
  const { dataRoot, administrator, member, workspaceId } = await seedTeam();
  const keyFilePath = await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const entryId = 'orders';
  const catalogScope = { kind: 'server' } as const;
  const destination = 'https://orders.example.test';
  const material = randomUUID();
  const target = {
    kind: 'http-openapi' as const,
    connectionId: 'orders-east',
    endpoint: `${destination}/api`,
    accountId: 'east',
    connectionValues: { org: 'shop' },
    workspaceIds: [workspaceId],
  };
  const changes = [
    { connectionId: 'orders-west' },
    { connectionValues: { org: 'other' } },
    { accountId: 'west' },
  ];
  const operator = await openOperator(core, administrator);
  const review = ok(
    await core.call(
      'action.connector-check',
      { entryId, workspaceId, endpoint: target.endpoint, declaration },
      operator
    )
  );
  const reviewed = {
    expectedProposalDigest: review.proposalDigest,
    expectedPolicyWrites: review.policyWrites,
  };
  const { revision, versionDigest } = ok(
    await core.call(
      'administration.connector-stage',
      {
        catalogScope,
        entryId,
        expectedRevision: review.catalogRevision,
        declaration,
        proposedEndpoint: target.endpoint,
        ...reviewed,
      },
      operator
    )
  );
  const { referenceId, currentVersion } = ok(
    await core.call(
      'vault.server-mcp-secret-create',
      { material, destinations: [destination] },
      operator
    )
  );
  const issue = async (audience: 'people' | 'workers') =>
    ok(
      await core.call(
        'vault.server-mcp-grant-create',
        {
          referenceId,
          connectorTarget: {
            expectedVersion: currentVersion,
            entryId,
            versionDigest,
            slot: 'secret',
            authentication,
            audience,
            connection: target,
          },
        },
        operator
      )
    ).grantId;
  const people = await issue('people');
  const workers = await issue('workers');
  expect(workers).not.toBe(people);
  const connection: GeneralConnectorConnection = {
    ...target,
    audiences: { people: true, workers: true },
    grants: { people: { secret: people }, workers: { secret: workers } },
  };
  const select = (value: GeneralConnectorConnection) =>
    core.call(
      'administration.connector-select',
      {
        catalogScope,
        entryId,
        expectedRevision: revision,
        versionDigest,
        connection: value,
        ...reviewed,
        confirmedVersionHeaders: [],
      },
      operator
    );
  for (const audience of ['people', 'workers'] as const) {
    const only = {
      ...connection,
      audiences: { people: audience === 'people', workers: audience === 'workers' },
      grants: { [audience]: connection.grants[audience] },
    };
    for (const change of [
      ...changes,
      { grants: { [audience]: { secret: audience === 'people' ? workers : people } } },
    ]) {
      const refused = await select({ ...only, ...change });
      expect(refused.status).toBe(403);
    }
  }
  const selected = ok(await select(connection));
  const current = ok(
    await core.call('administration.connector-inspect', { catalogScope, entryId }, operator)
  );
  expect(current.revision).toBe(selected.revision);
  expect(current.entry.binding.connection).toEqual(connection);
  await core.stop();
  const vault = createVaultUnlockState({ dataRoot });
  await vault.unlock({ keyFilePath });
  try {
    const pin: GeneralConnectorAction = {
      kind: 'http-openapi',
      key: { origin: 'connector', scope: catalogScope, entryId, actionId: 'lookup' },
      version: versionDigest,
      workspaceId,
      connection: current.entry.binding.connection,
      bindingRevision: current.entry.binding.revision,
      dataClass: 'workspace',
      authentication,
      connectionFields: declaration.connectionFields ?? [],
      action: declaration.actions[0]!,
    };
    for (const audience of ['people', 'workers'] as const) {
      const inspect = (value: GeneralConnectorConnection) =>
        inspectGeneralConnectorGrant(dataRoot, vault, { ...pin, connection: value }, audience);
      const use = (value: GeneralConnectorConnection) =>
        openGeneralConnectorCredentials(dataRoot, vault, {
          pin: { ...pin, connection: value },
          audience,
          callId: allocateEntityId('cap'),
          workspaceId,
          actor:
            audience === 'workers'
              ? { kind: 'agent', id: 'orders-agent', responsibleUserId: member.userId }
              : { kind: 'user', id: member.userId },
        });
      for (const change of [
        ...changes,
        { grants: { people: connection.grants.workers, workers: connection.grants.people } },
      ]) {
        const changed = { ...connection, ...change };
        expect(await inspect(changed)).toMatchObject({
          usable: false,
          reason: 'grant_target_mismatch',
        });
        await expect(use(changed)).rejects.toMatchObject({ code: 'not_found' });
      }
      const grantId = audience === 'people' ? people : workers;
      expect(await inspect(pin.connection)).toMatchObject({
        usable: true,
        grantId,
        referenceId,
        secretVersion: 1,
      });
      const opened = await use(pin.connection);
      await opened.check();
      expect(opened.grantId).toBe(grantId);
      expect(opened.secret === material).toBe(true);
    }
  } finally {
    await shutdownCoreStorageClient(dataRoot);
    vault.lock();
  }
}, 120_000);

it('A-VLT-3/32/33: review names only a verified Vault field, independently of the HTTP header', async () => {
  const { dataRoot, administrator, workspaceId } = await seedTeam();
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  try {
    const operator = await openOperator(core, administrator);
    const entryId = 'orders';
    const catalogScope = { kind: 'server' };
    const target = {
      kind: 'http-openapi',
      connectionId: 'orders-east',
      endpoint: 'https://orders.example.test/api',
      accountId: 'east',
      connectionValues: { org: 'shop' },
      workspaceIds: [workspaceId],
    };
    const check = async (grants: GeneralConnectorConnection['grants'], proposed = declaration) =>
      ok(
        await core.call(
          'action.connector-check',
          {
            entryId,
            workspaceId,
            endpoint: target.endpoint,
            declaration: proposed,
            connection: { ...target, audiences: { people: true, workers: false }, grants },
          },
          operator
        )
      );
    const withoutSecret = await check({}, { ...declaration, authentication: { kind: 'none' } });
    expect(withoutSecret.usableGrants).toEqual([
      {
        audience: 'people',
        grantId: null,
        usable: true,
        reason: 'no_secret_required',
        field: 'none',
        referenceId: null,
        secretVersion: null,
      },
    ]);
    const empty = await check({});
    expect(empty.usableGrants).toHaveLength(1);
    expect(empty.usableGrants[0]).toMatchObject({
      audience: 'people',
      grantId: null,
      usable: false,
      reason: 'missing_people_grant',
      referenceId: null,
      secretVersion: null,
    });
    const { versionDigest } = ok(
      await core.call(
        'administration.connector-stage',
        {
          catalogScope,
          entryId,
          expectedRevision: empty.catalogRevision,
          expectedProposalDigest: empty.proposalDigest,
          expectedPolicyWrites: empty.policyWrites,
          declaration,
          proposedEndpoint: target.endpoint,
        },
        operator
      )
    );
    const field = 'credential';
    const item = ok(
      await core.call(
        'vault.server-mcp-secret-create',
        { fields: [{ id: field, type: 'concealed', value: randomUUID() }] },
        operator
      )
    );
    expect(item.fields.map((x: { id: string }) => x.id)).toEqual([field]);
    const grant = ok(
      await core.call(
        'vault.server-mcp-grant-create',
        {
          referenceId: item.referenceId,
          field,
          connectorTarget: {
            expectedVersion: item.currentVersion,
            entryId,
            versionDigest,
            slot: 'secret',
            authentication,
            audience: 'people',
            connection: target,
          },
        },
        operator
      )
    );
    expect(grant.field).toBe(field);
    expect(grant.field).not.toBe(authentication.headerName);
    const review = await check({ people: { secret: grant.grantId } });
    const [shown] = review.usableGrants;
    expect(review.usableGrants).toHaveLength(1);
    expect(shown.usable).toBe(true);
    expect(shown.audience).toBe('people');
    expect(shown.grantId === grant.grantId).toBe(true);
    expect(shown.referenceId === item.referenceId).toBe(true);
    expect(shown.secretVersion).toBe(item.currentVersion);
    expect(shown.reason).toBe('active');
    expect.soft(shown.field).toEqual(grant.field);
    expect(empty.usableGrants[0].field).toBe('none');
  } finally {
    await core.stop();
  }
}, 120_000);
