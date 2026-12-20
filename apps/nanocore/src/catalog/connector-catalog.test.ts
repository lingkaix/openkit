// openkit-test-platform: posix
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ConnectorConnection,
  ConnectorDeclaration,
  ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import { createCoreClient } from '@openkit/core-client';
import { expect, it, onTestFinished } from 'vitest';
import { actionDiscovery } from '../administration/server-mcp-operations.js';
import { listServerAuditEvents } from '../audit-events.js';
import { createOperationInvocation } from '../operation-composition.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { createApp, createLoopbackAppFetch } from '../test-support/app.js';
import {
  DEMO_THREAD_ID,
  DEMO_WORKSPACE_ID,
  seedDemoWorkspace,
} from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { createTestOperationsAdministrator } from '../test-support/operations-delegation.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from '../test-support/store.js';
import { admitTestWorkerTurn } from '../test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import {
  CatalogConflictError,
  CatalogForbiddenError,
  connectorCatalog,
  loadResourceCatalog,
  resourceCatalogDocumentPath,
} from './resource-catalog.js';

const { publishConnector, connectorActions, connectorStillBound, resolveConnectorAction } =
  connectorCatalog;
const { operationView } = actionDiscovery;
const workspaceId = testEntityId('ws', 'food-chain');
const connection = {
  connectionId: 'group',
  corporationId: 'demo',
  region: 'SEA' as const,
  workspaceIds: [workspaceId],
  grants: {
    appKey: testEntityId('grant', 'application'),
    secretKey: testEntityId('grant', 'signing'),
  },
};
function manifest(purpose = 'List authorized shops'): ConnectorDeclaration {
  return {
    kind: 'http',
    authentication: 'restosuite-signature',
    actions: [
      {
        id: 'list_shops',
        purpose,
        effect: 'read',
        objectType: 'Shop',
        targets: ['corporationId'],
        input: { type: 'object', properties: {}, required: [] },
        output: {
          type: 'object',
          required: ['list'],
          properties: {
            list: {
              type: 'array',
              maxItems: 100,
              items: {
                type: 'object',
                required: ['shopId'],
                properties: {
                  shopId: { type: 'string', maxLength: 64, dataClass: 'workspace' },
                },
              },
            },
          },
        },
        http: {
          method: 'POST',
          path: '/api/v1/bo/shop/queryShopList',
          response: 'biz-data',
          body: { corporationId: { from: 'connection', field: 'corporationId' } },
        },
      },
    ],
  };
}
function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'connector-catalog-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  const store = createTestStore({ dataRoot });
  return { dataRoot, coreDb, store };
}
async function operatorFixture() {
  const f = fixture();
  const operator = await createTestOperationsAdministrator(f.coreDb);
  ensureLocalUser(f.coreDb);
  return { ...f, operator };
}
const target = { catalogScope: { kind: 'server' as const }, entryId: 'restaurants' };

// ENG-DESIGN-FORMAT-1219. Exercise the administrator CLI, JSON route, native Audit and command receipt.
it('stages and inspects a disabled version through the CLI and replays without republishing', async () => {
  const f = await operatorFixture();
  const app = createApp(f);
  const client = createCoreClient({
    baseUrl: 'http://127.0.0.1',
    headers: { authorization: 'Bearer ' + f.operator.token.secret },
    fetch: createLoopbackAppFetch(app),
  });
  const { operationCatalog } = await import(
    new URL('../../../../skills/openkit-operations.mjs', import.meta.url).href
  );
  const cli = (id: string, input: unknown) => {
    const op = operationCatalog.find((item: { id: string }) => item.id === id);
    return op.handler({ client }, op.inputSchema.parse(input));
  };
  const input = {
    ...target,
    declaration: manifest(),
    requestId: randomUUID(),
    expectedRevision: 0,
  };
  const staged = await cli('administration.connector-stage', input);
  expect(staged.revision).toBe(1);
  expect(await cli('administration.connector-stage', input)).toEqual(staged);
  expect(
    listServerAuditEvents(f.coreDb)
      .filter((event) => event.requestId === input.requestId)
      .map((event) => event.outcome)
      .sort()
  ).toEqual(['succeeded', 'unknown']);
  const state = await cli('administration.connector-inspect', target);
  expect(state).toMatchObject({
    revision: 1,
    entry: { currentDigest: null, binding: null },
    versions: [{ digest: staged.versionDigest, declaration: input.declaration }],
  });
  await expect(
    cli('administration.connector-select', {
      ...target,
      versionDigest: staged.versionDigest,
      connection,
      requestId: randomUUID(),
      expectedRevision: 1,
    })
  ).rejects.toMatchObject({ status: 403 });
  expect(await cli('administration.connector-inspect', target)).toEqual(state);
  await cli('administration.connector-remove', {
    ...target,
    requestId: randomUUID(),
    expectedRevision: 1,
  });
  expect(await cli('administration.connector-stage', input)).toMatchObject({
    versionDigest: staged.versionDigest,
  });
  expect(await cli('administration.connector-inspect', target)).toMatchObject({
    revision: 2,
    entry: { removed: true },
    versions: state.versions,
  });
});

