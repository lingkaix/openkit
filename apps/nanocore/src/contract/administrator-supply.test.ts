// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { type ConfigReadSet, selectReviewedWriteReadSet } from '@openkit/app-api-schemas';
import { formatSubscriptionInstanceId } from '@openkit/config-schema';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { auditStorageOperations } from '../audit-events.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { userTarget } from '../storage/workspace-target.js';
import { arrangePolicy, restrictionOf } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  fixtureRoot,
  neverInReplies,
  ok,
  openSession,
  readStandingConfig,
  removeMember,
  reviewBundle,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { issueToken } from '../test-support/outside-agent.js';
import { openOperator, placeVaultKey, registerTool } from '../test-support/stored-credentials.js';
import { supplyCommands } from '../test-support/supply-commands.js';

let team: Awaited<ReturnType<typeof seedTeam>>;

/** Sends a request whose `x-openkit-request-id` header matches any `input.requestId` field so admission never stops at `bound_input_conflict`. */
function callBound(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller: Caller
) {
  const requestId = typeof input.requestId === 'string' ? input.requestId : undefined;
  return core.call(operation, input, caller, requestId);
}

beforeAll(async () => {
  team = await seedTeam();
}, 120_000);
afterAll(disposeCores);

// A-POL-60, A-POL-80. The administrator is signed in through the public Web entry.
it('lets a signed-in administrator manage supply', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const source = await readStandingConfig(core, team.administrator.session, {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'openai',
  });
  const response = await core.call(
    'vault.provider-api-key-set',
    {
      providerId: 'openai',
      expectedSecretRef: source.document.credentialSource.secretRef,
      apiKey: `fixture-${randomUUID()}`,
    },
    team.administrator.session
  );
  expect(response.status).toBe(200);
  expect(ok(response)).toMatchObject({ configured: true, providerId: 'openai' });
  await core.stop();
}, 120_000);

// A-VLT-6, A-POL-60. Only the administrator receives the binding conflict.
it('refuses a stale provider reference without disclosing the current one', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const administrator = team.administrator.session;
  const source = await readStandingConfig(core, administrator, {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'openai',
  });
  const secretRef = source.document.credentialSource.secretRef as string;
  expect(secretRef).toMatch(/^vault:\/\//);
  const apiKey = randomUUID();
  neverInReplies(apiKey, 'submitted provider key');
  const request = { providerId: 'openai', apiKey, expectedSecretRef: null };
  const operation = 'vault.provider-api-key-set';
  const denied = await core.call(operation, request, team.member.session);
  expect(denied).toMatchObject({ status: 403, body: { code: 'deployment_admin_required' } });
  expect(JSON.stringify(denied.body)).not.toContain(secretRef);
  const conflict = await core.call(operation, request, administrator);
  expect(conflict.status).toBe(409);
  expect(conflict.body).toMatchObject({
    code: 'provider_api_key_reference_changed',
    message:
      'The secret reference for provider "openai" changed. Reload the provider before saving the API key.',
  });
  expect(JSON.stringify(conflict.body)).not.toContain(secretRef);
  await core.stop();
}, 120_000);

/**
 * Each supply command, with the answer to an administrator whose input names a stale revision or an absent target.
 * The list stands here and not in the Policy code, so a command that loses its protection is missed there.
 */
const ANSWER_AFTER_ADMISSION: Readonly<Record<string, readonly [status: number, code: string]>> = {
  'administration.connector-disable': [409, 'conflict'],
  'administration.connector-remove': [409, 'conflict'],
  'administration.connector-select': [409, 'conflict'],
  'administration.connector-stage': [409, 'conflict'],
  'administration.mcp-discovery-preview': [409, 'conflict'],
  'administration.server-mcp-create': [409, 'conflict'],
  'administration.server-mcp-remove': [409, 'conflict'],
  'administration.server-mcp-select-version': [409, 'conflict'],
  'administration.server-mcp-stage-version': [409, 'conflict'],
  'administration.server-mcp-update-binding': [404, 'not_found'],
  'catalog.light-app-history-import': [400, 'validation_failed'],
  'catalog.light-app-import': [409, 'revision_conflict'],
  'catalog.light-app-pin': [404, 'not_found'],
  'catalog.light-app-select': [404, 'not_found'],
  'catalog.mcp-binding': [409, 'conflict'],
  'catalog.mcp-create': [409, 'conflict'],
  'catalog.mcp-remove': [409, 'conflict'],
  'catalog.mcp-select': [409, 'conflict'],
  'catalog.mcp-stage-version': [409, 'conflict'],
  'catalog.plugin-import': [409, 'conflict'],
  'catalog.skill-import': [409, 'conflict'],
  'catalog.skill-pin': [409, 'conflict'],
  'catalog.skill-purge': [409, 'conflict'],
  'catalog.skill-remove': [409, 'conflict'],
  'catalog.skill-select': [409, 'conflict'],
  'provider-subscription.account-create': [404, 'provider_subscription_provider_not_found'],
  'provider-subscription.account-delete': [404, 'provider_subscription_provider_not_found'],
  'provider-subscription.account-logout': [404, 'provider_subscription_provider_not_found'],
  'provider-subscription.account-update': [404, 'provider_subscription_provider_not_found'],
  'provider-subscription.login-cancel': [404, 'provider_subscription_provider_not_found'],
  'provider-subscription.login-start': [404, 'provider_subscription_provider_not_found'],
  'vault.provider-api-key-set': [409, 'provider_api_key_reference_changed'],
};

function everySupplyCommand(workspaceId: string) {
  const commands = supplyCommands(workspaceId);
  expect(commands.map(({ id }) => id).sort()).toEqual(Object.keys(ANSWER_AFTER_ADMISSION).sort());
  return commands;
}

const needsAdministrator = (id: string) =>
  id.startsWith('catalog.') ? 'workspace_access_denied' : 'deployment_admin_required';

/** Every supply command gives this refusal. */
async function refused(core: Core, actor: Caller, codeOf: (id: string) => string) {
  for (const { id, input } of everySupplyCommand(team.workspaceId)) {
    const { status, body } = await core.call(id, input, actor);
    expect.soft([status, body?.code], id).toEqual([403, codeOf(id)]);
  }
}

/** Every command that changes the catalog of a Workspace gives this refusal. */
async function refusedInCatalog(core: Core, actor: Caller, status: number, code: string) {
  for (const { id, input } of everySupplyCommand(team.workspaceId)) {
    if (!id.startsWith('catalog.')) continue;
    const reply = await core.call(id, input, actor);
    expect.soft([reply.status, reply.body?.code], id).toEqual([status, code]);
  }
}

// A-POL-60, A-POL-74, A-POL-80. Use the same authenticated session across a change in authority.
it('requires current administrator authority for every supply command', async () => {
  const { administrator, owner, member, workspaceId } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const before = await supplyState(core);
  for (const person of [owner, member]) await refused(core, person.session, needsAdministrator);
  for (const scope of ['user', 'workspace', 'workspace-readonly'] as const) {
    const issued = await issueToken(core, administrator, owner, {
      scope,
      workspaceIds: scope === 'user' ? [] : [workspaceId],
    });
    await refused(core, { authorization: `Bearer ${issued.token}` }, needsAdministrator);
  }
  await refused(core, { authorization: `Bearer ${team.setup.token}` }, (id) =>
    id.startsWith('provider-subscription.')
      ? 'supply_delegation_required'
      : 'workspace_access_denied'
  );
  expect(await supplyState(core)).toEqual(before);
  await core.stop();
}, 180_000);

it.each(['revoked', 'expired'])(
  'ends supply authority when the administrator Token is %s',
  async (ending) => {
    const { administrator, owner } = team;
    const dataRoot = await copyRoot(team.dataRoot);
    await placeVaultKey(dataRoot);
    let core = await startCore({ dataRoot, mode: 'server' });
    const elevated = await issueToken(core, administrator, owner, {
      scope: 'server-admin',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const elevatedSession = (await openSession(core, 'owner')).session;
    ok(await core.call('config.list', { scopeKind: 'server', ownerId: 'server' }, elevatedSession));
    const requestId = randomUUID();
    const { workspaceId } = team;
    const { revision, readSet } = ok(
      await core.call('catalog.light-app-list', { workspaceId }, elevatedSession)
    );
    const proposal = {
      workspaceId,
      expectedReadSet: readSet,
      entryId: 'notes',
      selectDefault: true,
      displayName: 'Notes',
      definition: {
        format: 'openkit.light-app',
        schemaVersion: 1,
        title: 'Notes',
        purpose: 'Track notes.',
        collections: [
          {
            name: 'entries',
            type: 'base',
            description: 'Entries.',
            fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
            indexes: [],
          },
        ],
      },
    };
    const publish = () =>
      core.call('catalog.light-app-import', proposal, elevatedSession, requestId);
    const saved = ok(await publish());
    expect(saved.revision).toBe(revision + 1);
    expect(ok(await publish())).toEqual(saved);
    if (ending === 'revoked') {
      ok(
        await core.call(
          'credential.revoke',
          { kind: 'access-token', id: elevated.tokenId },
          administrator.session
        )
      );
    } else {
      await core.stop();
      core = await startCore({ dataRoot, mode: 'server', daysLater: 1 / 48 });
    }
    const before = await supplyState(core);
    const repeated = await publish();
    expect(repeated.status).toBe(403);
    expect(repeated.body.code).toBe('workspace_access_denied');
    expect(repeated.raw).not.toContain(saved.version.digest);
    await refused(core, elevatedSession, needsAdministrator);
    expect(await supplyState(core)).toEqual(before);
    await core.stop();
  },
  180_000
);

it('lets a member mask only an existing shared MCP entry and checks configure again on replay', async () => {
  const { administrator, member, workspaceId } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  await placeVaultKey(dataRoot);
  let core = await startCore({ dataRoot, mode: 'server' });
  try {
    const operator = await openOperator(core, administrator);
    const { mcpId, readSet: serverSet } = await registerTool(
      core,
      operator,
      { kind: 'server' },
      'https://notes.example.test/mcp'
    );
    const read = async () =>
      ok(await core.call('catalog.shared-mcp-list', { workspaceId }, member.session));
    const edit = (input: Record<string, unknown>) =>
      callBound(core, 'catalog.shared-mcp-set-disabled', input, member.session);
    const before = await read();
    expect(before.items).toMatchObject([{ id: mcpId, disabled: false }]);
    const disable = {
      workspaceId,
      mcpId,
      disabled: true,
      expectedReadSet: before.readSet,
      requestId: randomUUID(),
    };
    const saved = ok(await edit(disable));
    expect(ok(await edit(disable))).toEqual(saved);
    const masked = await read();
    expect(masked.items).toMatchObject([{ id: mcpId, disabled: true }]);
    expect(masked.revision).toBe(before.revision + 1);
    ok(
      await edit({
        ...disable,
        disabled: false,
        expectedReadSet: masked.readSet,
        requestId: randomUUID(),
      })
    );
    const restored = await read();
    expect(restored.items).toEqual(before.items);
    expect(restored.revision).toBe(masked.revision + 1);
    expect(ok(await core.call('administration.server-mcp-list', {}, operator)).readSet).toEqual(
      serverSet
    );
    const fresh = { ...disable, requestId: randomUUID(), expectedReadSet: restored.readSet };
    expect((await edit({ ...fresh, mcpId: 'not-supplied' })).status).toBe(404);
    expect((await read()).readSet).toEqual(restored.readSet);
    await core.stop();
    await arrangePolicy(dataRoot, administrator.userId, [
      {
        id: 'prohibit-member-mask',
        effect: 'prohibit',
        scope: {
          subjects: [{ kind: 'human', id: member.userId }],
          actions: ['workspace.configure'],
          resources: [
            {
              kind: 'container',
              container: {
                owner: { kind: 'workspace', workspaceId },
                kind: 'workspace',
                id: workspaceId,
              },
            },
          ],
        },
        lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
      },
    ]);
    core = await startCore({ dataRoot, mode: 'server' });
    const restricted = await read();
    expect((await edit(disable)).status).toBe(403);
    expect(
      (await edit({ ...disable, requestId: randomUUID(), expectedReadSet: restricted.readSet }))
        .status
    ).toBe(403);
    expect(await read()).toEqual(restricted);
    expect(restricted.items).toEqual(before.items);
  } finally {
    await core.stop();
  }
}, 120_000);

it('keeps the Workspace lifecycle check for a signed-in administrator', async () => {
  const { workspaceId, administrator, owner } = team;
  const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
  expect(ok(await core.call('workspace.archive', { workspaceId }, owner.session)).state).toBe(
    'archived'
  );
  await refusedInCatalog(core, administrator.session, 409, 'workspace_frozen');
  await core.stop();
}, 120_000);

/** Compare both catalogs and configuration revisions without copying secret material. */
async function supplyState(core: Core) {
  const { administrator, workspaceId } = team;
  const read = async (id: string, input = {}) =>
    ok(await core.call(id, input, administrator.session));
  return {
    workspace: await read('catalog.read', { workspaceId }),
    server: await read('administration.server-mcp-list'),
    config: await read('config.list', { scopeKind: 'server', ownerId: 'server' }),
    models: (await read('diagnostics.app')).gateway.models,
  };
}

it('keeps a Server Policy prohibition on Workspace configuration for an administrator', async () => {
  const { administrator, workspaceId } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  const place = {
    owner: { kind: 'workspace' as const, workspaceId },
    kind: 'workspace' as const,
    id: workspaceId,
  };
  await arrangePolicy(dataRoot, administrator.userId, [
    {
      id: 'restricted-configuration',
      effect: 'prohibit',
      scope: {
        subjects: [{ kind: 'human', id: administrator.userId }],
        actions: ['workspace.configure'],
        resources: [{ kind: 'container', container: place }],
      },
      lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
    },
  ]);
  const core = await startCore({ dataRoot, mode: 'server' });
  const before = await supplyState(core);
  await refusedInCatalog(core, administrator.session, 403, 'workspace_access_denied');
  expect(await supplyState(core)).toEqual(before);
  await core.stop();
}, 120_000);

// A-POL-60, A-POL-61, A-POL-74. A stale catalog revision or a missing target exercises
// domain validation past admission without requiring a running external service.
async function admitted(core: Core, workspaceId: string, caller: Caller) {
  for (const { id, input } of everySupplyCommand(workspaceId)) {
    const { status, body } = await core.call(id, input, caller);
    expect.soft([status, body?.code], id).toEqual(ANSWER_AFTER_ADMISSION[id]);
  }
  const inspect = await core.call(
    'administration.connector-inspect',
    { catalogScope: { kind: 'server' }, entryId: 'sample' },
    caller
  );
  expect(inspect.status).toBe(404);
}

it('admits a signed-in administrator and a delegated administrator Token for every supply command', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const operator = await openOperator(core, team.administrator);
  await admitted(core, team.workspaceId, team.administrator.session);
  await admitted(core, team.workspaceId, operator);
  await core.stop();
}, 180_000);

it('admits the local user for every supply command', async () => {
  const dataRoot = join(await fixtureRoot(), 'data');
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'local' });
  const workspace = ok(await core.call('workspace.create', { name: 'Shared' }));
  await admitted(core, workspace.id, {});
  await core.stop();
}, 120_000);

