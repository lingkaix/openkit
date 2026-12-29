// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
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
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { issueToken } from '../test-support/outside-agent.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { supplyCommands } from '../test-support/supply-commands.js';

let team: Awaited<ReturnType<typeof seedTeam>>;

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
  expect(denied.status).toBe(403);
  expect(JSON.stringify(denied.body)).not.toContain(secretRef);
  expect(denied.body.code).not.toBe('provider_api_key_reference_changed');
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

async function refused(core: Core, actor: Caller, catalogOnly = false, statuses = [403]) {
  const calls = supplyCommands(team.workspaceId);
  for (const { id, input } of calls) {
    if (catalogOnly && !id.startsWith('catalog.')) continue;
    const reply = await core.call(id, input, actor);
    expect.soft(statuses, `${id} ${reply.body?.code}`).toContain(reply.status);
  }
}

// A-POL-60, A-POL-74, A-POL-80. Use the same authenticated session across a change in authority.
it('requires current administrator authority for every supply command', async () => {
  const { administrator, owner, member, workspaceId } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const before = await supplyState(core);
  for (const person of [owner, member]) await refused(core, person.session);
  for (const scope of ['user', 'workspace', 'workspace-readonly'] as const) {
    const issued = await issueToken(core, administrator, owner, {
      scope,
      workspaceIds: scope === 'user' ? [] : [workspaceId],
    });
    await refused(core, { authorization: `Bearer ${issued.token}` });
  }
  await refused(core, { authorization: `Bearer ${team.setup.token}` });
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
    const { revision } = ok(
      await core.call('catalog.light-app-list', { workspaceId }, elevatedSession)
    );
    const proposal = {
      workspaceId,
      expectedRevision: revision,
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
    await refused(core, elevatedSession);
    expect(await supplyState(core)).toEqual(before);
    await core.stop();
  },
  180_000
);

it('keeps the Workspace lifecycle check for a signed-in administrator', async () => {
  const { workspaceId, administrator, owner } = team;
  const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
  expect(ok(await core.call('workspace.archive', { workspaceId }, owner.session)).state).toBe(
    'archived'
  );
  await refused(core, administrator.session, true, [403, 409]);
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
  await refused(core, administrator.session, true);
  expect(await supplyState(core)).toEqual(before);
  await core.stop();
}, 120_000);

// A-POL-60, A-POL-61, A-POL-74. A stale catalog revision or a missing target exercises
// domain validation past admission without requiring a running external service.
async function admitted(core: Core, workspaceId: string, caller: Caller) {
  for (const { id, input } of supplyCommands(workspaceId)) {
    const reply = await core.call(id, input, caller);
    const outcome = reply.status === 200 ? 'ok' : reply.body?.code;
    expect.soft([200, 400, 404, 409, 422], `${id} ${outcome}`).toContain(reply.status);
    expect.soft(outcome, id).not.toBe('invalid_request');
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
      targetGeneration: wsBefore.targetGeneration,
      expectedRevisionId: wsBefore.currentRevisionId,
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
          targetGeneration: wsBefore.targetGeneration,
          expectedRevisionId: wsBefore.currentRevisionId,
          text: wsCandidateText,
          remove: false,
          reason: 'Must be refused without workspace.configure.',
        },
      ],
    ] as const) {
      const reply = await core.call(op, input, caller);
      expect(reply.status, op).toBe(403);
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
        targetGeneration: outsiderBefore.targetGeneration,
        expectedRevisionId: outsiderBefore.currentRevisionId,
        text: outsiderCandidateText,
        remove: false,
        reason: 'Must be refused for restricted User.',
      },
    ],
  ] as const) {
    const reply = await core.call(op, input, outsider.session);
    expect(reply.status, op).toBe(403);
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

it('refuses cross-owner configuration identically for present and absent targets and blocks administrators from writing another User preferences', async () => {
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
          targetGeneration: wsHead.targetGeneration,
          expectedRevisionId: wsHead.currentRevisionId,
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
    const presentReply = await core.call(op, presentInput, outsider.session);
    const absentReply = await core.call(op, absentInput, outsider.session);
    expect(presentReply.status, op).toBe(403);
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
          targetGeneration: ownerHead.targetGeneration,
          expectedRevisionId: ownerHead.currentRevisionId,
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
    const presentReply = await core.call(op, presentInput, member.session);
    const absentReply = await core.call(op, absentInput, member.session);
    expect(presentReply.status, op).toBe(403);
    expect(absentReply.status, op).toBe(presentReply.status);
    expect(presentReply.body, op).toEqual(absentReply.body);
    for (const secret of [userMarker, ownerSaved.currentRevisionId!, ownerHead.targetGeneration]) {
      expect(presentReply.raw, op).not.toContain(secret);
    }
  }

  // An administrator cannot write another User's preferences (present or absent), while own preferences still work.
  const adminWriteOther = await core.call(
    'config.apply',
    {
      requestId: randomUUID(),
      key: presentUserKey,
      targetGeneration: ownerHead.targetGeneration,
      expectedRevisionId: ownerHead.currentRevisionId,
      text: JSON.stringify({ schemaVersion: 1, workspaces: [] }),
      remove: false,
      reason: 'Administrator must not write another User preferences.',
    },
    administrator.session
  );
  const adminWriteAbsent = await core.call(
    'config.apply',
    {
      requestId: randomUUID(),
      key: absentUserKey,
      targetGeneration: ownerHead.targetGeneration,
      expectedRevisionId: null,
      text: JSON.stringify({ schemaVersion: 1, workspaces: [] }),
      remove: false,
      reason: 'Administrator must not write absent User preferences.',
    },
    administrator.session
  );
  expect(adminWriteOther.status).toBe(403);
  expect(adminWriteAbsent.status).toBe(403);
  expect(adminWriteOther.body).toEqual(adminWriteAbsent.body);
  expect(adminWriteOther.raw).not.toContain(userMarker);
  const ownerAfter = await readStandingConfig(core, owner.session, presentUserKey);
  expect(ownerAfter.currentRevisionId).toBe(ownerHead.currentRevisionId);

  const adminOwnKey = { ...presentUserKey, ownerId: administrator.userId };
  const adminOwnHead = await readStandingConfig(core, administrator.session, adminOwnKey);
  await applyStandingConfig(
    core,
    administrator.session,
    adminOwnKey,
    { ...(adminOwnHead.document ?? { schemaVersion: 1, workspaces: [] }) },
    adminOwnHead,
    'Administrator writes own preferences control.'
  );
  await core.stop();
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
    targetGeneration: wsHead1.targetGeneration,
    expectedRevisionId: wsHead1.currentRevisionId,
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
      targetGeneration: wsHead2.targetGeneration,
      expectedRevisionId: wsHead2.currentRevisionId,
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
    targetGeneration: userHead1.targetGeneration,
    expectedRevisionId: userHead1.currentRevisionId,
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
      targetGeneration: userHead2.targetGeneration,
      expectedRevisionId: userHead2.currentRevisionId,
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

  const currentList = ok(
    await core.call(
      'config.list',
      { scopeKind: 'workspace', ownerId: workspaceId },
      administrator.session
    )
  ) as {
    items: Array<{ key: { kind: string; instanceId: string }; revisionId: string | null }>;
  };
  const expectedRevisions = Object.fromEntries(
    exported.manifest.documents.map((doc) => {
      const slot = `${doc.kind}/${doc.instanceId}`;
      const found = currentList.items.find(
        (item) => item.key.kind === doc.kind && item.key.instanceId === doc.instanceId
      );
      return [slot, found?.revisionId ?? null];
    })
  );
  const bundleReqId = randomUUID();
  const bundlePayload = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    targetGeneration: offHead.targetGeneration,
    expectedRevisions,
    manifest: exported.manifest,
    files: exported.files,
    dryRun: false,
    reason: 'Enable Channels through Workspace bundle.',
    requestId: bundleReqId,
  };

  // (1) Non-admin Workspace member (even with workspace.configure) is refused at authorization (403, not 400).
  const memberBundleReply = await core.call(
    'config.bundle-apply',
    bundlePayload,
    member.session,
    randomUUID()
  );
  expect(memberBundleReply.status).toBe(403);
  const memberDryRunReply = await core.call(
    'config.bundle-apply',
    { ...bundlePayload, dryRun: true, requestId: randomUUID() },
    member.session
  );
  expect(memberDryRunReply.status).toBe(403);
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
  const restrictedList = ok(
    await setupCore.call(
      'config.list',
      { scopeKind: 'workspace', ownerId: workspaceId },
      administrator.session
    )
  ) as {
    items: Array<{ key: { kind: string; instanceId: string }; revisionId: string | null }>;
  };
  const restrictedExpectedRevisions = Object.fromEntries(
    exported.manifest.documents.map((doc) => {
      const slot = `${doc.kind}/${doc.instanceId}`;
      const found = restrictedList.items.find(
        (item) => item.key.kind === doc.kind && item.key.instanceId === doc.instanceId
      );
      return [slot, found?.revisionId ?? null];
    })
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

  const restrictedFirstReqId = randomUUID();
  const restrictedFirst = await restrictedCore.call(
    'config.bundle-apply',
    {
      scopeKind: 'workspace',
      ownerId: workspaceId,
      targetGeneration: restrictedOffHead.targetGeneration,
      expectedRevisions: restrictedExpectedRevisions,
      manifest: exported.manifest,
      files: exported.files,
      dryRun: false,
      reason: 'Must be refused under workspace.configure restriction.',
      requestId: restrictedFirstReqId,
    },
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