it.each([{ kind: 'server' as const }, { kind: 'workspace' as const, workspaceId }])(
  'replaces one reviewed $kind source across readers and keeps an in-flight pin until withdrawal',
  (owner) => {
    const { dataRoot } = fixture();
    const base = { dataRoot, owner, entryId: target.entryId };
    const load = (scope: ResourceCatalogOwner) => loadResourceCatalog(dataRoot, scope);
    const read = () => [...connectorActions(load(owner), owner, workspaceId)];
    const stage = (expectedRevision: number, declaration: unknown) =>
      publishConnector({ ...base, kind: 'stage', expectedRevision, declaration });
    const select = (expectedRevision: number, versionDigest: string) =>
      publishConnector({
        ...base,
        kind: 'select',
        expectedRevision,
        versionDigest,
        connection,
        authorize: (review) =>
          review.version.digest === versionDigest &&
          review.entryId === target.entryId &&
          review.connection.grants.appKey === connection.grants.appKey,
      });
    const first = stage(0, manifest()).connectors!.versions[0]!;
    expect(read()).toEqual([]);
    select(1, first.digest);
    const [pin] = read();
    expect(pin!.version).toBe(first.digest);
    expect(() => {
      pin!.action.http.body.corporationId = { from: 'constant', value: false };
    }).toThrow();
    expect(
      resolveConnectorAction(load, { ...pin!, workspaceId: testEntityId('ws', 'other') })
    ).toBeNull();
    const second = stage(2, manifest('List all group shops')).connectors!.versions[1]!;
    expect(resolveConnectorAction(load, pin!)).toEqual(pin);
    select(3, second.digest);
    expect(() => select(3, first.digest)).toThrow(CatalogConflictError);
    expect(() => select(4, `sha256:${'0'.repeat(64)}`)).toThrow();
    const [replacement] = read();
    expect(replacement!.version).toBe(second.digest);
    expect(replacement!.bindingRevision).toBe(pin!.bindingRevision);
    expect(resolveConnectorAction(load, pin!)).toBeNull();
    expect(resolveConnectorAction(load, { ...replacement!, bindingRevision: 99 })).toBeNull();
    expect(connectorStillBound(load, pin!)).toBe(true);
    expect(pin!.action.purpose).toBe('List authorized shops');
    const visible = [
      ...operationView(
        read(),
        (entry) => entry.origin === 'connector' || entry.id === 'workspace.read'
      ),
    ];
    expect(visible.map((item) => item.origin)).toEqual(['core', 'connector']);
    expect([...operationView(read(), () => false)]).toEqual([]);
    select(4, first.digest);
    expect(read()[0]!.version).toBe(first.digest);
    publishConnector({ ...base, kind: 'disable', expectedRevision: 5 });
    expect(read()).toEqual([]);
    expect(connectorStillBound(load, pin!)).toBe(false);
    select(6, second.digest);
    expect(connectorStillBound(load, pin!)).toBe(false);
    publishConnector({ ...base, kind: 'remove', expectedRevision: 7 });
    expect(read()).toEqual([]);
    expect(() => select(8, first.digest)).toThrow(CatalogForbiddenError);
    expect(load(owner).connectors!.versions).toEqual([first, second]);
  }
);