// A-POL-36, A-POL-37, A-POL-38, A-POL-60, A-POL-63, A-IDN-31, A-CON-3.
it('lets a Workspace member with workspace.configure read, validate, list, and save workspace.settings/default while filtering non-admin config.list and keeping administrator access', async () => {
  const { administrator, member, workspaceId } = team;
  const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
  const wsSettingsKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const wsDataSourcesKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.data-sources',
    instanceId: 'default',
  };
  const wsPolicyKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'policy',
    instanceId: 'default',
  };
  const memberPrefsKey = {
    scopeKind: 'user' as const,
    ownerId: member.userId,
    kind: 'user.preferences',
    instanceId: 'default',
  };
  const adminPrefsKey = {
    scopeKind: 'user' as const,
    ownerId: administrator.userId,
    kind: 'user.preferences',
    instanceId: 'default',
  };

  // Seed workspace.data-sources/default via administrator so unfiltered Workspace config.list has multiple kinds.
  const dsBefore = await readStandingConfig(core, administrator.session, wsDataSourcesKey);
  await applyStandingConfig(
    core,
    administrator.session,
    wsDataSourcesKey,
    { schemaVersion: 2, sources: [] },
    dsBefore,
    'Seed Workspace data sources for unfiltered config.list isolation check.'
  );

  const adminListed = ok(
    await core.call(
      'config.list',
      { scopeKind: 'workspace', ownerId: workspaceId },
      administrator.session
    )
  ) as { items: Array<{ key: { kind: string; instanceId: string } }> };
  expect(adminListed.items.map((item) => `${item.key.kind}/${item.key.instanceId}`)).toEqual(
    expect.arrayContaining(['workspace.settings/default', 'workspace.data-sources/default'])
  );

  // Non-admin Workspace member with workspace.configure sees ONLY workspace.settings/default on unfiltered config.list.
  const memberListReply = await core.call(
    'config.list',
    { scopeKind: 'workspace', ownerId: workspaceId },
    member.session
  );
  expect(memberListReply.status).toBe(200);
  const memberListed = memberListReply.body as {
    items: Array<{ key: { kind: string; instanceId: string } }>;
  };
  expect(memberListed.items.map((item) => `${item.key.kind}/${item.key.instanceId}`)).toEqual([
    'workspace.settings/default',
  ]);
  for (const forbiddenCall of [
    ['config.list', { scopeKind: 'workspace', ownerId: workspaceId, kind: 'policy' }],
    [
      'config.list',
      { scopeKind: 'workspace', ownerId: workspaceId, kind: 'workspace.data-sources' },
    ],
    ['config.read', { key: wsPolicyKey }],
    ['config.read', { key: wsDataSourcesKey }],
    [
      'config.read',
      { key: { scopeKind: 'server', ownerId: 'server', kind: 'gateway', instanceId: 'default' } },
    ],
  ] as const) {
    const denied = await core.call(forbiddenCall[0], forbiddenCall[1], member.session);
    expect(denied.status, `${forbiddenCall[0]} ${JSON.stringify(forbiddenCall[1])}`).toBe(403);
  }

  // Non-admin Workspace member reads, validates, saves, and lists revisions of workspace.settings/default.
  const wsBefore = await readStandingConfig(core, member.session, wsSettingsKey);
  const nextWsDoc = {
    ...(wsBefore.document ?? { schemaVersion: 2 }),
    knowledgeMaintenance: {
      enabled: false,
      schedule: { enabled: true },
      reviewRequiredPageIds: ['member-saved-settings-page'],
    },
  };
  const nextWsText = JSON.stringify(nextWsDoc, null, 2);
  const validatedWs = ok(
    await core.call(
      'config.validate',
      {
        key: wsSettingsKey,
        expectedRevisionId: wsBefore.currentRevisionId,
        text: nextWsText,
        remove: false,
      },
      member.session
    )
  );
  expect(validatedWs.valid).toBe(true);

  const memberWsReqId = randomUUID();
  const appliedWsReply = await core.call(
    'config.apply',
    {
      requestId: memberWsReqId,
      key: wsSettingsKey,
      expectedReadSet: wsBefore.readSet,
      text: nextWsText,
      remove: false,
      reason: 'Member saves Workspace settings through workspace.configure.',
    },
    member.session,
    memberWsReqId
  );
  expect(appliedWsReply.status).toBe(200);
  const appliedWs = appliedWsReply.body as {
    outcome: string;
    revisionId: string;
    decisionId: string;
    auditEventId: string;
  };
  expect(appliedWs.outcome).toBe('active');
  expect(appliedWs.revisionId).toMatch(/^sha256:/);
  expect(appliedWs.decisionId).toBeTruthy();
  expect(appliedWs.auditEventId).toBeTruthy();

  const wsRevisions = ok(
    await core.call('config.list-revisions', { key: wsSettingsKey }, member.session)
  ) as { revisions: Array<{ revisionId: string }> };
  expect(wsRevisions.revisions.map((r) => r.revisionId)).toContain(appliedWs.revisionId);

  // Reciprocal permission decision and Audit record match the member save.
  const decision = ok(
    await core.call(
      'permission.decision-read',
      { workspaceId, decisionId: appliedWs.decisionId },
      member.session
    )
  );
  expect(decision.permissionDecision).toMatchObject({
    decisionId: appliedWs.decisionId,
    action: 'workspace.configure',
    result: 'allow',
    auditEventId: appliedWs.auditEventId,
  });
  const audits = ok(
    await core.call('audit.workspace-list', { workspaceId, limit: 100 }, member.session)
  ) as {
    auditEvents: Array<{
      id: string;
      action: string;
      outcome: string;
      requestId?: string | null;
      permissionDecisionId?: string | null;
      actor?: { id?: string } | null;
    }>;
  };
  expect(audits.auditEvents.find((event) => event.id === appliedWs.auditEventId)).toMatchObject({
    id: appliedWs.auditEventId,
    action: 'config.apply',
    outcome: 'succeeded',
    requestId: memberWsReqId,
    permissionDecisionId: appliedWs.decisionId,
    actor: expect.objectContaining({ id: member.userId }),
  });

  // Member saves own user.preferences/default and sees only user.preferences/default on unfiltered User config.list.
  const prefsBefore = await readStandingConfig(core, member.session, memberPrefsKey);
  const memberPrefsDoc = {
    ...(prefsBefore.document ?? { schemaVersion: 1, workspaces: [] }),
    knowledgeMaintenance: {
      enabled: false,
      schedule: { enabled: true },
      reviewRequiredPageIds: ['member-own-prefs-page'],
    },
  };
  const appliedPrefs = await applyStandingConfig(
    core,
    member.session,
    memberPrefsKey,
    memberPrefsDoc,
    prefsBefore,
    'Member saves own preferences.'
  );
  const userListed = ok(
    await core.call('config.list', { scopeKind: 'user', ownerId: member.userId }, member.session)
  ) as { items: Array<{ key: { kind: string; instanceId: string } }> };
  expect(userListed.items.map((item) => `${item.key.kind}/${item.key.instanceId}`)).toEqual([
    'user.preferences/default',
  ]);
  const userRevs = ok(
    await core.call('config.list-revisions', { key: memberPrefsKey }, member.session)
  ) as { revisions: Array<{ revisionId: string }> };
  expect(userRevs.revisions.map((r) => r.revisionId)).toContain(appliedPrefs.currentRevisionId);

  // Administrator control: still saves workspace.settings/default and own user.preferences/default.
  const wsAfterMember = await readStandingConfig(core, administrator.session, wsSettingsKey);
  await applyStandingConfig(
    core,
    administrator.session,
    wsSettingsKey,
    { ...(wsAfterMember.document ?? { schemaVersion: 2 }) },
    wsAfterMember,
    'Administrator control save on Workspace settings.'
  );
  const adminPrefsBefore = await readStandingConfig(core, administrator.session, adminPrefsKey);
  await applyStandingConfig(
    core,
    administrator.session,
    adminPrefsKey,
    { ...(adminPrefsBefore.document ?? { schemaVersion: 1, workspaces: [] }) },
    adminPrefsBefore,
    'Administrator control save on own User preferences.'
  );
  await core.stop();
}, 120_000);

it('requires workspace.configure to lift a Channel refusal by editing Workspace settings', async () => {
  const { administrator, member, owner, workspaceId } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  const container = {
    owner: { kind: 'workspace' as const, workspaceId },
    kind: 'workspace' as const,
    id: workspaceId,
  };
  await arrangePolicy(dataRoot, administrator.userId, [
    {
      id: 'prohibit-member-configure',
      effect: 'prohibit',
      scope: {
        subjects: [{ kind: 'human', id: member.userId }],
        actions: ['workspace.configure'],
        resources: [{ kind: 'container', container }],
      },
      lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
    },
  ]);
  const core = await startCore({ dataRoot, mode: 'server' });
  const key = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  try {
    ok(await core.call('workspace.update', { workspaceId, channels: 'off' }, owner.session));
    const before = await readStandingConfig(core, owner.session, key);
    const { channels, ...allow } = before.document;
    expect(channels).toBe('off');
    const refused = await callBound(
      core,
      'config.apply',
      {
        key,
        requestId: randomUUID(),

        expectedReadSet: before.readSet,
        text: JSON.stringify(allow),
        remove: false,
        reason: 'Allow Channels in this Workspace.',
      },
      member.session
    );
    expect(refused.status).toBe(403);
    expect((await readStandingConfig(core, owner.session, key)).currentRevisionId).toBe(
      before.currentRevisionId
    );
    expect(ok(await core.call('workspace.read', { workspaceId }, member.session)).channels).toBe(
      'off'
    );
    await applyStandingConfig(
      core,
      owner.session,
      key,
      allow,
      before,
      'Allow Channels in this Workspace.'
    );
    expect(
      ok(await core.call('workspace.read', { workspaceId }, member.session)).channels
    ).toBeUndefined();
  } finally {
    await core.stop();
  }
}, 120_000);

it('refuses standing configuration for workspace.read alone and for a restricted User while keeping healthy siblings working', async () => {
  const { administrator, owner, member, outsider, workspaceId } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  const workspaceContainer = {
    owner: { kind: 'workspace' as const, workspaceId },
    kind: 'workspace' as const,
    id: workspaceId,
  };
  await arrangePolicy(dataRoot, administrator.userId, [
    {
      id: 'prohibit-member-workspace-configure-only',
      effect: 'prohibit',
      scope: {
        subjects: [{ kind: 'human', id: member.userId }],
        actions: ['workspace.configure'],
        resources: [{ kind: 'container', container: workspaceContainer }],
      },
      lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
    },
    restrictionOf(outsider.userId, ['api.call']),
  ]);
  const core = await startCore({ dataRoot, mode: 'server' });

  const wsKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const outsiderPrefsKey = {
    scopeKind: 'user' as const,
    ownerId: outsider.userId,
    kind: 'user.preferences',
    instanceId: 'default',
  };
  const ownerPrefsKey = {
    scopeKind: 'user' as const,
    ownerId: owner.userId,
    kind: 'user.preferences',
    instanceId: 'default',
  };

  // Both member (workspace.configure prohibited) and a workspace-readonly Token still hold workspace.read.
  ok(await core.call('workspace.read', { workspaceId }, member.session));
  const issuedReadOnly = await issueToken(core, administrator, owner, {
    scope: 'workspace-readonly',
    workspaceIds: [workspaceId],
  });
  const readOnlyBearer: Caller = { authorization: `Bearer ${issuedReadOnly.token}` };
  ok(await core.call('workspace.read', { workspaceId }, readOnlyBearer));

  const wsBefore = await readStandingConfig(core, administrator.session, wsKey);
  const wsCandidateText = JSON.stringify({
    ...(wsBefore.document ?? { schemaVersion: 2 }),
    knowledgeMaintenance: {
      enabled: false,
      schedule: { enabled: true },
      reviewRequiredPageIds: ['refused-readonly-marker'],
    },
  });
  for (const caller of [member.session, readOnlyBearer]) {
    for (const [op, input] of [
      ['config.read', { key: wsKey }],
      ['config.list', { scopeKind: 'workspace', ownerId: workspaceId }],
      ['config.list-revisions', { key: wsKey }],
      [
        'config.validate',
        {
          key: wsKey,
          expectedRevisionId: wsBefore.currentRevisionId,
          text: wsCandidateText,
          remove: false,
        },
      ],
      [
        'config.apply',
        {
          requestId: randomUUID(),
          key: wsKey,
          expectedReadSet: wsBefore.readSet,
          text: wsCandidateText,
          remove: false,
          reason: 'Must be refused without workspace.configure.',
        },
      ],
    ] as const) {
      const reply = await callBound(core, op, input, caller);
      expect(reply.status, op).toBe(403);
      expect(reply.body?.code, op).not.toBe('bound_input_conflict');
    }
  }
  const wsAfterRefusals = await readStandingConfig(core, administrator.session, wsKey);
  expect(wsAfterRefusals.currentRevisionId).toBe(wsBefore.currentRevisionId);

  // Restricted User is refused across all five operations on own user.preferences/default.
  const outsiderBefore = await readStandingConfig(core, administrator.session, outsiderPrefsKey);
  const outsiderCandidateText = JSON.stringify({
    ...(outsiderBefore.document ?? { schemaVersion: 1, workspaces: [] }),
    knowledgeMaintenance: {
      enabled: false,
      schedule: { enabled: true },
      reviewRequiredPageIds: ['refused-restricted-user-marker'],
    },
  });
  for (const [op, input] of [
    ['config.read', { key: outsiderPrefsKey }],
    ['config.list', { scopeKind: 'user', ownerId: outsider.userId }],
    ['config.list-revisions', { key: outsiderPrefsKey }],
    [
      'config.validate',
      {
        key: outsiderPrefsKey,
        expectedRevisionId: outsiderBefore.currentRevisionId,
        text: outsiderCandidateText,
        remove: false,
      },
    ],
    [
      'config.apply',
      {
        requestId: randomUUID(),
        key: outsiderPrefsKey,
        expectedReadSet: outsiderBefore.readSet,
        text: outsiderCandidateText,
        remove: false,
        reason: 'Must be refused for restricted User.',
      },
    ],
  ] as const) {
    const reply = await callBound(core, op, input, outsider.session);
    expect(reply.status, op).toBe(403);
    expect(reply.body?.code, op).not.toBe('bound_input_conflict');
  }
  const outsiderAfter = await readStandingConfig(core, administrator.session, outsiderPrefsKey);
  expect(outsiderAfter.currentRevisionId).toBe(outsiderBefore.currentRevisionId);

  // Healthy sibling controls: unrestricted owner reads and saves Workspace settings and own User preferences.
  const ownerWsReadReply = await core.call('config.read', { key: wsKey }, owner.session);
  expect(ownerWsReadReply.status).toBe(200);
  const ownerWs = await readStandingConfig(core, owner.session, wsKey);
  await applyStandingConfig(
    core,
    owner.session,
    wsKey,
    {
      ...(ownerWs.document ?? { schemaVersion: 2 }),
      knowledgeMaintenance: {
        enabled: false,
        schedule: { enabled: true },
        reviewRequiredPageIds: ['healthy-sibling-ws-page'],
      },
    },
    ownerWs,
    'Healthy sibling saves Workspace settings.'
  );
  const ownerPrefsReadReply = await core.call('config.read', { key: ownerPrefsKey }, owner.session);
  expect(ownerPrefsReadReply.status).toBe(200);
  const ownerPrefs = await readStandingConfig(core, owner.session, ownerPrefsKey);
  await applyStandingConfig(
    core,
    owner.session,
    ownerPrefsKey,
    {
      ...(ownerPrefs.document ?? { schemaVersion: 1, workspaces: [] }),
      knowledgeMaintenance: {
        enabled: false,
        schedule: { enabled: true },
        reviewRequiredPageIds: ['healthy-sibling-user-page'],
      },
    },
    ownerPrefs,
    'Healthy sibling saves own User preferences.'
  );
  await core.stop();
}, 120_000);