it('keeps the selected digest on malformed mappings, incompatible bindings and denied grants', () => {
  const { dataRoot } = fixture();
  const base = { dataRoot, owner: target.catalogScope, entryId: target.entryId };
  const initial = publishConnector({
    ...base,
    kind: 'stage',
    declaration: manifest(),
    expectedRevision: 0,
  });
  const versionDigest = initial.connectors!.versions[0]!.digest;
  const select = {
    ...base,
    kind: 'select' as const,
    connection,
    versionDigest,
    expectedRevision: 1,
  };
  publishConnector({ ...select, authorize: () => true });
  const path = resourceCatalogDocumentPath(dataRoot, base.owner);
  const before = readFileSync(path);
  const action = manifest().actions[0]!;
  for (const changed of [
    { actions: [action, action] },
    { authentication: 'bearer' },
    ...[
      { effect: 'write' },
      { id: 'workspace.read' },
      { targets: ['absent'] },
      { targets: ['corporationId', 'corporationId'] },
      {
        output: {
          type: 'object',
          required: [],
          properties: { name: { type: 'string', maxLength: 5 } },
        },
      },
      { input: { $ref: 'https://invalid.test' } },
      ...[
        { path: 'https://invalid.test' },
        { headers: {} },
        { path: '/api/v1/bo/menu/getShopMenuInfoV2' },
        { body: { ...action.http.body, extra: { from: 'input', field: 'absent' } } },
        { body: { corporationId: { from: 'constant', value: 123 } } },
        { body: { expression: 'run()' } },
        { path: '/api/v1/purchaseOrderRpcFindAndAcceptBatchOp' },
      ].map((http) => ({ http: { ...action.http, ...http } })),
    ].map((change) => ({ actions: [{ ...action, ...change }] })),
  ])
    expect(() =>
      publishConnector({
        ...base,
        kind: 'stage',
        declaration: { ...manifest(), ...changed },
        expectedRevision: 2,
      })
    ).toThrow();
  expect(() =>
    publishConnector({ ...select, expectedRevision: 2, authorize: () => false })
  ).toThrow(CatalogForbiddenError);
  expect(() =>
    publishConnector({
      ...select,
      expectedRevision: 2,
      connection: { ...connection, workspaceIds: [workspaceId, workspaceId] },
      authorize: () => true,
    })
  ).toThrow();
  expect(readFileSync(path)).toEqual(before);
  const stored = JSON.parse(before.toString());
  stored.connectors.versions[0].description = 'keep';
  writeFileSync(path, JSON.stringify(stored));
  publishConnector({ ...base, kind: 'disable', expectedRevision: 2 });
  const retained = JSON.parse(readFileSync(path, 'utf8'));
  expect(retained.connectors.versions[0].description).toBe('keep');
  expect(loadResourceCatalog(dataRoot, base.owner).connectors!.versions[0]).not.toHaveProperty(
    'description'
  );
  retained.connectors.versions[0].declaration.actions[0].purpose = 'changed';
  writeFileSync(path, JSON.stringify(retained));
  expect(() => loadResourceCatalog(dataRoot, base.owner)).toThrow(/connector version/);
});

it('serializes competing Workspace publications and filters the current operation view before disclosure', async () => {
  const f = await operatorFixture();
  const operator = { kind: 'public' as const, actor: f.operator.actor };
  await seedDemoWorkspace(f.store);
  const workspaceId = DEMO_WORKSPACE_ID;
  recordWorkspaceOwnerMembership({
    coreDb: f.coreDb,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
    workspaceId,
  });
  const actor = {
    kind: 'public' as const,
    actor: { kind: 'local' as const, userId: FIXTURE_LOCAL_USER_ID },
  };
  const catalogScope = { kind: 'workspace' as const, workspaceId };
  const selector = { catalogScope, entryId: target.entryId };
  let visible = true;
  const invoke = createOperationInvocation({
    ...f,
    inflightCommands: new WeakMap(),
    authorizeConnectorSelection: (selection, context) =>
      context.actorRef.kind === 'integration' &&
      context.actorRef.id === f.operator.token.tokenId &&
      selection.connection.connectionId === 'group',
    discoverConnectorAction: (descriptor) =>
      visible && descriptor.workspaceId === workspaceId && descriptor.action.id === 'list_shops',
  });
  const stage = (purpose: string) =>
    invoke(
      'administration.connector-stage',
      { ...selector, expectedRevision: 0, requestId: randomUUID(), declaration: manifest(purpose) },
      operator
    );
  const results = await Promise.allSettled([stage('First mapping'), stage('Second mapping')]);
  expect(results.filter((result) => result.status === 'rejected')).toMatchObject([
    { reason: { status: 409 } },
  ]);
  const state = await invoke('administration.connector-inspect', selector, actor);
  expect(state.versions).toHaveLength(1);
  expect(loadResourceCatalog(f.dataRoot, { kind: 'server' }).connectors).toBeUndefined();
  await invoke(
    'administration.connector-select',
    {
      ...selector,
      expectedRevision: 1,
      requestId: randomUUID(),
      versionDigest: state.versions[0]!.digest,
      connection: { ...connection, workspaceIds: [workspaceId] },
    },
    operator
  );
  const search = () => invoke('action.search', { workspaceId, query: 'mapping', limit: 1 }, actor);
  const result = await search();
  expect(result.items).toHaveLength(1);
  const item = result.items[0]!;
  const pin = {
    workspaceId,
    key: item.key,
    version: item.version,
    bindingRevision: item.bindingRevision,
  };
  const detail = await invoke('action.describe', pin, actor);
  expect(detail).toMatchObject({ output: manifest().actions[0]!.output });
  expect(JSON.stringify(detail)).not.toContain(connection.grants.secretKey);
  expect(detail).not.toHaveProperty('http');
  await expect(invoke('action.read', { ...pin, arguments: {} }, actor)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    invoke('action.call', { ...pin, requestId: randomUUID(), arguments: {} }, actor)
  ).rejects.toMatchObject({ status: 404 });
  visible = false;
  expect(await search()).toEqual({ items: [] });
  await expect(invoke('action.describe', pin, actor)).rejects.toMatchObject({ status: 404 });
  await expect(
    invoke('action.describe', { ...pin, key: { origin: 'core', id: 'workspace.read' } }, actor)
  ).rejects.toMatchObject({ status: 400 });
});