it('hides other owners from members and records the administrator editing another User’s preferences', async () => {
  const { administrator, owner, member, outsider, workspaceId } = team;
  const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });

  const wsMarker = 'secret-workspace-settings-marker-91c2';
  const userMarker = 'secret-owner-preferences-marker-44d8';
  const presentWsKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const absentWsId = 'ws_00000000-0000-7000-8000-000000000999';
  const absentWsKey = { ...presentWsKey, ownerId: absentWsId };

  const presentUserKey = {
    scopeKind: 'user' as const,
    ownerId: owner.userId,
    kind: 'user.preferences',
    instanceId: 'default',
  };
  const absentUserId = 'usr_00000000-0000-7000-8000-000000000999';
  const absentUserKey = { ...presentUserKey, ownerId: absentUserId };

  const wsSeed = await readStandingConfig(core, administrator.session, presentWsKey);
  const wsSaved = await applyStandingConfig(
    core,
    administrator.session,
    presentWsKey,
    {
      ...(wsSeed.document ?? { schemaVersion: 2 }),
      knowledgeMaintenance: {
        enabled: false,
        schedule: { enabled: true },
        reviewRequiredPageIds: [wsMarker],
      },
    },
    wsSeed,
    'Seed Workspace settings marker.'
  );
  const wsHead = await readStandingConfig(core, administrator.session, presentWsKey);

  // Cross-owner Workspace requests by outsider must produce identical refusals for present and absent Workspaces.
  const wsCases = (key: typeof presentWsKey) =>
    [
      ['config.read', { key }],
      ['config.list', { scopeKind: 'workspace', ownerId: key.ownerId }],
      ['config.list-revisions', { key }],
      [
        'config.validate',
        { key, expectedRevisionId: null, text: '{ malformed-jsonc', remove: false },
      ],
      [
        'config.apply',
        {
          requestId: randomUUID(),
          key,
          expectedReadSet: wsHead.readSet,
          text: JSON.stringify({ schemaVersion: 2 }),
          remove: false,
          reason: 'Cross-owner Workspace save must fail closed.',
        },
      ],
    ] as const;
  const presentWsCalls = wsCases(presentWsKey);
  const absentWsCalls = wsCases(absentWsKey);
  for (let i = 0; i < presentWsCalls.length; i += 1) {
    const [op, presentInput] = presentWsCalls[i]!;
    const [, absentInput] = absentWsCalls[i]!;
    const presentReply = await callBound(core, op, presentInput, outsider.session);
    const absentReply = await callBound(core, op, absentInput, outsider.session);
    expect(presentReply.status, op).toBe(403);
    expect(presentReply.body?.code, op).not.toBe('bound_input_conflict');
    expect(absentReply.status, op).toBe(presentReply.status);
    expect(presentReply.body, op).toEqual(absentReply.body);
    for (const secret of [wsMarker, wsSaved.currentRevisionId!, wsHead.targetGeneration]) {
      expect(presentReply.raw, op).not.toContain(secret);
    }
  }

  // Owner seeds own user.preferences/default with a distinctive marker.
  const ownerReadReply = await core.call('config.read', { key: presentUserKey }, owner.session);
  expect(ownerReadReply.status).toBe(200);
  const ownerSeed = await readStandingConfig(core, owner.session, presentUserKey);
  const ownerSaved = await applyStandingConfig(
    core,
    owner.session,
    presentUserKey,
    {
      ...(ownerSeed.document ?? { schemaVersion: 1, workspaces: [] }),
      knowledgeMaintenance: {
        enabled: false,
        schedule: { enabled: true },
        reviewRequiredPageIds: [userMarker],
      },
    },
    ownerSeed,
    'Seed owner User preferences marker.'
  );
  const ownerHead = await readStandingConfig(core, owner.session, presentUserKey);

  // Cross-owner User requests by member must produce identical refusals for present and absent Users.
  const userCases = (key: typeof presentUserKey) =>
    [
      ['config.read', { key }],
      ['config.list', { scopeKind: 'user', ownerId: key.ownerId }],
      ['config.list-revisions', { key }],
      [
        'config.validate',
        { key, expectedRevisionId: null, text: '{ malformed-jsonc', remove: false },
      ],
      [
        'config.apply',
        {
          requestId: randomUUID(),
          key,
          expectedReadSet: ownerHead.readSet,
          text: JSON.stringify({ schemaVersion: 1, workspaces: [] }),
          remove: false,
          reason: 'Cross-owner User save must fail closed.',
        },
      ],
    ] as const;
  const presentUserCalls = userCases(presentUserKey);
  const absentUserCalls = userCases(absentUserKey);
  for (let i = 0; i < presentUserCalls.length; i += 1) {
    const [op, presentInput] = presentUserCalls[i]!;
    const [, absentInput] = absentUserCalls[i]!;
    const presentReply = await callBound(core, op, presentInput, member.session);
    const absentReply = await callBound(core, op, absentInput, member.session);
    expect(presentReply.status, op).toBe(403);
    expect(presentReply.body?.code, op).not.toBe('bound_input_conflict');
    expect(absentReply.status, op).toBe(presentReply.status);
    expect(presentReply.body, op).toEqual(absentReply.body);
    for (const secret of [userMarker, ownerSaved.currentRevisionId!, ownerHead.targetGeneration]) {
      expect(presentReply.raw, op).not.toContain(secret);
    }
  }

  const adminOwnKey = { ...presentUserKey, ownerId: administrator.userId };
  const adminOwnHead = await readStandingConfig(core, administrator.session, adminOwnKey);
  const target = { scopeKind: 'user', ownerId: owner.userId } as const;
  const { manifest, files } = ok(
    await core.call('config.bundle-export', target, administrator.session)
  );
  const cleared = { schemaVersion: 1, workspaces: [] };
  const edit = {
    requestId: randomUUID(),
    key: presentUserKey,
    expectedReadSet: ownerHead.readSet,
    text: JSON.stringify(cleared),
    remove: false,
    reason: 'Administrator clears the owner preferences.',
  };
  const apply = (operation: string, input: Record<string, unknown>) =>
    callBound(core, operation, input, administrator.session);
  const changed = ok(await apply('config.apply', edit));
  expect(changed).toMatchObject({
    outcome: 'active',
    key: presentUserKey,
    predecessorId: ownerHead.currentRevisionId,
  });
  expect(changed.revisionId).not.toBe(ownerHead.currentRevisionId);
  expect(ok(await apply('config.apply', edit))).toMatchObject({
    replayed: true,
    revisionId: changed.revisionId,
  });
  const readOwner = async () =>
    ok(await core.call('config.read', { key: presentUserKey }, owner.session));
  const saved = await readOwner();
  expect(saved.currentRevisionId).toBe(changed.revisionId);
  expect(saved.document).toEqual(cleared);
  expect(saved.selectedRevision).toMatchObject({
    auditEventId: changed.auditEventId,
    decisionId: changed.decisionId,
  });

  const bundleRequestId = randomUUID();
  const { command, preview } = await reviewBundle(core, administrator.session, {
    ...target,
    manifest,
    files,
    requestId: bundleRequestId,
    expectedReadSets: { 'user.preferences/default': saved.readSet },
    reason: 'Administrator restores the owner preferences.',
  });
  expect(preview).toMatchObject({ dryRun: true, ...target, results: [{ key: presentUserKey }] });
  expect((await readOwner()).currentRevisionId).toBe(changed.revisionId);
  const restored = ok(await apply('config.bundle-apply', command));
  expect(restored).toMatchObject({ dryRun: false, ...target, results: [{ key: presentUserKey }] });
  expect(ok(await apply('config.bundle-apply', command))).toEqual(restored);
  const ownerAfter = await readOwner();
  expect(ownerAfter.currentRevisionId).toBe(restored.results[0].revisionId);
  expect(ownerAfter.selectedRevision.predecessorId).toBe(changed.revisionId);
  expect(ownerAfter.document).toEqual(ownerHead.document);

  const absentRequestId = randomUUID();
  const adminWriteAbsent = await callBound(
    core,
    'config.apply',
    {
      requestId: absentRequestId,
      key: absentUserKey,
      expectedReadSet: {
        expectedRevision: null,
        targetGeneration: ownerHead.targetGeneration,
        dependencies: [],
      },
      text: JSON.stringify({ schemaVersion: 1, workspaces: [] }),
      remove: false,
      reason: 'Administrator must not write absent User preferences.',
    },
    administrator.session
  );
  expect(adminWriteAbsent.status).toBe(403);
  expect(adminWriteAbsent.body?.code).not.toBe('bound_input_conflict');
  for (const secret of [userMarker, ownerSaved.currentRevisionId!, ownerHead.targetGeneration]) {
    expect(adminWriteAbsent.raw).not.toContain(secret);
  }
  expect(
    (await readStandingConfig(core, administrator.session, adminOwnKey)).currentRevisionId
  ).toBe(adminOwnHead.currentRevisionId);
  await applyStandingConfig(
    core,
    administrator.session,
    adminOwnKey,
    { ...(adminOwnHead.document ?? { schemaVersion: 1, workspaces: [] }) },
    adminOwnHead,
    'Administrator writes own preferences control.'
  );
  await core.stop();

  // The User database owns these events. The Server Audit list does not include them.
  const user = userTarget(core.dataRoot, owner.userId);
  try {
    const events = await getCoreStorageClient(core.dataRoot).read(
      user,
      auditStorageOperations.ops.list,
      {
        dbKey: user.dbKey,
        caller: CORE_CALLER,
      }
    );
    for (const [requestId, action, revision] of [
      [edit.requestId, 'config.apply', saved.selectedRevision],
      [bundleRequestId, 'config.bundle-apply', ownerAfter.selectedRevision],
    ] as const) {
      expect(
        events.filter((event) => event.requestId === requestId && event.outcome === 'succeeded')
      ).toMatchObject([
        {
          id: revision.auditEventId,
          permissionDecisionId: revision.decisionId,
          action,
          actor: { kind: 'user', id: administrator.userId },
          resource: `user:${owner.userId}:user.preferences:default`,
        },
      ]);
    }
    expect(
      events.some((event) => event.requestId === absentRequestId && event.outcome === 'succeeded')
    ).toBe(false);
  } finally {
    await shutdownCoreStorageClient(core.dataRoot);
  }
}, 120_000);

it('refuses standing configuration saves and replays after losing authority without changing state or leaking evidence', async () => {
  const { administrator, owner, member, outsider, workspaceId } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  let core = await startCore({ dataRoot, mode: 'server' });

  // 1. Workspace member commits R1, prepares R2 via read+validate, then loses membership before R2 save and R1 replay.
  const wsKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const wsMarker = 'member-committed-ws-evidence-71a4';
  const wsRead1Reply = await core.call('config.read', { key: wsKey }, member.session);
  expect(wsRead1Reply.status).toBe(200);
  const wsHead1 = await readStandingConfig(core, member.session, wsKey);
  const wsDoc1Text = JSON.stringify({
    ...(wsHead1.document ?? { schemaVersion: 2 }),
    knowledgeMaintenance: {
      enabled: false,
      schedule: { enabled: true },
      reviewRequiredPageIds: [wsMarker],
    },
  });
  const wsCommittedReqId = randomUUID();
  const wsCommittedPayload = {
    requestId: wsCommittedReqId,
    key: wsKey,
    expectedReadSet: wsHead1.readSet,
    text: wsDoc1Text,
    remove: false,
    reason: 'Member commits first Workspace settings revision.',
  };
  const wsCommitted = ok(
    await core.call('config.apply', wsCommittedPayload, member.session, wsCommittedReqId)
  ) as {
    outcome: string;
    revisionId: string;
    decisionId: string;
    auditEventId: string;
  };
  expect(wsCommitted.outcome).toBe('active');

  const wsHead2 = await readStandingConfig(core, member.session, wsKey);
  const wsDoc2Text = JSON.stringify({
    ...(wsHead2.document ?? { schemaVersion: 2 }),
    knowledgeMaintenance: {
      enabled: false,
      schedule: { enabled: true },
      reviewRequiredPageIds: ['member-post-removal-blocked'],
    },
  });
  expect(
    ok(
      await core.call(
        'config.validate',
        {
          key: wsKey,
          expectedRevisionId: wsHead2.currentRevisionId,
          text: wsDoc2Text,
          remove: false,
        },
        member.session
      )
    ).valid
  ).toBe(true);

  const decisionsBefore = ok(
    await core.call('permission.workspace-list', { workspaceId, limit: 100 }, owner.session)
  ).permissionDecisions as Array<{ decisionId: string; action: string; result: string }>;
  const auditsBefore = (
    ok(await core.call('audit.workspace-list', { workspaceId, limit: 100 }, owner.session))
      .auditEvents as Array<{ action: string; outcome: string; requestId?: string | null }>
  ).filter((event) => event.action === 'config.apply' && event.outcome === 'succeeded');

  await removeMember(core, workspaceId, owner, member);

  const wsLostReqId = randomUUID();
  const wsAfterLoss = await core.call(
    'config.apply',
    {
      requestId: wsLostReqId,
      key: wsKey,
      expectedReadSet: wsHead2.readSet,
      text: wsDoc2Text,
      remove: false,
      reason: 'Save after membership removal must fail.',
    },
    member.session,
    wsLostReqId
  );
  expect(wsAfterLoss.status).toBe(403);

  const wsAfter = await readStandingConfig(core, owner.session, wsKey);
  expect(wsAfter.currentRevisionId).toBe(wsCommitted.revisionId);
  const decisionsAfter = ok(
    await core.call('permission.workspace-list', { workspaceId, limit: 100 }, owner.session)
  ).permissionDecisions as Array<{ decisionId: string; action: string; result: string }>;
  expect(
    decisionsAfter.filter((d) => d.action === 'workspace.configure' && d.result === 'allow')
  ).toHaveLength(
    decisionsBefore.filter((d) => d.action === 'workspace.configure' && d.result === 'allow').length
  );
  const auditsAfter = (
    ok(await core.call('audit.workspace-list', { workspaceId, limit: 100 }, owner.session))
      .auditEvents as Array<{ action: string; outcome: string; requestId?: string | null }>
  ).filter((event) => event.action === 'config.apply' && event.outcome === 'succeeded');
  expect(auditsAfter).toHaveLength(auditsBefore.length);
  expect(auditsAfter.some((event) => event.requestId === wsLostReqId)).toBe(false);

  // Replay of committed R1 by the now-removed member must be refused with zero protected evidence.
  const wsReplay = await core.call(
    'config.apply',
    wsCommittedPayload,
    member.session,
    wsCommittedReqId
  );
  expect(wsReplay.status).toBe(403);
  for (const evidence of [
    wsCommitted.revisionId,
    wsCommitted.decisionId,
    wsCommitted.auditEventId,
    wsMarker,
  ]) {
    expect(wsReplay.raw).not.toContain(evidence);
  }

  // Healthy sibling control: owner still saves Workspace settings.
  await applyStandingConfig(
    core,
    owner.session,
    wsKey,
    {
      ...(wsAfter.document ?? { schemaVersion: 2 }),
      knowledgeMaintenance: {
        enabled: false,
        schedule: { enabled: true },
        reviewRequiredPageIds: ['owner-after-member-removal'],
      },
    },
    wsAfter,
    'Healthy sibling save after member removal.'
  );

  // 2. User commits U1, prepares U2 via read+validate, then loses api.call authority before U2 save and U1 replay.
  const userKey = {
    scopeKind: 'user' as const,
    ownerId: outsider.userId,
    kind: 'user.preferences',
    instanceId: 'default',
  };
  const userMarker = 'user-committed-prefs-evidence-88b3';
  const userHead1 = await readStandingConfig(core, outsider.session, userKey);
  const userDoc1Text = JSON.stringify({
    ...(userHead1.document ?? { schemaVersion: 1, workspaces: [] }),
    knowledgeMaintenance: {
      enabled: false,
      schedule: { enabled: true },
      reviewRequiredPageIds: [userMarker],
    },
  });
  const userCommittedReqId = randomUUID();
  const userCommittedPayload = {
    requestId: userCommittedReqId,
    key: userKey,
    expectedReadSet: userHead1.readSet,
    text: userDoc1Text,
    remove: false,
    reason: 'User commits first preferences revision.',
  };
  const userCommitted = ok(
    await core.call('config.apply', userCommittedPayload, outsider.session, userCommittedReqId)
  ) as {
    outcome: string;
    revisionId: string;
    decisionId: string;
    auditEventId: string;
  };
  expect(userCommitted.outcome).toBe('active');

  const userHead2 = await readStandingConfig(core, outsider.session, userKey);
  const userDoc2Text = JSON.stringify({
    ...(userHead2.document ?? { schemaVersion: 1, workspaces: [] }),
    knowledgeMaintenance: {
      enabled: false,
      schedule: { enabled: true },
      reviewRequiredPageIds: ['user-post-restriction-blocked'],
    },
  });
  expect(
    ok(
      await core.call(
        'config.validate',
        {
          key: userKey,
          expectedRevisionId: userHead2.currentRevisionId,
          text: userDoc2Text,
          remove: false,
        },
        outsider.session
      )
    ).valid
  ).toBe(true);

  await core.stop();
  await arrangePolicy(dataRoot, administrator.userId, [
    restrictionOf(outsider.userId, ['api.call']),
  ]);
  core = await startCore({ dataRoot, mode: 'server' });

  const userLostReqId = randomUUID();
  const userAfterLoss = await core.call(
    'config.apply',
    {
      requestId: userLostReqId,
      key: userKey,
      expectedReadSet: userHead2.readSet,
      text: userDoc2Text,
      remove: false,
      reason: 'Save after api.call restriction must fail.',
    },
    outsider.session,
    userLostReqId
  );
  expect(userAfterLoss.status).toBe(403);
  const userAfter = await readStandingConfig(core, administrator.session, userKey);
  expect(userAfter.currentRevisionId).toBe(userCommitted.revisionId);
  expect(JSON.stringify(userAfter.document)).toContain(userMarker);
  expect(JSON.stringify(userAfter.document)).not.toContain('user-post-restriction-blocked');

  const userReplay = await core.call(
    'config.apply',
    userCommittedPayload,
    outsider.session,
    userCommittedReqId
  );
  expect(userReplay.status).toBe(403);
  for (const evidence of [
    userCommitted.revisionId,
    userCommitted.decisionId,
    userCommitted.auditEventId,
    userMarker,
  ]) {
    expect(userReplay.raw).not.toContain(evidence);
  }

  // Healthy sibling User control: owner still saves own user.preferences/default.
  const ownerPrefsKey = {
    scopeKind: 'user' as const,
    ownerId: owner.userId,
    kind: 'user.preferences',
    instanceId: 'default',
  };
  const ownerPrefsHead = await readStandingConfig(core, owner.session, ownerPrefsKey);
  await applyStandingConfig(
    core,
    owner.session,
    ownerPrefsKey,
    {
      ...(ownerPrefsHead.document ?? { schemaVersion: 1, workspaces: [] }),
      knowledgeMaintenance: {
        enabled: false,
        schedule: { enabled: true },
        reviewRequiredPageIds: ['owner-user-after-outsider-disable'],
      },
    },
    ownerPrefsHead,
    'Healthy sibling User save after another User was disabled.'
  );
  await core.stop();
}, 120_000);