// ACTION-REGISTRY-DESIGN-V2-1219 §6. Package selection is a ceiling on live discovery.
it('limits Worker Action discovery to current authorized connector pins from this Turn', async () => {
  const f = fixture();
  ensureLocalUser(f.coreDb);
  await seedDemoWorkspace(f.store);
  const workspaceId = DEMO_WORKSPACE_ID;
  const actor = { kind: 'user' as const, id: FIXTURE_LOCAL_USER_ID };
  recordWorkspaceOwnerMembership({ coreDb: f.coreDb, workspaceId, ownerUserId: actor.id });
  const turn = await f.store.createTurn(
    workspaceId,
    DEMO_THREAD_ID,
    'Inspect the connector',
    actor,
    null,
    { agentId: 'agent_codex_host', executorKind: 'worker', status: 'pending' }
  );
  const lineage = {
    workspaceId,
    threadId: DEMO_THREAD_ID,
    turnId: turn.id,
    launchId: testEntityId('launch', 'connector-launch'),
    packageSnapshotId: 'selected-package',
  };
  admitTestWorkerTurn(f.store, turn, lineage.launchId, {
    attemptId: testEntityId('attempt', 'connector-attempt'),
    environmentPackageSnapshotId: lineage.packageSnapshotId,
  });
  const requestId = randomUUID();
  const entry = createSchedulerAdmissionEntry(f.coreDb, {
    backendId: 'nanohost',
    queueEntryId: 'queue_connector',
    requestId,
    triggerActor: actor,
    workspaceId,
    threadId: lineage.threadId,
    turnId: lineage.turnId,
    inputRef: schedulerFixtureInput(workspaceId, lineage.turnId, 'Inspect the connector'),
    requestedAgentId: 'agent_codex_host',
  });
  recordTestExecutionAttempt(f.coreDb, {
    entry,
    attemptId: testEntityId('attempt', 'connector-attempt'),
    launchId: lineage.launchId,
    inputRef: lineage.packageSnapshotId,
    bindingRef: 'binding_connector',
    sessionCompatibilityKey: 'connector',
    now: () => new Date().toISOString(),
  });
  const base = { owner: target.catalogScope, entryId: target.entryId, dataRoot: f.dataRoot };
  const stage = publishConnector({
    ...base,
    kind: 'stage',
    expectedRevision: 0,
    declaration: manifest(),
  });
  const version = stage.connectors!.versions[0]!.digest;
  const select = (expectedRevision: number) =>
    publishConnector({
      ...base,
      kind: 'select',
      expectedRevision,
      versionDigest: version,
      connection: { ...connection, workspaceIds: [workspaceId] },
      authorize: () => true,
    });
  select(1);
  const descriptor = [
    ...connectorActions(loadResourceCatalog(f.dataRoot, base.owner), base.owner, workspaceId),
  ][0]!;
  const selected = {
    scope: 'server' as const,
    entryId: base.entryId,
    version,
    bindingRevision: descriptor.bindingRevision,
  };
  const pin = { key: descriptor.key, version, bindingRevision: descriptor.bindingRevision };
  let granted = true;
  const invoke = createOperationInvocation({
    ...f,
    inflightCommands: new WeakMap(),
    discoverConnectorAction: () => granted,
  });
  const worker = { kind: 'worker' as const, actor, lineage, requestId, bindings: { workspaceId } };
  const search = { query: 'shops', limit: 1 };
  const admitted = { ...worker, connectors: [selected] };
  for (const context of [
    worker,
    { ...worker, connectors: [] },
    { ...worker, connectors: [{ ...selected, scope: 'workspace' as const }] },
    { ...worker, connectors: [{ ...selected, entryId: 'other' }] },
    { ...worker, connectors: [{ ...selected, version: `sha256:${'0'.repeat(64)}` }] },
    { ...worker, connectors: [{ ...selected, bindingRevision: selected.bindingRevision + 1 }] },
  ]) {
    expect(await invoke('action.search', search, context)).toEqual({ items: [] });
    await expect(invoke('action.describe', pin, context)).rejects.toMatchObject({ status: 404 });
  }
  expect(await invoke('action.search', search, admitted)).toMatchObject({ items: [pin] });
  expect(await invoke('action.describe', pin, admitted)).toMatchObject(pin);
  await expect(
    invoke('action.search', search, {
      ...admitted,
      lineage: { ...lineage, packageSnapshotId: 'other' },
    })
  ).rejects.toMatchObject({ status: 403 });
  granted = false;
  expect(await invoke('action.search', search, admitted)).toEqual({ items: [] });
  granted = true;
  publishConnector({ ...base, kind: 'disable', expectedRevision: 2 });
  expect(await invoke('action.search', search, admitted)).toEqual({ items: [] });
  select(3);
  expect(await invoke('action.search', search, admitted)).toEqual({ items: [] });
  await expect(invoke('action.describe', pin, admitted)).rejects.toMatchObject({ status: 404 });
});