// A-POL-60, A-POL-63, A-POL-74, A-POL-75: schema-valid Workspace bundle off-to-allow authority.
it('enforces administrator and workspace.configure authority on a Workspace bundle off-to-allow settings change including protected replay', async () => {
  const { administrator, owner, member, workspaceId } = team;
  const wsSettingsKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const workspaceContainer = {
    owner: { kind: 'workspace' as const, workspaceId },
    kind: 'workspace' as const,
    id: workspaceId,
  };
  const prohibitAdminConfigure = [
    {
      id: 'prohibit-admin-workspace-bundle-configure',
      effect: 'prohibit' as const,
      scope: {
        subjects: [{ kind: 'human' as const, id: administrator.userId }],
        actions: ['workspace.configure' as const],
        resources: [{ kind: 'container' as const, container: workspaceContainer }],
      },
      lifetime: {
        anchor: { owner: { kind: 'server' as const }, kind: 'server' as const, id: 'server' },
      },
    },
  ];

  // Build a real schema-valid Workspace bundle with Channels allowed (channels omitted) via public config.bundle-export.
  const dataRoot = await copyRoot(team.dataRoot);
  let core = await startCore({ dataRoot, mode: 'server' });
  const initialHead = await readStandingConfig(core, administrator.session, wsSettingsKey);
  const { channels: _omitChannels, ...allowDoc } = (initialHead.document ?? {
    schemaVersion: 2,
  }) as Record<string, unknown>;
  await applyStandingConfig(
    core,
    administrator.session,
    wsSettingsKey,
    { schemaVersion: 2, ...allowDoc },
    initialHead,
    'Ensure Channels allowed before exporting schema-valid Workspace bundle.'
  );
  const exported = ok(
    await core.call(
      'config.bundle-export',
      { scopeKind: 'workspace', ownerId: workspaceId },
      administrator.session
    )
  ) as {
    manifest: { documents: Array<{ kind: string; instanceId: string }> };
    files: Record<string, string>;
  };
  expect(
    exported.manifest.documents.some(
      (doc) => doc.kind === 'workspace.settings' && doc.instanceId === 'default'
    )
  ).toBe(true);

  // Move live workspace.settings/default to channels: 'off' so the bundle performs an off-to-allow change.
  const allowHead = await readStandingConfig(core, administrator.session, wsSettingsKey);
  await applyStandingConfig(
    core,
    administrator.session,
    wsSettingsKey,
    { ...(allowHead.document ?? { schemaVersion: 2 }), channels: 'off' },
    allowHead,
    'Set channels off before Workspace bundle apply.'
  );
  const offHead = await readStandingConfig(core, administrator.session, wsSettingsKey);
  expect(offHead.document?.channels).toBe('off');

  const workspaceBundle = async (server: Core, reason: string, requestId: string) => {
    const expectedReadSets: Record<string, ConfigReadSet> = {};
    for (const { kind, instanceId } of exported.manifest.documents) {
      const head = await readStandingConfig(server, administrator.session, {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind,
        instanceId,
      });
      expectedReadSets[`${kind}/${instanceId}`] = head.readSet;
    }
    return (
      await reviewBundle(server, administrator.session, {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        manifest: exported.manifest,
        files: exported.files,
        expectedReadSets,
        reason,
        requestId,
      })
    ).command;
  };
  const bundleReqId = randomUUID();
  const bundlePayload = await workspaceBundle(
    core,
    'Enable Channels through Workspace bundle.',
    bundleReqId
  );

  // (1) Non-admin Workspace member (even with workspace.configure) is refused at authorization (403, not 400).
  const memberBundleReply = await callBound(
    core,
    'config.bundle-apply',
    { ...bundlePayload, requestId: randomUUID() },
    member.session
  );
  expect(memberBundleReply.status).toBe(403);
  expect(memberBundleReply.body?.code).not.toBe('bound_input_conflict');
  const memberDryRunReply = await callBound(
    core,
    'config.bundle-apply',
    { ...bundlePayload, dryRun: true, requestId: randomUUID() },
    member.session
  );
  expect(memberDryRunReply.status).toBe(403);
  expect(memberDryRunReply.body?.code).not.toBe('bound_input_conflict');
  const afterMemberRefusal = await readStandingConfig(core, administrator.session, wsSettingsKey);
  expect(afterMemberRefusal.currentRevisionId).toBe(offHead.currentRevisionId);
  expect(afterMemberRefusal.document?.channels).toBe('off');

  // (2) Authorized administrator succeeds with a linked workspace.configure decision for this Workspace.
  const adminBundleReply = await core.call(
    'config.bundle-apply',
    bundlePayload,
    administrator.session,
    bundleReqId
  );
  expect(adminBundleReply.status).toBe(200);
  const adminBundle = adminBundleReply.body as {
    missingBindings: string[];
    results: Array<{ key: { kind: string; instanceId: string }; revisionId: string | null }>;
  };
  expect(adminBundle.missingBindings).toEqual([]);
  const settingsResult = adminBundle.results.find(
    (entry) => entry.key.kind === 'workspace.settings' && entry.key.instanceId === 'default'
  );
  expect(settingsResult?.revisionId).toMatch(/^sha256:/);
  const afterAdminApply = await readStandingConfig(core, administrator.session, wsSettingsKey);
  expect(afterAdminApply.currentRevisionId).toBe(settingsResult!.revisionId);
  expect(afterAdminApply.document?.channels).toBeUndefined();

  const bundleAudits = ok(
    await core.call('audit.workspace-list', { workspaceId, limit: 100 }, administrator.session)
  ) as {
    auditEvents: Array<{
      id: string;
      action: string;
      outcome: string;
      requestId?: string | null;
      permissionDecisionId?: string | null;
    }>;
  };
  const bundleAudit = bundleAudits.auditEvents.find(
    (event) =>
      event.action === 'config.bundle-apply' &&
      event.outcome === 'succeeded' &&
      event.requestId === bundleReqId
  );
  expect(bundleAudit?.permissionDecisionId).toBeTruthy();
  const bundleDecision = ok(
    await core.call(
      'permission.decision-read',
      { workspaceId, decisionId: bundleAudit!.permissionDecisionId! },
      administrator.session
    )
  );
  expect(bundleDecision.permissionDecision).toMatchObject({
    decisionId: bundleAudit!.permissionDecisionId,
    workspaceId,
    action: 'workspace.configure',
    result: 'allow',
    auditEventId: bundleAudit!.id,
  });

  // (3a) Current workspace.configure restriction refuses protected replay of the committed bundle.
  await core.stop();
  await arrangePolicy(dataRoot, administrator.userId, prohibitAdminConfigure);
  core = await startCore({ dataRoot, mode: 'server' });
  const restrictedReplay = await core.call(
    'config.bundle-apply',
    bundlePayload,
    administrator.session,
    bundleReqId
  );
  expect(restrictedReplay.status).toBe(403);
  for (const evidence of [
    settingsResult!.revisionId!,
    bundleAudit!.id,
    bundleAudit!.permissionDecisionId!,
  ]) {
    expect(restrictedReplay.raw).not.toContain(evidence);
  }
  await core.stop();

  // (3b) Current workspace.configure restriction refuses initial publication of the off-to-allow bundle.
  const restrictedRoot = await copyRoot(team.dataRoot);
  const setupCore = await startCore({ dataRoot: restrictedRoot, mode: 'server' });
  const setupHead = await readStandingConfig(setupCore, administrator.session, wsSettingsKey);
  await applyStandingConfig(
    setupCore,
    administrator.session,
    wsSettingsKey,
    { ...(setupHead.document ?? { schemaVersion: 2 }), channels: 'off' },
    setupHead,
    'Seed channels off before restricted Workspace bundle apply.'
  );
  const restrictedOffHead = await readStandingConfig(
    setupCore,
    administrator.session,
    wsSettingsKey
  );
  const restrictedFirstReqId = randomUUID();
  const restrictedInput = await workspaceBundle(
    setupCore,
    'Must be refused under workspace.configure restriction.',
    restrictedFirstReqId
  );
  await setupCore.stop();

  await arrangePolicy(restrictedRoot, administrator.userId, prohibitAdminConfigure);
  const restrictedCore = await startCore({ dataRoot: restrictedRoot, mode: 'server' });
  const restrictedDecisionsBefore = (
    ok(
      await restrictedCore.call(
        'permission.workspace-list',
        { workspaceId, limit: 100 },
        owner.session
      )
    ).permissionDecisions as Array<{ action: string; result: string }>
  ).filter((d) => d.action === 'workspace.configure' && d.result === 'allow');
  const restrictedAuditsBefore = (
    ok(
      await restrictedCore.call('audit.workspace-list', { workspaceId, limit: 100 }, owner.session)
    ).auditEvents as Array<{ action: string; outcome: string }>
  ).filter((event) => event.action === 'config.bundle-apply' && event.outcome === 'succeeded');

  const restrictedFirst = await restrictedCore.call(
    'config.bundle-apply',
    restrictedInput,
    administrator.session,
    restrictedFirstReqId
  );
  expect(restrictedFirst.status).toBe(403);

  const afterRestrictedFirst = await readStandingConfig(
    restrictedCore,
    owner.session,
    wsSettingsKey
  );
  expect(afterRestrictedFirst.currentRevisionId).toBe(restrictedOffHead.currentRevisionId);
  expect(afterRestrictedFirst.document?.channels).toBe('off');
  const restrictedDecisionsAfter = (
    ok(
      await restrictedCore.call(
        'permission.workspace-list',
        { workspaceId, limit: 100 },
        owner.session
      )
    ).permissionDecisions as Array<{ action: string; result: string }>
  ).filter((d) => d.action === 'workspace.configure' && d.result === 'allow');
  expect(restrictedDecisionsAfter).toHaveLength(restrictedDecisionsBefore.length);
  const restrictedAuditsAfter = (
    ok(
      await restrictedCore.call('audit.workspace-list', { workspaceId, limit: 100 }, owner.session)
    ).auditEvents as Array<{ action: string; outcome: string }>
  ).filter((event) => event.action === 'config.bundle-apply' && event.outcome === 'succeeded');
  expect(restrictedAuditsAfter).toHaveLength(restrictedAuditsBefore.length);
  await restrictedCore.stop();
}, 120_000);

// Subscription configuration follows supply: a signed-in administrator or a delegated administrator Token.
it('admits a delegated administrator to subscription publication and refuses an administrator Token without that permission', async () => {
  const { administrator } = team;
  const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
  const delegatedOperator = await openOperator(core, administrator);
  const plainIssued = ok(
    await core.call(
      'token.create',
      {
        scope: 'server-admin',
        workspaceIds: [],
        ownerUserId: administrator.userId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      administrator.session
    )
  ) as { token: string };
  const plainAdmin: Caller = { authorization: `Bearer ${plainIssued.token}` };

  const subInstanceId = formatSubscriptionInstanceId('openai-codex', 'primary');
  const subKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'subscription',
    instanceId: subInstanceId,
  };
  const subDoc1 = {
    schemaVersion: 1,
    subscriptionProviderId: 'openai-codex',
    accountSlotId: 'primary',
    displayName: 'Primary Codex',
  };
  const subDoc1Text = JSON.stringify(subDoc1, null, 2);
  const subBefore = await readStandingConfig(core, administrator.session, subKey);

  // Single config.apply: an administrator Token without supply permission is refused before write.
  const delegatedSingle = await callBound(
    core,
    'config.apply',
    {
      requestId: randomUUID(),
      key: subKey,
      expectedReadSet: subBefore.readSet,
      text: subDoc1Text,
      remove: false,
      reason: 'An administrator Token without supply permission must not publish subscription.',
    },
    plainAdmin
  );
  expect(delegatedSingle.status).toBe(403);
  expect(delegatedSingle.body?.code).toBe('supply_delegation_required');
  expect(String(delegatedSingle.body?.message)).not.toMatch(/Workspace/);
  expect((await readStandingConfig(core, administrator.session, subKey)).currentRevisionId).toBe(
    subBefore.currentRevisionId
  );

  // Human administrator succeeds on single config.apply, and replay checks current identity class.
  const subSingleReqId = randomUUID();
  const subSinglePayload = {
    requestId: subSingleReqId,
    key: subKey,
    expectedReadSet: subBefore.readSet,
    text: subDoc1Text,
    remove: false,
    reason: 'Human administrator publishes subscription.',
  };
  const humanSingle = ok(
    await core.call('config.apply', subSinglePayload, administrator.session, subSingleReqId)
  ) as {
    outcome: string;
    revisionId: string;
    decisionId: string;
    auditEventId: string;
  };
  expect(humanSingle.outcome).toBe('active');

  const delegatedSingleReplay = await core.call(
    'config.apply',
    subSinglePayload,
    plainAdmin,
    subSingleReqId
  );
  expect(delegatedSingleReplay.status).toBe(403);
  for (const secret of [
    humanSingle.revisionId,
    humanSingle.decisionId,
    humanSingle.auditEventId,
    'Primary Codex',
  ]) {
    expect(delegatedSingleReplay.raw).not.toContain(secret);
  }
  const humanSingleReplay = ok(
    await core.call('config.apply', subSinglePayload, administrator.session, subSingleReqId)
  ) as { revisionId: string };
  expect(humanSingleReplay.revisionId).toBe(humanSingle.revisionId);

  // Export a schema-valid Server bundle containing only this subscription document.
  const exported = ok(
    await core.call(
      'config.bundle-export',
      { scopeKind: 'server', ownerId: 'server' },
      administrator.session
    )
  ) as {
    manifest: {
      schemaVersion: number;
      scopeKind: string;
      ownerId: string;
      exportedAt: string;
      documents: Array<{ kind: string; instanceId: string; path: string }>;
    };
    files: Record<string, string>;
  };
  const subEntry = exported.manifest.documents.find(
    (doc) => doc.kind === 'subscription' && doc.instanceId === subInstanceId
  );
  expect(subEntry).toBeTruthy();
  const subManifest = { ...exported.manifest, documents: [subEntry!] };
  const subFiles = { [subEntry!.path]: exported.files[subEntry!.path]! };

  // Move live subscription to a distinct displayName so the bundle commit performs a real change.
  const afterSingle = await readStandingConfig(core, administrator.session, subKey);
  await applyStandingConfig(
    core,
    administrator.session,
    subKey,
    { ...subDoc1, displayName: 'Updated Before Bundle' },
    afterSingle,
    'Update subscription before Server bundle apply.'
  );
  const beforeBundle = await readStandingConfig(core, administrator.session, subKey);
  const subBundleReqId = randomUUID();
  const { command: subBundlePayload, preview: humanPreview } = await reviewBundle(
    core,
    delegatedOperator,
    {
      expectedReadSets: { [`subscription/${subInstanceId}`]: beforeBundle.readSet },
      scopeKind: 'server' as const,
      ownerId: 'server',
      manifest: subManifest,
      files: subFiles,
      dryRun: false,
      reason: 'Apply Server bundle carrying subscription.',
      requestId: subBundleReqId,
    }
  );

  // Server preview (dryRun: true) and commit (dryRun: false) checked separately.
  const plainSubPreview = await callBound(
    core,
    'config.bundle-apply',
    { ...subBundlePayload, dryRun: true, requestId: randomUUID() },
    plainAdmin
  );
  expect(plainSubPreview.status).toBe(403);
  expect(plainSubPreview.body?.code).toBe('supply_delegation_required');
  const plainSubCommit = await callBound(
    core,
    'config.bundle-apply',
    { ...subBundlePayload, requestId: randomUUID() },
    plainAdmin
  );
  expect(plainSubCommit.status).toBe(403);
  expect(plainSubCommit.body?.code).toBe('supply_delegation_required');
  expect((await readStandingConfig(core, administrator.session, subKey)).currentRevisionId).toBe(
    beforeBundle.currentRevisionId
  );

  expect(humanPreview.dryRun).toBe(true);
  expect(humanPreview.missingBindings).toEqual([]);
  expect((await readStandingConfig(core, administrator.session, subKey)).currentRevisionId).toBe(
    beforeBundle.currentRevisionId
  );

  const humanCommit = ok(
    await core.call('config.bundle-apply', subBundlePayload, administrator.session, subBundleReqId)
  ) as {
    dryRun: boolean;
    missingBindings: string[];
    results: Array<{ revisionId: string | null }>;
  };
  expect(humanCommit.dryRun).toBe(false);
  expect(humanCommit.missingBindings).toEqual([]);
  const committedBundleRev = humanCommit.results[0]?.revisionId;
  expect(committedBundleRev).toMatch(/^sha256:/);
  expect(
    (await readStandingConfig(core, administrator.session, subKey)).document?.displayName
  ).toBe('Primary Codex');

  // Replay of committed bundle: plain admin Token refused with zero evidence; human replays cleanly.
  const plainBundleReplay = await core.call(
    'config.bundle-apply',
    subBundlePayload,
    plainAdmin,
    subBundleReqId
  );
  expect(plainBundleReplay.status).toBe(403);
  expect(plainBundleReplay.body?.code).toBe('supply_delegation_required');
  expect(plainBundleReplay.raw).not.toContain(committedBundleRev!);
  expect(plainBundleReplay.raw).not.toContain('Primary Codex');
  const humanBundleReplay = ok(
    await core.call('config.bundle-apply', subBundlePayload, administrator.session, subBundleReqId)
  ) as { results: Array<{ revisionId: string | null }> };
  expect(humanBundleReplay.results[0]?.revisionId).toBe(committedBundleRev);
  await core.stop();
}, 120_000);

it('lets a delegated administrator set up a subscription account and keeps spending with the signed-in person', async () => {
  const { administrator } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const delegated = await openOperator(core, administrator);
  const plainIssued = ok(
    await core.call(
      'token.create',
      {
        scope: 'server-admin',
        workspaceIds: [],
        ownerUserId: administrator.userId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      administrator.session
    )
  ) as { token: string };
  const plainAdmin: Caller = { authorization: `Bearer ${plainIssued.token}` };
  const readSet = (
    await readStandingConfig(core, administrator.session, {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'subscription',
      instanceId: formatSubscriptionInstanceId('xai', 'agent-slot'),
    })
  ).readSet;
  const create = {
    expectedReadSet: readSet,
    subscriptionProviderId: 'xai',
    accountSlotId: 'agent-slot',
    displayName: 'Agent slot',
  };
  const refused = await core.call('provider-subscription.account-create', create, plainAdmin);
  expect(refused.status).toBe(403);
  expect(refused.body?.code).toBe('supply_delegation_required');
  expect(String(refused.body?.message)).not.toMatch(/Workspace/);
  const created = ok(
    await core.call('provider-subscription.account-create', create, delegated)
  ) as { status: string };
  expect(created.status).toBe('logged_out');
  const byPerson = ok(
    await core.call(
      'provider-subscription.account-create',
      {
        ...create,
        accountSlotId: 'person-slot',
        expectedReadSet: (
          await readStandingConfig(core, administrator.session, {
            scopeKind: 'server',
            ownerId: 'server',
            kind: 'subscription',
            instanceId: formatSubscriptionInstanceId('xai', 'person-slot'),
          })
        ).readSet,
      },
      administrator.session
    )
  ) as { status: string };
  expect(byPerson.status).toBe('logged_out');
  const spendKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'subscription',
    instanceId: formatSubscriptionInstanceId('openai-codex', 'spend'),
  } as const;
  const spend = ok(
    await core.call(
      'provider-subscription.account-create',
      {
        expectedReadSet: (await readStandingConfig(core, administrator.session, spendKey)).readSet,
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'spend',
        displayName: 'Spend',
      },
      delegated
    )
  ) as { status: string };
  expect(spend.status).toBe('logged_out');
  const codexReadSet = (await readStandingConfig(core, administrator.session, spendKey)).readSet;
  for (const [operation, input] of [
    [
      'provider-subscription.account-use-reset',
      {
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'spend',
        redeemRequestId: randomUUID(),
      },
    ],
    [
      'provider-subscription.codex-settings',
      {
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'spend',
        settings: { codexUseCredits: false },
        expectedReadSet: codexReadSet,
      },
    ],
    [
      'provider-subscription.login-import',
      {
        subscriptionProviderId: 'xai',
        accountSlotId: 'agent-slot',
        credential: { type: 'oauth', access: 'a', refresh: 'b', expires: 1 },
      },
    ],
  ] as const) {
    const denied = await core.call(operation, input, delegated);
    expect(denied.status, operation).toBe(403);
    expect(denied.body?.code, operation).toBe('human_session_required');
    expect(String(denied.body?.message), operation).not.toMatch(/manage supply/);
  }
  await core.stop();
}, 120_000);

it('keeps Codex subscription spending choices with a signed-in person across single apply, bundle apply, rollback, and replay while letting a delegated administrator publish unchanged settings', async () => {
  const { administrator } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const delegated = await openOperator(core, administrator);

  const primaryInstance = formatSubscriptionInstanceId('openai-codex', 'primary');
  const primaryKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'subscription' as const,
    instanceId: primaryInstance,
  };
  const siblingInstance = formatSubscriptionInstanceId('xai', 'sibling');
  const siblingKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'subscription' as const,
    instanceId: siblingInstance,
  };
  const freshInstance = formatSubscriptionInstanceId('openai-codex', 'fresh-non-default');
  const freshKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'subscription' as const,
    instanceId: freshInstance,
  };

  // Seed initial slot with default spending values as a signed-in person (rev1), then set explicit
  // codexAutoUseWeeklyReset: false as a signed-in person (rev2) so we can test both omission and rollback.
  const baseBefore = await readStandingConfig(core, administrator.session, primaryKey);
  const rev1Doc = {
    schemaVersion: 1,
    subscriptionProviderId: 'openai-codex',
    accountSlotId: 'primary',
    displayName: 'Primary v1',
    codexAutoUseWeeklyReset: true,
    codexAutoUseExpiringReset: true,
    codexUseCredits: false,
  };
  const rev1 = ok(
    await callBound(
      core,
      'config.apply',
      {
        requestId: randomUUID(),
        key: primaryKey,
        expectedReadSet: baseBefore.readSet,
        text: JSON.stringify(rev1Doc, null, 2),
        remove: false,
        reason: 'Create initial Codex slot.',
      },
      administrator.session
    )
  ) as { revisionId: string };

  const afterRev1 = await readStandingConfig(core, administrator.session, primaryKey);
  const humanSpendReqId = randomUUID();
  const rev2Doc = {
    ...rev1Doc,
    displayName: 'Primary v2',
    codexAutoUseWeeklyReset: false,
  };
  const humanSinglePayload = {
    requestId: humanSpendReqId,
    key: primaryKey,
    expectedReadSet: afterRev1.readSet,
    text: JSON.stringify(rev2Doc, null, 2),
    remove: false,
    reason: 'Disable automatic weekly reset as human.',
  };
  ok(await callBound(core, 'config.apply', humanSinglePayload, administrator.session));
  const afterRev2 = await readStandingConfig(core, administrator.session, primaryKey);

  // 1. Single config.apply with delegated Token: unrelated displayName change preserving explicit false commits!
  const agentSingleDoc = {
    ...rev2Doc,
    displayName: 'Primary renamed by agent',
  };
  const agentSingleRes = ok(
    await callBound(
      core,
      'config.apply',
      {
        requestId: randomUUID(),
        key: primaryKey,
        expectedReadSet: afterRev2.readSet,
        text: JSON.stringify(agentSingleDoc, null, 2),
        remove: false,
        reason: 'Rename slot without changing spending settings.',
      },
      delegated
    )
  ) as { revisionId: string };
  const afterAgentSingle = await readStandingConfig(core, administrator.session, primaryKey);
  expect(afterAgentSingle.currentRevisionId).toBe(agentSingleRes.revisionId);
  expect(afterAgentSingle.document).toMatchObject({
    displayName: 'Primary renamed by agent',
    codexAutoUseWeeklyReset: false,
    codexAutoUseExpiringReset: true,
    codexUseCredits: false,
  });

  const buildServerBundle = (
    entries: readonly { readonly instanceId: string; readonly path: string; readonly doc: object }[]
  ) => {
    const files: Record<string, string> = {};
    const documents = entries.map(({ instanceId, path, doc }) => {
      const text = JSON.stringify(doc, null, 2);
      files[path] = text;
      return {
        kind: 'subscription' as const,
        instanceId,
        path,
        documentVersion: 1,
        byteLength: Buffer.byteLength(text, 'utf8'),
        digest: `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`,
      };
    });
    return {
      manifest: { schemaVersion: 1, scopeKind: 'server' as const, documents },
      files,
    };
  };

  // 2. Bundle config.bundle-apply with delegated Token: unchanged spending values really commit!
  const siblingBefore = await readStandingConfig(core, administrator.session, siblingKey);
  const agentBundleDoc = { ...agentSingleDoc, displayName: 'Primary bundled by agent' };
  const siblingDoc = {
    schemaVersion: 1,
    subscriptionProviderId: 'xai',
    accountSlotId: 'sibling',
    displayName: 'Sibling v1',
  };
  const { manifest: allowedManifest, files: allowedFiles } = buildServerBundle([
    { instanceId: primaryInstance, path: 'primary.json', doc: agentBundleDoc },
    { instanceId: siblingInstance, path: 'sibling.json', doc: siblingDoc },
  ]);
  const allowedBundleReqId = randomUUID();
  const { command: allowedBundle } = await reviewBundle(core, delegated, {
    expectedReadSets: {
      [`subscription/${primaryInstance}`]: afterAgentSingle.readSet,
      [`subscription/${siblingInstance}`]: siblingBefore.readSet,
    },
    scopeKind: 'server' as const,
    ownerId: 'server',
    manifest: allowedManifest,
    files: allowedFiles,
    dryRun: false,
    requestId: allowedBundleReqId,
    reason: 'Update display names via bundle.',
  });
  ok(await core.call('config.bundle-apply', allowedBundle, delegated, allowedBundleReqId));
  // Delegated Token can legitimately replay its own non-spending bundle commit.
  ok(await core.call('config.bundle-apply', allowedBundle, delegated, allowedBundleReqId));
  const afterAgentBundle = await readStandingConfig(core, administrator.session, primaryKey);
  const afterSiblingBundle = await readStandingConfig(core, administrator.session, siblingKey);
  expect(afterAgentBundle.document).toMatchObject({
    displayName: 'Primary bundled by agent',
    codexAutoUseWeeklyReset: false,
    codexAutoUseExpiringReset: true,
    codexUseCredits: false,
  });
  expect(afterSiblingBundle.document).toMatchObject({ displayName: 'Sibling v1' });

  // 3. Delegated Token refused on single config.apply when changing codexUseCredits.
  const changeCredits = await callBound(
    core,
    'config.apply',
    {
      requestId: randomUUID(),
      key: primaryKey,
      expectedReadSet: afterAgentBundle.readSet,
      text: JSON.stringify({ ...agentBundleDoc, codexUseCredits: true }, null, 2),
      remove: false,
      reason: 'Attempt to enable credits with token.',
    },
    delegated
  );
  expect(changeCredits.status).toBe(403);
  expect(changeCredits.body).toMatchObject({
    code: 'human_session_required',
    message: 'Only a signed-in person can change Use credits.',
  });

  // 4. Delegated Token refused when omitting codexAutoUseWeeklyReset after explicit false (omission reverts to default true).
  const omittedWeekly = {
    schemaVersion: 1,
    subscriptionProviderId: 'openai-codex',
    accountSlotId: 'primary',
    displayName: 'Primary omitting weekly',
    codexAutoUseExpiringReset: true,
    codexUseCredits: false,
  };
  const omitRefused = await callBound(
    core,
    'config.apply',
    {
      requestId: randomUUID(),
      key: primaryKey,
      expectedReadSet: afterAgentBundle.readSet,
      text: JSON.stringify(omittedWeekly, null, 2),
      remove: false,
      reason: 'Attempt to omit explicit false weekly reset.',
    },
    delegated
  );
  expect(omitRefused.status).toBe(403);
  expect(omitRefused.body).toMatchObject({
    code: 'human_session_required',
    message: 'Only a signed-in person can change Auto-use weekly reset.',
  });

  // 5. Delegated Token refused when creating a new slot with a non-default spending value.
  const freshBefore = await readStandingConfig(core, administrator.session, freshKey);
  const newNonDefault = await callBound(
    core,
    'config.apply',
    {
      requestId: randomUUID(),
      key: freshKey,
      expectedReadSet: freshBefore.readSet,
      text: JSON.stringify(
        {
          schemaVersion: 1,
          subscriptionProviderId: 'openai-codex',
          accountSlotId: 'fresh-non-default',
          displayName: 'Fresh',
          codexUseCredits: true,
        },
        null,
        2
      ),
      remove: false,
      reason: 'Attempt to create slot with credits enabled.',
    },
    delegated
  );
  expect(newNonDefault.status).toBe(403);
  expect(newNonDefault.body).toMatchObject({
    code: 'human_session_required',
    message: 'Only a signed-in person can change Use credits.',
  });
  expect(
    (await readStandingConfig(core, administrator.session, freshKey)).currentRevisionId
  ).toBeNull();

  // 6. Delegated Token refused when rolling back to rev1 where codexAutoUseWeeklyReset was true.
  const rollbackRefused = await callBound(
    core,
    'config.apply',
    {
      requestId: randomUUID(),
      key: primaryKey,
      expectedReadSet: afterAgentBundle.readSet,
      text: JSON.stringify(rev1Doc, null, 2),
      remove: false,
      rollbackSourceRevisionId: rev1.revisionId,
      reason: 'Attempt rollback that flips weekly reset back to true.',
    },
    delegated
  );
  expect(rollbackRefused.status).toBe(403);
  expect(rollbackRefused.body).toMatchObject({
    code: 'human_session_required',
    message: 'Only a signed-in person can change Auto-use weekly reset.',
  });
  expect(
    (await readStandingConfig(core, administrator.session, primaryKey)).currentRevisionId
  ).toBe(afterAgentBundle.currentRevisionId);

  // 7. Delegated Token refused when replaying the human's earlier spending-changing single config.apply.
  const singleReplayRefused = await core.call(
    'config.apply',
    humanSinglePayload,
    delegated,
    humanSpendReqId
  );
  expect(singleReplayRefused.status).toBe(403);
  expect(singleReplayRefused.body).toMatchObject({
    code: 'human_session_required',
    message: 'Only a signed-in person can change Auto-use weekly reset.',
  });

  // 8. Delegated Token refused as a whole on bundle apply when one member changes codexAutoUseExpiringReset.
  const { manifest: spendingManifest, files: spendingFiles } = buildServerBundle([
    {
      instanceId: primaryInstance,
      path: 'primary.json',
      doc: { ...agentBundleDoc, codexAutoUseExpiringReset: false },
    },
    {
      instanceId: siblingInstance,
      path: 'sibling.json',
      doc: { ...siblingDoc, displayName: 'Should not commit' },
    },
  ]);
  const humanBundleReqId = randomUUID();
  const { command: spendingBundle } = await reviewBundle(core, administrator.session, {
    expectedReadSets: {
      [`subscription/${primaryInstance}`]: afterAgentBundle.readSet,
      [`subscription/${siblingInstance}`]: afterSiblingBundle.readSet,
    },
    scopeKind: 'server' as const,
    ownerId: 'server',
    manifest: spendingManifest,
    files: spendingFiles,
    dryRun: false,
    requestId: humanBundleReqId,
    reason: 'Disable expiring reset alongside sibling change.',
  });
  const bundleRefused = await callBound(
    core,
    'config.bundle-apply',
    { ...spendingBundle, requestId: randomUUID() },
    delegated
  );
  expect(bundleRefused.status).toBe(403);
  expect(bundleRefused.body).toMatchObject({
    code: 'human_session_required',
    message: 'Only a signed-in person can change Auto-use expiring reset.',
  });
  // Neither bundle member committed.
  expect(
    (await readStandingConfig(core, administrator.session, primaryKey)).currentRevisionId
  ).toBe(afterAgentBundle.currentRevisionId);
  expect(
    (await readStandingConfig(core, administrator.session, siblingKey)).currentRevisionId
  ).toBe(afterSiblingBundle.currentRevisionId);

  // 9. Signed-in human commits that bundle; delegated Token replaying that human bundle is refused too.
  ok(
    await core.call('config.bundle-apply', spendingBundle, administrator.session, humanBundleReqId)
  );
  const bundleReplayRefused = await core.call(
    'config.bundle-apply',
    spendingBundle,
    delegated,
    humanBundleReqId
  );
  expect(bundleReplayRefused.status).toBe(403);
  expect(bundleReplayRefused.body).toMatchObject({
    code: 'human_session_required',
    message: 'Only a signed-in person can change Auto-use expiring reset.',
  });

  await core.stop();
}, 120_000);

it('explains that importing an existing login works only on the server machine without sending callers to the Web', async () => {
  const { administrator, member } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const delegated = await openOperator(core, administrator);

  const importInput = {
    subscriptionProviderId: 'xai',
    accountSlotId: 'primary',
    credential: { type: 'oauth', access: 'a', refresh: 'b', expires: 1 },
  };
  const expectedMessage =
    "An existing login can be brought in only on the server's own machine. You can start a new sign-in for this account instead.";

  const byToken = await core.call('provider-subscription.login-import', importInput, delegated);
  expect(byToken.status).toBe(403);
  expect(byToken.body).toMatchObject({
    code: 'human_session_required',
    message: expectedMessage,
  });
  expect(String(byToken.body?.message)).not.toMatch(/\bWeb\b/);

  const byHumanAdmin = await core.call(
    'provider-subscription.login-import',
    importInput,
    administrator.session
  );
  expect(byHumanAdmin.status).toBe(403);
  expect(byHumanAdmin.body).toMatchObject({
    code: 'deployment_admin_required',
    message: expectedMessage,
  });
  expect(String(byHumanAdmin.body?.message)).not.toMatch(/\bWeb\b/);

  const byMember = await core.call(
    'provider-subscription.login-import',
    importInput,
    member.session
  );
  expect(byMember.status).toBe(403);
  expect(byMember.body?.code).toBe('deployment_admin_required');
  expect(String(byMember.body?.message)).not.toContain('An existing login');

  await core.stop();
}, 120_000);