// Vault Model and ENG-DESIGN-FORMAT-1219. Only exact, current Server grants can activate a connector.
it('requires two distinct current Server connector grants for the exact reviewed target', async () => {
  const f = await operatorFixture();
  const vaultUnlockState = createVaultUnlockState({
    backendKind: 'encrypted-file',
    storeDir: join(f.dataRoot, 'server/vault'),
  });
  const masterKey = randomBytes(32);
  vaultUnlockState.unlock({ masterKey });
  onTestFinished(() => {
    vaultUnlockState.lock();
    masterKey.fill(0);
  });
  const invoke = createOperationInvocation({
    ...f,
    vaultUnlockState,
    inflightCommands: new WeakMap(),
  });
  const operator = { kind: 'public' as const, actor: f.operator.actor };
  const stage = (expectedRevision: number, purpose: string) =>
    invoke(
      'administration.connector-stage',
      {
        ...target,
        requestId: randomUUID(),
        expectedRevision,
        declaration: manifest(purpose),
      },
      operator
    );
  const first = await stage(0, 'List shops');
  const second = await stage(1, 'Changed mapping');
  const versionDigest = first.versionDigest;
  const { grants: _unused, ...account } = connection;
  const reference = async () =>
    (
      await invoke(
        'vault.server-mcp-secret-create',
        {
          requestId: randomUUID(),
          material: randomUUID(),
        },
        operator
      )
    ).referenceId;
  const app = await reference();
  const signing = await reference();
  const reviewed = { entryId: target.entryId, versionDigest, connection: account };
  const issue = (referenceId: string, slot: 'appKey' | 'secretKey') =>
    invoke(
      'vault.server-mcp-grant-create',
      {
        requestId: randomUUID(),
        referenceId,
        connectorTarget: { ...reviewed, slot },
      },
      operator
    );
  const select = (binding: ConnectorConnection, digest = versionDigest, expectedRevision = 2) =>
    invoke(
      'administration.connector-select',
      {
        ...target,
        requestId: randomUUID(),
        expectedRevision,
        versionDigest: digest,
        connection: binding,
      },
      operator
    );
  await expect(
    invoke(
      'vault.server-mcp-grant-create',
      {
        requestId: randomUUID(),
        referenceId: app,
        targetCapabilityId: 'mcp.call-tool',
        connectorTarget: { ...reviewed, slot: 'appKey' },
      },
      operator
    )
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    invoke(
      'vault.server-mcp-grant-create',
      {
        requestId: randomUUID(),
        referenceId: app,
        connectorTarget: { ...reviewed, slot: 'appKey', versionDigest: `sha256:${'0'.repeat(64)}` },
      },
      operator
    )
  ).rejects.toMatchObject({ status: 404 });
  const appGrant = await issue(app, 'appKey');
  const signingGrant = await issue(signing, 'secretKey');
  const shared = await invoke(
    'vault.server-mcp-grant-create',
    {
      requestId: randomUUID(),
      referenceId: app,
    },
    operator
  );
  const sameReference = await issue(app, 'secretKey');
  const grants = { appKey: appGrant.grantId, secretKey: signingGrant.grantId };
  const binding = { ...account, grants };
  const denied = { status: 403 };
  for (const change of [
    { connectionId: 'another' },
    { corporationId: 'another' },
    { region: 'EU' as const },
    { workspaceIds: [workspaceId, testEntityId('ws', 'other')] },
    { grants: { ...grants, appKey: shared.grantId } },
    { grants: { ...grants, secretKey: sameReference.grantId } },
    { grants: { appKey: signingGrant.grantId, secretKey: appGrant.grantId } },
  ]) {
    await expect(select({ ...binding, ...change })).rejects.toMatchObject(denied);
  }
  await expect(select(binding, second.versionDigest)).rejects.toMatchObject(denied);
  vaultUnlockState.lock();
  await expect(select(binding)).rejects.toMatchObject(denied);
  vaultUnlockState.unlock({ masterKey });
  await expect(select(binding)).resolves.toMatchObject({ revision: 3 });
  await invoke(
    'vault.server-mcp-grant-revoke',
    {
      requestId: randomUUID(),
      grantId: signingGrant.grantId,
    },
    operator
  );
  await expect(select(binding, versionDigest, 3)).rejects.toMatchObject(denied);
  expect(await invoke('administration.connector-inspect', target, operator)).toMatchObject({
    revision: 3,
    entry: { currentDigest: versionDigest },
  });
});