// A-POL-45, A-POL-65, A-POL-75, A-POL-79: supply.catalog requires supply credential class on Server and Workspace.
it('requires supply credential class for supply.catalog single and bundle publication on Server and Workspace scopes including preview and replay', async () => {
  const { administrator, workspaceId } = team;
  const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });

  // Non-delegated server-admin Token (active admin, NOT supply class) vs delegated server-admin Token (supply class).
  const nonDelegatedIssued = ok(
    await core.call(
      'token.create',
      {
        scope: 'server-admin',
        workspaceIds: [],
        ownerUserId: administrator.userId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      administrator.session
    )
  ) as { token: string; record: { tokenId: string } };
  const nonDelegatedAdmin: Caller = { authorization: `Bearer ${nonDelegatedIssued.token}` };
  ok(await core.call('config.list', { scopeKind: 'server', ownerId: 'server' }, nonDelegatedAdmin));

  const delegatedIssued = ok(
    await core.call(
      'token.create',
      {
        scope: 'server-admin',
        workspaceIds: [],
        ownerUserId: administrator.userId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      administrator.session
    )
  ) as { token: string; record: { tokenId: string } };
  ok(
    await core.call(
      'token.set-delegation',
      { tokenId: delegatedIssued.record.tokenId, enabled: true },
      administrator.session
    )
  );
  const delegatedAdmin: Caller = { authorization: `Bearer ${delegatedIssued.token}` };

  // --- 1. Server scope supply.catalog/default (single + bundle preview/commit + replay) ---
  const serverCatalogKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'supply.catalog',
    instanceId: 'default',
  };
  const serverCatalogDoc = { schemaVersion: 2, scope: 'server' };
  const serverCatalogText = JSON.stringify(serverCatalogDoc, null, 2);
  const serverBefore = await readStandingConfig(core, administrator.session, serverCatalogKey);

  const nonDelegatedServerSingle = await callBound(
    core,
    'config.apply',
    {
      requestId: randomUUID(),
      key: serverCatalogKey,
      expectedReadSet: serverBefore.readSet,
      text: serverCatalogText,
      remove: false,
      reason: 'Non-delegated admin must not write Server supply.catalog.',
    },
    nonDelegatedAdmin
  );
  expect(nonDelegatedServerSingle.status).toBe(403);
  expect(nonDelegatedServerSingle.body?.code).not.toBe('bound_input_conflict');

  const serverSingleReqId = randomUUID();
  const serverSinglePayload = {
    requestId: serverSingleReqId,
    key: serverCatalogKey,
    expectedReadSet: serverBefore.readSet,
    text: serverCatalogText,
    remove: false,
    reason: 'Delegated operator writes Server supply.catalog.',
  };
  const serverSingle = ok(
    await core.call('config.apply', serverSinglePayload, delegatedAdmin, serverSingleReqId)
  ) as { outcome: string; revisionId: string; decisionId: string; auditEventId: string };
  expect(serverSingle.outcome).toBe('active');

  const nonDelegatedServerReplay = await core.call(
    'config.apply',
    serverSinglePayload,
    nonDelegatedAdmin,
    serverSingleReqId
  );
  expect(nonDelegatedServerReplay.status).toBe(403);
  for (const secret of [
    serverSingle.revisionId,
    serverSingle.decisionId,
    serverSingle.auditEventId,
  ]) {
    expect(nonDelegatedServerReplay.raw).not.toContain(secret);
  }
  expect(
    (
      ok(
        await core.call('config.apply', serverSinglePayload, delegatedAdmin, serverSingleReqId)
      ) as { revisionId: string }
    ).revisionId
  ).toBe(serverSingle.revisionId);

  const serverExported = ok(
    await core.call(
      'config.bundle-export',
      { scopeKind: 'server', ownerId: 'server' },
      administrator.session
    )
  ) as {
    manifest: { documents: Array<{ kind: string; instanceId: string; path: string }> };
    files: Record<string, string>;
  };
  const serverSupplyEntry = serverExported.manifest.documents.find(
    (doc) => doc.kind === 'supply.catalog' && doc.instanceId === 'default'
  );
  expect(serverSupplyEntry).toBeTruthy();
  const serverSupplyManifest = { ...serverExported.manifest, documents: [serverSupplyEntry!] };
  const serverSupplyFiles = {
    [serverSupplyEntry!.path]: serverExported.files[serverSupplyEntry!.path]!,
  };
  const serverHeadBeforeBundle = await readStandingConfig(
    core,
    administrator.session,
    serverCatalogKey
  );
  const serverBundleReqId = randomUUID();
  const { command: serverBundlePayload, preview: serverPreview } = await reviewBundle(
    core,
    delegatedAdmin,
    {
      expectedReadSets: { 'supply.catalog/default': serverHeadBeforeBundle.readSet },
      scopeKind: 'server' as const,
      ownerId: 'server',
      manifest: serverSupplyManifest,
      files: serverSupplyFiles,
      dryRun: false,
      reason: 'Apply Server bundle carrying supply.catalog.',
      requestId: serverBundleReqId,
    }
  );

  // Server preview vs commit separately.
  const nonDelegatedServerPreview = await callBound(
    core,
    'config.bundle-apply',
    { ...serverBundlePayload, dryRun: true, requestId: randomUUID() },
    nonDelegatedAdmin
  );
  expect(nonDelegatedServerPreview.status).toBe(403);
  expect(nonDelegatedServerPreview.body?.code).not.toBe('bound_input_conflict');
  const nonDelegatedServerBundle = await callBound(
    core,
    'config.bundle-apply',
    { ...serverBundlePayload, requestId: randomUUID() },
    nonDelegatedAdmin
  );
  expect(nonDelegatedServerBundle.status).toBe(403);
  expect(nonDelegatedServerBundle.body?.code).not.toBe('bound_input_conflict');

  expect(serverPreview.dryRun).toBe(true);
  expect(serverPreview.missingBindings).toEqual([]);
  const serverBundleCommit = ok(
    await core.call('config.bundle-apply', serverBundlePayload, delegatedAdmin, serverBundleReqId)
  ) as { dryRun: boolean; results: Array<{ revisionId: string | null }> };
  expect(serverBundleCommit.dryRun).toBe(false);
  const serverBundleRev = serverBundleCommit.results[0]?.revisionId;
  expect(serverBundleRev).toMatch(/^sha256:/);
  const nonDelegatedServerBundleReplay = await core.call(
    'config.bundle-apply',
    serverBundlePayload,
    nonDelegatedAdmin,
    serverBundleReqId
  );
  expect(nonDelegatedServerBundleReplay.status).toBe(403);
  expect(nonDelegatedServerBundleReplay.raw).not.toContain(serverBundleRev!);

  // --- 2. Workspace scope supply.catalog/default (single + bundle + replay after delegation revoked) ---
  const wsCatalogKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'supply.catalog',
    instanceId: 'default',
  };
  const wsCatalogDoc = { schemaVersion: 2, scope: 'workspace' };
  const wsCatalogText = JSON.stringify(wsCatalogDoc, null, 2);
  const wsBefore = await readStandingConfig(core, administrator.session, wsCatalogKey);

  const nonDelegatedWsSingle = await callBound(
    core,
    'config.apply',
    {
      requestId: randomUUID(),
      key: wsCatalogKey,
      expectedReadSet: wsBefore.readSet,
      text: wsCatalogText,
      remove: false,
      reason: 'Non-delegated admin must not write Workspace supply.catalog.',
    },
    nonDelegatedAdmin
  );
  expect(nonDelegatedWsSingle.status).toBe(403);
  expect(nonDelegatedWsSingle.body?.code).not.toBe('bound_input_conflict');

  const wsSingleReqId = randomUUID();
  const wsSinglePayload = {
    requestId: wsSingleReqId,
    key: wsCatalogKey,
    expectedReadSet: wsBefore.readSet,
    text: wsCatalogText,
    remove: false,
    reason: 'Delegated operator writes Workspace supply.catalog.',
  };
  const wsSingle = ok(
    await core.call('config.apply', wsSinglePayload, delegatedAdmin, wsSingleReqId)
  ) as { outcome: string; revisionId: string; decisionId: string; auditEventId: string };
  expect(wsSingle.outcome).toBe('active');

  const wsExported = ok(
    await core.call(
      'config.bundle-export',
      { scopeKind: 'workspace', ownerId: workspaceId },
      administrator.session
    )
  ) as {
    manifest: { documents: Array<{ kind: string; instanceId: string; path: string }> };
    files: Record<string, string>;
  };
  const wsSupplyEntry = wsExported.manifest.documents.find(
    (doc) => doc.kind === 'supply.catalog' && doc.instanceId === 'default'
  );
  expect(wsSupplyEntry).toBeTruthy();
  const wsSupplyManifest = { ...wsExported.manifest, documents: [wsSupplyEntry!] };
  const wsSupplyFiles = { [wsSupplyEntry!.path]: wsExported.files[wsSupplyEntry!.path]! };
  const wsHeadBeforeBundle = await readStandingConfig(core, administrator.session, wsCatalogKey);
  const wsBundleReqId = randomUUID();
  const { command: wsBundlePayload } = await reviewBundle(core, delegatedAdmin, {
    expectedReadSets: { 'supply.catalog/default': wsHeadBeforeBundle.readSet },
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    manifest: wsSupplyManifest,
    files: wsSupplyFiles,
    dryRun: false,
    reason: 'Apply Workspace bundle carrying supply.catalog.',
    requestId: wsBundleReqId,
  });

  const nonDelegatedWsPreview = await callBound(
    core,
    'config.bundle-apply',
    { ...wsBundlePayload, dryRun: true, requestId: randomUUID() },
    nonDelegatedAdmin
  );
  expect(nonDelegatedWsPreview.status).toBe(403);
  expect(nonDelegatedWsPreview.body?.code).not.toBe('bound_input_conflict');
  const nonDelegatedWsBundle = await callBound(
    core,
    'config.bundle-apply',
    { ...wsBundlePayload, requestId: randomUUID() },
    nonDelegatedAdmin
  );
  expect(nonDelegatedWsBundle.status).toBe(403);
  expect(nonDelegatedWsBundle.body?.code).not.toBe('bound_input_conflict');
  const wsBundleCommit = ok(
    await core.call('config.bundle-apply', wsBundlePayload, delegatedAdmin, wsBundleReqId)
  ) as { dryRun: boolean; results: Array<{ revisionId: string | null }> };
  expect(wsBundleCommit.dryRun).toBe(false);
  const wsBundleRev = wsBundleCommit.results[0]?.revisionId;
  expect(wsBundleRev).toMatch(/^sha256:/);

  // Revoke delegation on the operator Token: replay of its own committed single & bundle keys must be refused.
  ok(
    await core.call(
      'token.set-delegation',
      { tokenId: delegatedIssued.record.tokenId, enabled: false },
      administrator.session
    )
  );
  const revokedSingleReplay = await core.call(
    'config.apply',
    wsSinglePayload,
    delegatedAdmin,
    wsSingleReqId
  );
  expect(revokedSingleReplay.status).toBe(403);
  for (const secret of [wsSingle.revisionId, wsSingle.decisionId, wsSingle.auditEventId]) {
    expect(revokedSingleReplay.raw).not.toContain(secret);
  }
  const revokedBundleReplay = await core.call(
    'config.bundle-apply',
    wsBundlePayload,
    delegatedAdmin,
    wsBundleReqId
  );
  expect(revokedBundleReplay.status).toBe(403);
  expect(revokedBundleReplay.raw).not.toContain(wsBundleRev!);

  // Human administrator control still succeeds on Workspace supply.catalog/default.
  const wsHeadAfter = await readStandingConfig(core, administrator.session, wsCatalogKey);
  await applyStandingConfig(
    core,
    administrator.session,
    wsCatalogKey,
    wsCatalogDoc,
    wsHeadAfter,
    'Human administrator control on Workspace supply.catalog.'
  );
  await core.stop();
}, 120_000);

// The supply.catalog read set binds Server Policy even when the administrator retains access.
it('refuses single and bundled catalog reviews after only Server Policy advances', async () => {
  const { administrator, outsider } = team;
  const caller = administrator.session;
  const dataRoot = await copyRoot(team.dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const scope = { scopeKind: 'server' as const, ownerId: 'server' };
  const key = { ...scope, kind: 'supply.catalog', instanceId: 'default' };
  const document = { schemaVersion: 2, scope: 'server' };
  const held = await applyStandingConfig(
    core,
    caller,
    key,
    document,
    await readStandingConfig(core, caller, key),
    'Review Server catalog.'
  );
  const exported = ok(await core.call('config.bundle-export', scope, caller));
  const entry = exported.manifest.documents.find(
    (item: { kind: string }) => item.kind === key.kind
  );
  const { command } = await reviewBundle(core, caller, {
    ...scope,
    requestId: randomUUID(),
    reason: 'Review catalog bundle.',
    expectedReadSets: { 'supply.catalog/default': held.readSet },
    manifest: { ...exported.manifest, documents: [entry] },
    files: { [entry.path]: exported.files[entry.path] },
  });
  await core.stop();
  await arrangePolicy(dataRoot, administrator.userId, [
    restrictionOf(outsider.userId, ['api.call']),
  ]);
  const restarted = await startCore({ dataRoot, mode: 'server' });
  const current = await readStandingConfig(restarted, caller, key);
  expect(current.currentRevisionId).toBe(held.currentRevisionId);
  expect(current.readSet.targetGeneration).toBe(held.readSet.targetGeneration);
  const single = await callBound(
    restarted,
    'config.apply',
    {
      requestId: randomUUID(),
      key,
      expectedReadSet: held.readSet,
      text: JSON.stringify(document),
      remove: false,
      reason: 'Apply the reviewed catalog.',
    },
    caller
  );
  expect(single).toMatchObject({ status: 409, body: { code: 'config_read_set_conflict' } });
  expect(await callBound(restarted, 'config.bundle-apply', command, caller)).toMatchObject({
    status: 409,
    body: { code: 'conflict' },
  });
  expect((await readStandingConfig(restarted, caller, key)).currentRevisionId).toBe(
    held.currentRevisionId
  );
  await restarted.stop();
}, 120_000);

it('checks the administrator’s own User container even with unrestricted Server access', async () => {
  const { administrator, owner } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  const { userId, session } = administrator;
  const scope = { scopeKind: 'user', ownerId: userId } as const;
  const key = { ...scope, kind: 'user.preferences', instanceId: 'default' } as const;
  let core = await startCore({ dataRoot, mode: 'server' });
  try {
    await issueToken(core, administrator, owner, { scope: 'server-admin' });
    const prior = await readStandingConfig(core, session, key);
    const head = await applyStandingConfig(
      core,
      session,
      key,
      {
        ...(prior.document ?? { schemaVersion: 1, workspaces: [] }),
        knowledgeMaintenance: {
          enabled: false,
          schedule: { enabled: true },
          reviewRequiredPageIds: ['restricted-admin-marker'],
        },
      },
      prior,
      'Verify the User container restriction.'
    );
    const requests = [
      ['config.read', { key }],
      ['config.list', scope],
      ['config.list-revisions', { key }],
      [
        'config.validate',
        {
          key,
          expectedRevisionId: head.currentRevisionId,
          text: JSON.stringify(head.document),
          remove: false,
        },
      ],
      ['config.export', { key }],
      ['config.bundle-export', scope],
    ] as const;
    for (const [op, input] of requests) ok(await core.call(op, input, session));
    await core.stop();
    await arrangePolicy(dataRoot, userId, [
      {
        id: 'prohibit-admin-own-user',
        effect: 'prohibit',
        scope: {
          subjects: [{ kind: 'human', id: userId }],
          actions: ['api.call'],
          resources: [
            {
              kind: 'container',
              container: { owner: { kind: 'user', userId }, kind: 'user', id: userId },
            },
          ],
        },
        lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
      },
    ]);
    core = await startCore({ dataRoot, mode: 'server' });
    ok(await core.call('config.list', { scopeKind: 'server', ownerId: 'server' }, session));
    for (const [op, input] of requests) {
      const reply = await core.call(op, input, session);
      expect(reply.status, op).toBe(403);
      expect(reply.raw).not.toContain('restricted-admin-marker');
    }
  } finally {
    await core.stop();
  }
}, 120_000);

it('withholds repository history and source summaries after replacement without hiding unrelated exports', async () => {
  const { administrator, workspaceId } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  const scope = { scopeKind: 'workspace', ownerId: workspaceId } as const;
  const source = { kind: 'workspace.data-sources', instanceId: 'default' } as const;
  const settings = { kind: 'workspace.settings', instanceId: 'default' } as const;
  const key = { ...scope, ...source };
  const caller = administrator.session;
  const commit = 'c'.repeat(40);
  const url = 'https://github.com/openkit-example/private-history.git';
  const reason = `Attach repository at ${commit}`;
  let core = await startCore({ dataRoot, mode: 'server' });
  try {
    const attached = await applyStandingConfig(
      core,
      caller,
      key,
      {
        schemaVersion: 2,
        sources: [
          {
            id: 'workspace-repository',
            kind: 'git',
            displayName: 'Repository',
            locator: { kind: 'git', url, commit },
            access: 'read-write',
            sensitivity: 'public',
            allowedSlotKinds: ['worktree'],
            status: 'active',
            repository: { role: 'primary', worktreeMode: 'public-readonly' },
          },
        ],
      },
      await readStandingConfig(core, caller, key),
      reason
    );
    const revisionId = attached.currentRevisionId;
    expect(revisionId).toBeTruthy();
    const replaced = await applyStandingConfig(
      core,
      caller,
      key,
      { schemaVersion: 2, sources: [] },
      attached,
      'Replace the source catalog.'
    );
    expect(replaced.currentRevisionId).not.toBe(revisionId);
    expect(ok(await core.call('config.list-revisions', { key }, caller)).revisions).toContainEqual(
      expect.objectContaining({ revisionId, reason })
    );
    const list = { ...scope, kind: source.kind };
    expect(ok(await core.call('config.list', list, caller)).items).toMatchObject([
      { key, revisionId: replaced.currentRevisionId },
    ]);
    const selected = { ...scope, keys: [settings] };
    const unrelated = ok(await core.call('config.bundle-export', selected, caller));
    expect(unrelated.manifest.documents).toMatchObject([settings]);
    await core.stop();
    await arrangePolicy(dataRoot, administrator.userId, [
      {
        id: 'prohibit-admin-attachment-configure',
        effect: 'prohibit',
        scope: {
          subjects: [{ kind: 'human', id: administrator.userId }],
          actions: ['workspace.configure'],
          resources: [
            {
              kind: 'container',
              container: {
                owner: { kind: 'workspace', workspaceId },
                kind: 'workspace',
                id: workspaceId,
              },
            },
          ],
        },
        lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
      },
    ]);
    core = await startCore({ dataRoot, mode: 'server' });
    expect(ok(await core.call('config.bundle-export', selected, caller)).files).toEqual(
      unrelated.files
    );
    expect.soft(ok(await core.call('config.list', list, caller)).items).toEqual([]);
    for (const [op, input] of [
      ['config.read', { key }],
      ['config.read', { key, revisionId }],
      ['config.export', { key, revisionId }],
      ['config.list-revisions', { key }],
      ['config.bundle-export', scope],
      ['config.bundle-export', { ...scope, keys: [settings, source] }],
    ] as const) {
      const reply = await core.call(op, input, caller);
      expect.soft(reply.status, op).toBe(403);
      expect.soft(reply.raw, op).not.toContain(commit);
      expect.soft(reply.raw, op).not.toContain(url);
    }
  } finally {
    await core.stop();
  }
}, 120_000);

// A-POL-60, A-POL-75: unfiltered config.list respects a Server restriction identically to explicit technical list.
it('enforces technical config.list parity when a current administrator has a Server restriction', async () => {
  const { administrator, workspaceId } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  const wsDataSourcesKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.data-sources',
    instanceId: 'default',
  };

  // Seed workspace.data-sources/default before restricting administrator's Server api.call.
  const setupCore = await startCore({ dataRoot, mode: 'server' });
  const dsBefore = await readStandingConfig(setupCore, administrator.session, wsDataSourcesKey);
  await applyStandingConfig(
    setupCore,
    administrator.session,
    wsDataSourcesKey,
    { schemaVersion: 2, sources: [] },
    dsBefore,
    'Seed workspace.data-sources/default for technical list parity check.'
  );
  await setupCore.stop();

  await arrangePolicy(dataRoot, administrator.userId, [
    restrictionOf(administrator.userId, ['api.call']),
  ]);
  const core = await startCore({ dataRoot, mode: 'server' });

  // Administrator still holds workspace.read on the Workspace, while explicit technical list is refused.
  ok(await core.call('workspace.read', { workspaceId }, administrator.session));
  const explicitTechnical = await core.call(
    'config.list',
    { scopeKind: 'workspace', ownerId: workspaceId, kind: 'workspace.data-sources' },
    administrator.session
  );
  expect(explicitTechnical).toMatchObject({
    status: 403,
    body: { code: 'workspace_access_denied' },
  });

  // Unfiltered Workspace config.list must not disclose technical kinds refused by explicit technical list.
  const unfiltered = await core.call(
    'config.list',
    { scopeKind: 'workspace', ownerId: workspaceId },
    administrator.session
  );
  const slots = (ok(unfiltered).items as { key: { kind: string; instanceId: string } }[]).map(
    ({ key }) => `${key.kind}/${key.instanceId}`
  );
  expect(slots).toEqual(['workspace.settings/default']);
  await core.stop();
}, 120_000);

async function snapshotScopeHeads(
  core: Core,
  caller: Caller,
  scopeKind: 'server' | 'workspace',
  ownerId: string
): Promise<Map<string, string | null>> {
  const { items } = ok(await core.call('config.list', { scopeKind, ownerId }, caller)) as {
    items: Array<{
      key: { kind: string; instanceId: string };
      revisionId: string;
    }>;
  };
  return new Map(items.map((item) => [`${item.key.kind}/${item.key.instanceId}`, item.revisionId]));
}

function assertOnlyHeadChanged(
  before: ReadonlyMap<string, string | null>,
  after: ReadonlyMap<string, string | null>,
  changedSlot: string
): string {
  const nextRevision = after.get(changedSlot);
  expect(nextRevision, `${changedSlot} must have a currentRevisionId`).toBeTruthy();
  expect(nextRevision, `${changedSlot} head must advance`).not.toBe(before.get(changedSlot));
  for (const [slot, priorRevision] of before.entries()) {
    if (slot === changedSlot) continue;
    expect(after.get(slot), `sibling head ${slot} must remain unchanged`).toBe(priorRevision);
  }
  for (const [slot, afterRevision] of after.entries()) {
    if (slot === changedSlot) continue;
    expect(before.has(slot), `unexpected new sibling head ${slot}`).toBe(true);
    expect(afterRevision, `sibling head ${slot} must remain unchanged`).toBe(before.get(slot));
  }
  return nextRevision!;
}

async function listServerConfigApplyAuditIds(
  core: Core,
  caller: Caller,
  action: 'config.apply' | 'config.bundle-apply'
): Promise<string[]> {
  const { auditEvents } = ok(await core.call('audit.server-list', { limit: 100 }, caller)) as {
    auditEvents: Array<{ id: string; action: string; outcome: string }>;
  };
  return auditEvents
    .filter((event) => event.action === action && event.outcome === 'succeeded')
    .map((event) => event.id);
}

async function assertExportMatches(
  core: Core,
  caller: Caller,
  key: Parameters<typeof readStandingConfig>[2],
  head: Awaited<ReturnType<typeof readStandingConfig>>
): Promise<string> {
  const exported = ok(await core.call('config.export', { key }, caller));
  expect(exported.currentRevisionId).toBe(head.currentRevisionId);
  expect(JSON.parse(exported.text)).toEqual(head.document);
  return exported.documentDigest as string;
}

function buildServerBundle(
  entries: ReadonlyArray<{
    readonly kind: string;
    readonly instanceId: string;
    readonly text: string;
    readonly digest?: string;
  }>,
  reason: string
) {
  const documents = entries.map((entry) => {
    const path = `documents/${entry.kind}/${entry.instanceId}.json`;
    return {
      kind: entry.kind,
      instanceId: entry.instanceId,
      path,
      documentVersion: 1,
      byteLength: Buffer.byteLength(entry.text),
      digest: entry.digest ?? `sha256:${createHash('sha256').update(entry.text).digest('hex')}`,
    };
  });
  const files = Object.fromEntries(entries.map((entry, idx) => [documents[idx]!.path, entry.text]));
  return {
    requestId: randomUUID(),
    scopeKind: 'server' as const,
    ownerId: 'server',
    manifest: { schemaVersion: 1, scopeKind: 'server' as const, requiredFeatures: [], documents },
    files,
    bindings: { credentials: {}, principals: {}, resources: {} },
    reason,
    dryRun: false,
  };
}

it('round-trips preset extensions, empty requiredFeatures, and empty gateway chat routing through read, restart, and export while advancing only the addressed head', async () => {
  const { administrator } = team;
  const presetsKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'model-presets',
    instanceId: 'default',
  };
  const catalogKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'model-catalog',
    instanceId: 'default',
  };
  const gatewayKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'gateway',
    instanceId: 'default',
  };

  // --- Copy A: single writes through shared readStandingConfig / applyStandingConfig ---
  const singleRoot = await copyRoot(team.dataRoot);
  let core = await startCore({ dataRoot: singleRoot, mode: 'server' });
  let presetExtRevision = '';
  let presetExtDigest = '';
  try {
    // 1. Single model-presets/default with non-empty descriptive extensions.
    const headsBeforeExt = await snapshotScopeHeads(
      core,
      administrator.session,
      'server',
      'server'
    );
    const presetPrior = await readStandingConfig(core, administrator.session, presetsKey);
    const presetWithExtDoc = {
      ...structuredClone(
        presetPrior.document ?? {
          schemaVersion: 1,
          tiers: { pro: [], core: [], flash: [], lite: [] },
        }
      ),
      extensions: { schemaVersion: 1, teamTag: 'fixture' },
    };
    const edit = { key: presetsKey, text: JSON.stringify(presetWithExtDoc), remove: false };
    const checked = ok(
      await core.call(
        'config.validate',
        { ...edit, expectedRevisionId: presetPrior.currentRevisionId },
        administrator.session
      )
    );
    expect(checked.valid).toBe(true);
    const published = ok(
      await callBound(
        core,
        'config.apply',
        {
          ...edit,
          expectedReadSet: selectReviewedWriteReadSet(presetPrior.readSet, checked),
          requestId: randomUUID(),
          reason: 'Round-trip preset extensions.',
        },
        administrator.session
      )
    );
    expect(published.outcome).toBe('active');
    expect(published.warnings).toMatchObject([{ key: 'teamTag', path: 'extensions.teamTag' }]);
    const readExt = await readStandingConfig(core, administrator.session, presetsKey);
    expect(readExt.currentRevisionId).toBe(published.revisionId);
    presetExtRevision = assertOnlyHeadChanged(
      headsBeforeExt,
      await snapshotScopeHeads(core, administrator.session, 'server', 'server'),
      'model-presets/default'
    );
    expect(readExt.currentRevisionId).toBe(presetExtRevision);
    expect(readExt.document.extensions).toEqual({ schemaVersion: 1, teamTag: 'fixture' });
    presetExtDigest = await assertExportMatches(core, administrator.session, presetsKey, readExt);
  } finally {
    await core.stop();
  }

  // Restart after single preset-with-extensions write and verify read + export durability.
  core = await startCore({ dataRoot: singleRoot, mode: 'server' });
  let presetFeaturesRevision = '';
  let presetFeaturesDigest = '';
  let catalogFeaturesRevision = '';
  let catalogFeaturesDigest = '';
  let gatewayEmptyRevision = '';
  let gatewayEmptyDigest = '';
  let expectedPresetAfterFeatures: Record<string, unknown> = {};
  let expectedCatalogAfterFeatures: Record<string, unknown> = {};
  let expectedGatewayAfterEmpty: Record<string, unknown> = {};
  try {
    const readExtAfterRestart = await readStandingConfig(core, administrator.session, presetsKey);
    expect(readExtAfterRestart.currentRevisionId).toBe(presetExtRevision);
    expect(readExtAfterRestart.document.extensions).toEqual({
      schemaVersion: 1,
      teamTag: 'fixture',
    });
    expect(
      await assertExportMatches(core, administrator.session, presetsKey, readExtAfterRestart)
    ).toBe(presetExtDigest);

    // 2. Single model-presets/default with explicit empty requiredFeatures + changed tier control.
    const headsBeforePresetFeat = await snapshotScopeHeads(
      core,
      administrator.session,
      'server',
      'server'
    );
    const presetFeatDoc = structuredClone(readExtAfterRestart.document);
    presetFeatDoc.requiredFeatures = [];
    presetFeatDoc.tiers.core = [{ provider: 'openrouter', model: 'sample/probe' }];
    const readPresetFeat = await applyStandingConfig(
      core,
      administrator.session,
      presetsKey,
      presetFeatDoc,
      readExtAfterRestart,
      'Round-trip preset empty requiredFeatures and changed tier.'
    );
    presetFeaturesRevision = assertOnlyHeadChanged(
      headsBeforePresetFeat,
      await snapshotScopeHeads(core, administrator.session, 'server', 'server'),
      'model-presets/default'
    );
    expect(readPresetFeat.document.requiredFeatures).toBeUndefined();
    expect(readPresetFeat.document.tiers.core).toEqual([
      { provider: 'openrouter', model: 'sample/probe' },
    ]);
    expect(readPresetFeat.document.extensions).toEqual({ schemaVersion: 1, teamTag: 'fixture' });
    presetFeaturesDigest = await assertExportMatches(
      core,
      administrator.session,
      presetsKey,
      readPresetFeat
    );
    expectedPresetAfterFeatures = readPresetFeat.document;

    // 3. Single model-catalog/default with explicit empty requiredFeatures + nonempty provider control.
    const headsBeforeCatalog = await snapshotScopeHeads(
      core,
      administrator.session,
      'server',
      'server'
    );
    const catalogPrior = await readStandingConfig(core, administrator.session, catalogKey);
    const readCatalog = await applyStandingConfig(
      core,
      administrator.session,
      catalogKey,
      {
        schemaVersion: 1,
        requiredFeatures: [] as string[],
        providers: {
          ...(catalogPrior.document?.providers ?? {}),
          fixture: { models: { probe: {} } },
        },
      },
      catalogPrior,
      'Round-trip catalog empty requiredFeatures and nonempty provider.'
    );
    catalogFeaturesRevision = assertOnlyHeadChanged(
      headsBeforeCatalog,
      await snapshotScopeHeads(core, administrator.session, 'server', 'server'),
      'model-catalog/default'
    );
    expect(readCatalog.document.requiredFeatures).toBeUndefined();
    expect(readCatalog.document.providers.fixture).toEqual({ models: { probe: {} } });
    catalogFeaturesDigest = await assertExportMatches(
      core,
      administrator.session,
      catalogKey,
      readCatalog
    );
    expectedCatalogAfterFeatures = readCatalog.document;

    // 4. Single gateway/default with empty chat routing on first logical chat model, display-name change, and providerAccessShapes: [].
    const headsBeforeGateway = await snapshotScopeHeads(
      core,
      administrator.session,
      'server',
      'server'
    );
    const gatewayPrior = await readStandingConfig(core, administrator.session, gatewayKey);
    const gatewayDoc = structuredClone(gatewayPrior.document);
    const firstChatIdx = (
      gatewayDoc.logicalModels as Array<{ kind?: string; displayName: string; routing?: unknown }>
    ).findIndex((entry) => entry.kind === 'chat' || entry.kind === undefined);
    const targetIdx = Math.max(firstChatIdx, 0);
    const expectedDisplayName = `${gatewayDoc.logicalModels[targetIdx].displayName} sample`;
    gatewayDoc.logicalModels[targetIdx].displayName = expectedDisplayName;
    gatewayDoc.logicalModels[targetIdx].routing = {};
    gatewayDoc.providerAccessShapes = [];
    const readGateway = await applyStandingConfig(
      core,
      administrator.session,
      gatewayKey,
      gatewayDoc,
      gatewayPrior,
      'Round-trip gateway empty chat routing, display name, and empty providerAccessShapes.'
    );
    gatewayEmptyRevision = assertOnlyHeadChanged(
      headsBeforeGateway,
      await snapshotScopeHeads(core, administrator.session, 'server', 'server'),
      'gateway/default'
    );
    expect(readGateway.document.logicalModels[targetIdx].displayName).toBe(expectedDisplayName);
    expect(readGateway.document.logicalModels[targetIdx].routing).toBeUndefined();
    expect(readGateway.document.providerAccessShapes).toBeUndefined();
    gatewayEmptyDigest = await assertExportMatches(
      core,
      administrator.session,
      gatewayKey,
      readGateway
    );
    expectedGatewayAfterEmpty = readGateway.document;

    // Unsupported requiredFeatures control must stay rejected with zero head change.
    const headsBeforeUnsupported = await snapshotScopeHeads(
      core,
      administrator.session,
      'server',
      'server'
    );
    const unsupportedText = JSON.stringify({
      ...structuredClone(expectedPresetAfterFeatures),
      requiredFeatures: ['unsupported-standing-feature'],
    });
    const valUnsupported = ok(
      await core.call(
        'config.validate',
        {
          key: presetsKey,
          expectedRevisionId: presetFeaturesRevision,
          text: unsupportedText,
          remove: false,
        },
        administrator.session
      )
    );
    expect(valUnsupported.valid).toBe(false);
    const applyUnsupported = await callBound(
      core,
      'config.apply',
      {
        requestId: randomUUID(),
        key: presetsKey,
        expectedReadSet: readPresetFeat.readSet,
        text: unsupportedText,
        remove: false,
        reason: 'Unsupported feature must be refused.',
      },
      administrator.session
    );
    expect(applyUnsupported.status, applyUnsupported.raw).toBe(400);
    expect(await snapshotScopeHeads(core, administrator.session, 'server', 'server')).toEqual(
      headsBeforeUnsupported
    );
  } finally {
    await core.stop();
  }

  // Restart Copy A and prove all three heads read back and export identically.
  core = await startCore({ dataRoot: singleRoot, mode: 'server' });
  try {
    for (const [key, expectedRev, expectedDigest, expectedDoc] of [
      [presetsKey, presetFeaturesRevision, presetFeaturesDigest, expectedPresetAfterFeatures],
      [catalogKey, catalogFeaturesRevision, catalogFeaturesDigest, expectedCatalogAfterFeatures],
      [gatewayKey, gatewayEmptyRevision, gatewayEmptyDigest, expectedGatewayAfterEmpty],
    ] as const) {
      const afterRead = await readStandingConfig(core, administrator.session, key);
      expect(afterRead.currentRevisionId).toBe(expectedRev);
      expect(afterRead.document).toEqual(expectedDoc);
      expect(await assertExportMatches(core, administrator.session, key, afterRead)).toBe(
        expectedDigest
      );
    }
  } finally {
    await core.stop();
  }

  // --- Copy B: one-document Server bundle with preset extensions + restart + export + bundle controls ---
  const bundleRoot = await copyRoot(team.dataRoot);
  core = await startCore({ dataRoot: bundleRoot, mode: 'server' });
  let bundleExtRevision = '';
  let bundleExtDigest = '';
  try {
    const headsBeforeBundle = await snapshotScopeHeads(
      core,
      administrator.session,
      'server',
      'server'
    );
    const prior = await readStandingConfig(core, administrator.session, presetsKey);
    const extText = JSON.stringify({
      ...structuredClone(
        prior.document ?? { schemaVersion: 1, tiers: { pro: [], core: [], flash: [], lite: [] } }
      ),
      extensions: { schemaVersion: 1, teamTag: 'fixture' },
    });

    // Damaged digest control must refuse 400 and leave every head unchanged.
    const reviewed = (
      await reviewBundle(core, administrator.session, {
        ...buildServerBundle(
          [{ kind: 'model-presets', instanceId: 'default', text: extText }],
          'Round-trip preset extensions through one-document Server bundle.'
        ),
        expectedReadSets: { 'model-presets/default': prior.readSet },
      })
    ).command;
    const damagedBundle = await callBound(
      core,
      'config.bundle-apply',
      {
        ...reviewed,
        ...buildServerBundle(
          [
            {
              kind: 'model-presets',
              instanceId: 'default',
              text: extText,
              digest: `sha256:${'0'.repeat(64)}`,
            },
          ],
          'Damaged bundle digest must be refused.'
        ),
      },
      administrator.session
    );
    expect(damagedBundle.status, damagedBundle.raw).toBe(400);
    expect(await snapshotScopeHeads(core, administrator.session, 'server', 'server')).toEqual(
      headsBeforeBundle
    );

    // Valid one-document Server bundle with preset extensions succeeds and advances only model-presets/default.
    const validBundle = await callBound(
      core,
      'config.bundle-apply',
      reviewed,
      administrator.session
    );
    expect(validBundle.status, validBundle.raw).toBe(200);
    bundleExtRevision = assertOnlyHeadChanged(
      headsBeforeBundle,
      await snapshotScopeHeads(core, administrator.session, 'server', 'server'),
      'model-presets/default'
    );
    const readBundle = await readStandingConfig(core, administrator.session, presetsKey);
    expect(readBundle.document.extensions).toEqual({ schemaVersion: 1, teamTag: 'fixture' });
    bundleExtDigest = await assertExportMatches(
      core,
      administrator.session,
      presetsKey,
      readBundle
    );
  } finally {
    await core.stop();
  }

  core = await startCore({ dataRoot: bundleRoot, mode: 'server' });
  try {
    const readAfterRestart = await readStandingConfig(core, administrator.session, presetsKey);
    expect(readAfterRestart.currentRevisionId).toBe(bundleExtRevision);
    expect(readAfterRestart.document.extensions).toEqual({ schemaVersion: 1, teamTag: 'fixture' });
    expect(
      await assertExportMatches(core, administrator.session, presetsKey, readAfterRestart)
    ).toBe(bundleExtDigest);

    // Preset bundle control without extensions (changed tier) still publishes cleanly.
    const controlDoc = structuredClone(readAfterRestart.document);
    delete controlDoc.extensions;
    controlDoc.tiers.core = [{ provider: 'openrouter', model: 'sample/bundle-control' }];
    const controlBundle = await callBound(
      core,
      'config.bundle-apply',
      (
        await reviewBundle(core, administrator.session, {
          ...buildServerBundle(
            [{ kind: 'model-presets', instanceId: 'default', text: JSON.stringify(controlDoc) }],
            'Preset bundle control without extensions.'
          ),
          expectedReadSets: { 'model-presets/default': readAfterRestart.readSet },
        })
      ).command,
      administrator.session
    );
    expect(controlBundle.status, controlBundle.raw).toBe(200);
  } finally {
    await core.stop();
  }
}, 180_000);

it('round-trips explicit empty requiredFeatures on workspace.data-sources and supply.catalog through read, restart, and export', async () => {
  const { administrator, workspaceId } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  const wsDataSourcesKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.data-sources',
    instanceId: 'default',
  };
  const serverSupplyKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'supply.catalog',
    instanceId: 'default',
  };
  const wsSupplyKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'supply.catalog',
    instanceId: 'default',
  };

  let core = await startCore({ dataRoot, mode: 'server' });
  let wsDataSourcesRev = '';
  let wsDataSourcesDigest = '';
  let wsDataSourcesDoc: Record<string, unknown> = {};
  let serverSupplyRev = '';
  let serverSupplyDigest = '';
  let serverSupplyDoc: Record<string, unknown> = {};
  let wsSupplyRev = '';
  let wsSupplyDigest = '';
  let wsSupplyDoc: Record<string, unknown> = {};
  try {
    // 1. workspace.data-sources/default with explicit requiredFeatures: [].
    const wsHeadsBefore = await snapshotScopeHeads(
      core,
      administrator.session,
      'workspace',
      workspaceId
    );
    const serverHeadsBefore = await snapshotScopeHeads(
      core,
      administrator.session,
      'server',
      'server'
    );
    const dsPrior = await readStandingConfig(core, administrator.session, wsDataSourcesKey);
    const readDs = await applyStandingConfig(
      core,
      administrator.session,
      wsDataSourcesKey,
      { schemaVersion: 2, requiredFeatures: [], sources: [] },
      dsPrior,
      'Round-trip empty requiredFeatures on workspace.data-sources.'
    );
    wsDataSourcesRev = assertOnlyHeadChanged(
      wsHeadsBefore,
      await snapshotScopeHeads(core, administrator.session, 'workspace', workspaceId),
      'workspace.data-sources/default'
    );
    expect(await snapshotScopeHeads(core, administrator.session, 'server', 'server')).toEqual(
      serverHeadsBefore
    );
    expect(readDs.document.requiredFeatures).toBeUndefined();
    expect(readDs.document.sources).toEqual([]);
    wsDataSourcesDigest = await assertExportMatches(
      core,
      administrator.session,
      wsDataSourcesKey,
      readDs
    );
    wsDataSourcesDoc = readDs.document;

    // 2. Server supply.catalog/default with explicit requiredFeatures: [].
    const serverHeadsBeforeSupply = await snapshotScopeHeads(
      core,
      administrator.session,
      'server',
      'server'
    );
    const serverSupplyPrior = await readStandingConfig(
      core,
      administrator.session,
      serverSupplyKey
    );
    const readServerSupply = await applyStandingConfig(
      core,
      administrator.session,
      serverSupplyKey,
      { schemaVersion: 2, scope: 'server', requiredFeatures: [] },
      serverSupplyPrior,
      'Round-trip empty requiredFeatures on server supply.catalog.'
    );
    serverSupplyRev = assertOnlyHeadChanged(
      serverHeadsBeforeSupply,
      await snapshotScopeHeads(core, administrator.session, 'server', 'server'),
      'supply.catalog/default'
    );
    expect(readServerSupply.document.requiredFeatures).toBeUndefined();
    serverSupplyDigest = await assertExportMatches(
      core,
      administrator.session,
      serverSupplyKey,
      readServerSupply
    );
    serverSupplyDoc = readServerSupply.document;

    // 3. Workspace supply.catalog/default with explicit requiredFeatures: [].
    const wsHeadsBeforeSupply = await snapshotScopeHeads(
      core,
      administrator.session,
      'workspace',
      workspaceId
    );
    const wsSupplyPrior = await readStandingConfig(core, administrator.session, wsSupplyKey);
    const readWsSupply = await applyStandingConfig(
      core,
      administrator.session,
      wsSupplyKey,
      { schemaVersion: 2, scope: 'workspace', requiredFeatures: [] },
      wsSupplyPrior,
      'Round-trip empty requiredFeatures on workspace supply.catalog.'
    );
    wsSupplyRev = assertOnlyHeadChanged(
      wsHeadsBeforeSupply,
      await snapshotScopeHeads(core, administrator.session, 'workspace', workspaceId),
      'supply.catalog/default'
    );
    expect(readWsSupply.document.requiredFeatures).toBeUndefined();
    wsSupplyDigest = await assertExportMatches(
      core,
      administrator.session,
      wsSupplyKey,
      readWsSupply
    );
    wsSupplyDoc = readWsSupply.document;
  } finally {
    await core.stop();
  }

  core = await startCore({ dataRoot, mode: 'server' });
  try {
    for (const [key, expectedRev, expectedDigest, expectedDoc] of [
      [wsDataSourcesKey, wsDataSourcesRev, wsDataSourcesDigest, wsDataSourcesDoc],
      [serverSupplyKey, serverSupplyRev, serverSupplyDigest, serverSupplyDoc],
      [wsSupplyKey, wsSupplyRev, wsSupplyDigest, wsSupplyDoc],
    ] as const) {
      const afterRead = await readStandingConfig(core, administrator.session, key);
      expect(afterRead.currentRevisionId).toBe(expectedRev);
      expect(afterRead.document).toEqual(expectedDoc);
      expect(await assertExportMatches(core, administrator.session, key, afterRead)).toBe(
        expectedDigest
      );
    }
  } finally {
    await core.stop();
  }
}, 120_000);

it('refuses a model catalog provider with zero models by field path in validate, single apply, and bundle apply without changing any head or recording success while keeping empty catalog and nonempty providers valid', async () => {
  const { administrator } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  const catalogKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'model-catalog',
    instanceId: 'default',
  };
  const presetsKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'model-presets',
    instanceId: 'default',
  };

  let core = await startCore({ dataRoot, mode: 'server' });
  let emptyCatalogRevision = '';
  let emptyCatalogDigest = '';
  let nonemptyCatalogRevision = '';
  let nonemptyCatalogDigest = '';
  try {
    // Seed a nonempty baseline head on model-catalog/default so refusal leaves a non-trivial prior head intact.
    const initialCatalog = await readStandingConfig(core, administrator.session, catalogKey);
    const seededDoc = { schemaVersion: 1, providers: { existing: { models: { baseline: {} } } } };
    const catalogBeforeRefusal = await applyStandingConfig(
      core,
      administrator.session,
      catalogKey,
      seededDoc,
      initialCatalog,
      'Seed nonempty baseline model catalog.'
    );
    const presetsBeforeRefusal = await readStandingConfig(core, administrator.session, presetsKey);
    const headsBeforeRefusal = await snapshotScopeHeads(
      core,
      administrator.session,
      'server',
      'server'
    );
    const applyAuditsBefore = await listServerConfigApplyAuditIds(
      core,
      administrator.session,
      'config.apply'
    );
    const bundleAuditsBefore = await listServerConfigApplyAuditIds(
      core,
      administrator.session,
      'config.bundle-apply'
    );

    const mixedInvalidText = JSON.stringify({
      schemaVersion: 1,
      providers: {
        validProvider: { models: { keep: {} } },
        emptyProvider: { models: {} },
      },
    });

    // 1. config.validate gives its normal invalid result naming providers.emptyProvider.models.
    const valInvalid = await core.call(
      'config.validate',
      {
        key: catalogKey,
        expectedRevisionId: catalogBeforeRefusal.currentRevisionId,
        text: mixedInvalidText,
        remove: false,
      },
      administrator.session
    );
    expect(valInvalid.status, valInvalid.raw).toBe(200);
    expect(valInvalid.body.valid).toBe(false);
    expect(JSON.stringify(valInvalid.body.errors)).toContain('providers.emptyProvider.models');

    // 2. Single config.apply refuses 400 invalid_request with zero head change and zero success Audit.
    const singleRefused = await callBound(
      core,
      'config.apply',
      {
        requestId: randomUUID(),
        key: catalogKey,
        expectedReadSet: catalogBeforeRefusal.readSet,
        text: mixedInvalidText,
        remove: false,
        reason: 'Empty catalog provider must refuse 400.',
      },
      administrator.session
    );
    expect(singleRefused, singleRefused.raw).toMatchObject({
      status: 400,
      body: { code: 'invalid_request' },
    });
    expect(await snapshotScopeHeads(core, administrator.session, 'server', 'server')).toEqual(
      headsBeforeRefusal
    );
    expect((await readStandingConfig(core, administrator.session, catalogKey)).document).toEqual(
      seededDoc
    );
    expect(
      await listServerConfigApplyAuditIds(core, administrator.session, 'config.apply')
    ).toEqual(applyAuditsBefore);

    // 3. Multi-document Server bundle with a valid sibling change + invalid mixed catalog refuses 400 atomically.
    const validSiblingDoc = structuredClone(presetsBeforeRefusal.document);
    validSiblingDoc.tiers.core = [{ provider: 'openrouter', model: 'sample/must-not-commit' }];
    const sibling = {
      kind: 'model-presets',
      instanceId: 'default',
      text: JSON.stringify(validSiblingDoc),
    };
    const catalog = {
      kind: 'model-catalog',
      instanceId: 'default',
      text: JSON.stringify(seededDoc),
    };
    const reason = 'Bundle with empty catalog provider must refuse 400 atomically.';
    const reviewed = (
      await reviewBundle(core, administrator.session, {
        ...buildServerBundle([sibling, catalog], reason),
        expectedReadSets: {
          'model-presets/default': presetsBeforeRefusal.readSet,
          'model-catalog/default': catalogBeforeRefusal.readSet,
        },
      })
    ).command;
    const bundleRefused = await callBound(
      core,
      'config.bundle-apply',
      {
        ...reviewed,
        ...buildServerBundle([sibling, { ...catalog, text: mixedInvalidText }], reason),
      },
      administrator.session
    );
    expect(bundleRefused, bundleRefused.raw).toMatchObject({
      status: 400,
      body: { code: 'invalid_request' },
    });
    expect(await snapshotScopeHeads(core, administrator.session, 'server', 'server')).toEqual(
      headsBeforeRefusal
    );
    expect((await readStandingConfig(core, administrator.session, catalogKey)).document).toEqual(
      seededDoc
    );
    expect((await readStandingConfig(core, administrator.session, presetsKey)).document).toEqual(
      presetsBeforeRefusal.document
    );
    expect(
      await listServerConfigApplyAuditIds(core, administrator.session, 'config.bundle-apply')
    ).toEqual(bundleAuditsBefore);

    // 4. Control: empty catalog providers: {} stays valid and round-trips through read and export.
    const readEmpty = await applyStandingConfig(
      core,
      administrator.session,
      catalogKey,
      { schemaVersion: 1, providers: {} },
      catalogBeforeRefusal,
      'Empty catalog providers map stays valid.'
    );
    expect(readEmpty.document).toEqual({ schemaVersion: 1, providers: {} });
    emptyCatalogRevision = readEmpty.currentRevisionId!;
    emptyCatalogDigest = await assertExportMatches(
      core,
      administrator.session,
      catalogKey,
      readEmpty
    );
  } finally {
    await core.stop();
  }

  // Restart, confirm empty catalog persisted, then apply nonempty provider control and verify restart + export.
  core = await startCore({ dataRoot, mode: 'server' });
  try {
    const readEmptyAfterRestart = await readStandingConfig(core, administrator.session, catalogKey);
    expect(readEmptyAfterRestart.currentRevisionId).toBe(emptyCatalogRevision);
    expect(readEmptyAfterRestart.document).toEqual({ schemaVersion: 1, providers: {} });
    expect(
      await assertExportMatches(core, administrator.session, catalogKey, readEmptyAfterRestart)
    ).toBe(emptyCatalogDigest);

    const nonemptyDoc = { schemaVersion: 1, providers: { fixture: { models: { probe: {} } } } };
    const readNonempty = await applyStandingConfig(
      core,
      administrator.session,
      catalogKey,
      nonemptyDoc,
      readEmptyAfterRestart,
      'Nonempty catalog provider stays valid.'
    );
    expect(readNonempty.document).toEqual(nonemptyDoc);
    nonemptyCatalogRevision = readNonempty.currentRevisionId!;
    nonemptyCatalogDigest = await assertExportMatches(
      core,
      administrator.session,
      catalogKey,
      readNonempty
    );
  } finally {
    await core.stop();
  }

  core = await startCore({ dataRoot, mode: 'server' });
  try {
    const afterRestart = await readStandingConfig(core, administrator.session, catalogKey);
    expect(afterRestart.currentRevisionId).toBe(nonemptyCatalogRevision);
    expect(afterRestart.document).toEqual({
      schemaVersion: 1,
      providers: { fixture: { models: { probe: {} } } },
    });
    expect(await assertExportMatches(core, administrator.session, catalogKey, afterRestart)).toBe(
      nonemptyCatalogDigest
    );
  } finally {
    await core.stop();
  }
}, 120_000);
