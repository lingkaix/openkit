import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BootReadinessSnapshot } from '@openkit/app-api-schemas';
import { PROTOCOL_VERSION } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listSqliteAuditEvents } from './audit-events.js';
import { computeBootReadinessSnapshot } from './bootstrap/readiness.js';
import { StoreRecordNotFoundError } from './lib/store.js';
import { openExistingAppDb } from './storage/app-db.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { openCoreDb } from './storage/db.js';
import { applyMigrations } from './storage/migrate.js';
import { createApp, createLoopbackAppFetch } from './test-support/app.js';
import { createDemoStore } from './test-support/demo-store.js';
import { testEntityId } from './test-support/entity-ids.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { remoteMcpInvocation } from './test-support/remote-mcp-invocation.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

const appId = '00000000-0000-4000-a000-000000000001';
const recordId = '00000000-0000-4000-a000-000000000002';
const presentationId = 'pres_00000000-0000-7b16-a832-90f20c8ff3da';
const schema = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Migration proof',
  purpose: 'Proof',
  collections: [
    {
      name: 'entries',
      type: 'base',
      description: 'Entries',
      fields: [{ name: 'note', type: 'text', required: true, description: 'Note' }],
      indexes: [],
    },
  ],
};
const event = {
  version: 'v0.9',
  action: {
    name: 'refresh',
    surfaceId: 'surface',
    sourceComponentId: 'button',
    timestamp: '2026-10-03T00:00:00.000Z',
  },
};
const publish = {
  threadId: 'th_00000000-0000-7000-8000-000000000001',
  turnId: testEntityId('tu', 'missing-turn'),
  title: 'Proof',
  fallbackText: 'Proof',
  messages: [{}, {}],
  source: {
    kind: 'item',
    itemId: testEntityId('it', 'missing-item'),
    contentDigest: `sha256:${'0'.repeat(64)}`,
  },
  actions: [],
};
const base = '/api/app/workspaces/ws_00000000-0000-7000-8000-000000000001';
const cases = [
  ['kernel.apps.list', 'GET', '/light-apps', {}, {}, 200],
  ['kernel.apps.create', 'POST', '/light-apps', schema, {}, 201],
  [
    'kernel.schema.update',
    'PUT',
    `/light-apps/${appId}/schema`,
    { expectedAppRevision: 1, expectedSchemaRevision: 1, schema },
    { appId },
    503,
  ],
  [
    'kernel.apps.retire',
    'POST',
    `/light-apps/${appId}/retire`,
    { expectedAppRevision: 1 },
    { appId },
    503,
  ],
  [
    'kernel.records.list',
    'GET',
    `/light-apps/${appId}/collections/entries/records?schemaRevision=1`,
    { schemaRevision: 1 },
    { appId, collection: 'entries' },
    503,
  ],
  [
    'kernel.records.get',
    'GET',
    `/light-apps/${appId}/collections/entries/records/${recordId}?schemaRevision=1`,
    { schemaRevision: 1 },
    { appId, collection: 'entries', recordId },
    503,
  ],
  [
    'kernel.records.update',
    'PATCH',
    `/light-apps/${appId}/collections/entries/records/${recordId}`,
    { schemaRevision: 1, expectedRecordRevision: 1, data: { note: 'Proof' } },
    { appId, collection: 'entries', recordId },
    503,
  ],
  [
    'kernel.records.batch',
    'POST',
    `/light-apps/${appId}/batch`,
    {
      schemaRevision: 1,
      requests: [
        {
          method: 'POST',
          url: '/api/collections/entries/records',
          body: { data: { note: 'Proof' } },
        },
      ],
    },
    { appId },
    503,
  ],
  ['generative-ui.publish', 'POST', '/generative-presentations', publish, {}, 404],
  [
    'generative-ui.get',
    'GET',
    `/generative-presentations/${presentationId}`,
    {},
    { presentationId },
    404,
  ],
  [
    'generative-ui.resource',
    'GET',
    `/generative-presentations/${presentationId}/resource`,
    {},
    { presentationId },
    404,
  ],
  [
    'generative-ui.refresh',
    'POST',
    `/generative-presentations/${presentationId}/refresh`,
    event,
    { presentationId },
    404,
  ],
  [
    'generative-ui.action',
    'POST',
    `/generative-presentations/${presentationId}/actions`,
    event,
    { presentationId },
    404,
  ],
] as const;

/** Explicit local membership and retained Workspace authority, without a permissive request helper. */
async function fixture(getBootReadiness?: () => BootReadinessSnapshot) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-generative-cutover-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  return {
    coreDb,
    store,
    app: createApp({ coreDb, dataRoot, store, ...(getBootReadiness ? { getBootReadiness } : {}) }),
  };
}

describe('Generative operation cutover', () => {
  it.each(cases)(
    'retires the authorized former binding for %s',
    async (_id, method, path, body) => {
      const f = await fixture();
      try {
        const response = await f.app.request(`${base}${path}`, {
          method,
          headers: { 'content-type': 'application/json', 'x-openkit-request-id': randomUUID() },
          ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
        });
        expect(response.status).toBe(404);
        expect(response.headers.get('content-type')).toContain('text/plain');
        expect(await response.text()).toBe('404 Not Found');
      } finally {
        f.coreDb.sqlite.close();
      }
    }
  );
  it.each(cases)(
    'reaches the same native outcome through %s',
    async (id, _method, _path, body, selectors, status) => {
      const f = await fixture();
      try {
        const response = await f.app.request(`/api/app/operations/${id}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-openkit-request-id': randomUUID() },
          body: JSON.stringify({
            ...body,
            ...selectors,
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          }),
        });
        expect(response.status).toBe(status);
        const result = await response.json();
        if (status >= 400)
          expect(result).toMatchObject({
            code: status === 503 ? 'unavailable' : 'not_found',
            protocolVersion: expect.any(String),
          });
        else if (id === 'kernel.apps.list')
          expect(result).toMatchObject({ totalItems: 0, items: [] });
        else expect(result).toMatchObject({ title: schema.title, lifecycle: 'active' });
      } finally {
        f.coreDb.sqlite.close();
      }
    }
  );
});

it('keeps native revisions, replay and atomic batch outcomes through the typed client and derived CLI', async () => {
  const f = await fixture();
  const { createCoreClient } = await import('../../../packages/core-client/src/index.js');
  const { operationCatalog } = await import(
    new URL('../../../skills/openkit-operations.mjs', import.meta.url).href
  );
  const client = createCoreClient({
    baseUrl: 'http://nanocore.test',
    fetch: createLoopbackAppFetch(f.app),
  });
  const cli = async (id: string, input: unknown) => {
    const row = operationCatalog.find((entry: { id: string }) => entry.id === id);
    expect(row).toBeDefined();
    return row.handler({ client }, row.inputSchema.parse(input));
  };
  try {
    const input = {
      ...schema,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      requestId: randomUUID(),
    };
    const created = await client.operations['kernel.apps.create'](input as never);
    expect(await cli('kernel.apps.create', input)).toEqual(created);
    const scope = { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', appId: created.appId };
    const record = await client.operations['kernel.records.create']({
      ...scope,
      collection: 'entries',
      schemaRevision: 1,
      data: { note: 'Original' },
    });
    const selectors = { ...scope, collection: 'entries', recordId: record.id };
    const update = {
      ...selectors,
      requestId: randomUUID(),
      schemaRevision: 1,
      expectedRecordRevision: 1,
      data: { note: 'Updated' },
    };
    const updated = await client.operations['kernel.records.update'](update);
    expect(updated).toMatchObject({ revision: 2, data: { note: 'Updated' } });
    expect(await cli('kernel.records.update', update)).toEqual(updated);
    await expect(
      client.operations['kernel.records.update']({
        ...update,
        requestId: randomUUID(),
        data: { note: 'Stale' },
      })
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });
    expect(
      await client.operations['kernel.records.get']({ ...selectors, schemaRevision: 1 })
    ).toEqual(updated);
    const batch = {
      ...scope,
      requestId: randomUUID(),
      schemaRevision: 1,
      requests: [
        {
          method: 'POST' as const,
          url: '/api/collections/entries/records',
          body: { data: { note: 'Batch' } },
        },
      ],
    };
    const batched = await cli('kernel.records.batch', batch);
    expect(batched.items).toHaveLength(1);
    expect(await cli('kernel.records.batch', batch)).toEqual(batched);
    await expect(
      client.operations['kernel.records.batch']({
        ...batch,
        requestId: randomUUID(),
        requests: [
          ...batch.requests,
          {
            method: 'PATCH',
            url: `/api/collections/entries/records/${record.id}`,
            body: { expectedRecordRevision: 1, data: { note: 'Stale batch' } },
          },
        ],
      })
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });
    const listed = await client.operations['kernel.records.list']({
      ...scope,
      collection: 'entries',
      schemaRevision: 1,
    });
    expect(listed.items).toHaveLength(2);
    expect(listed.items.find((item) => item.id === record.id)).toEqual(updated);
    const newSchema = { ...created.schema!, title: 'Updated title' };
    const { appId: _appId, schemaRevision: _revision, ...proposal } = newSchema;
    const changed = await cli('kernel.schema.update', {
      ...scope,
      requestId: randomUUID(),
      expectedAppRevision: created.appRevision,
      expectedSchemaRevision: 1,
      schema: proposal,
    });
    expect(changed).toMatchObject({ appRevision: 2, schemaRevision: 2, title: 'Updated title' });
    const retired = await cli('kernel.apps.retire', {
      ...scope,
      requestId: randomUUID(),
      expectedAppRevision: changed.appRevision,
    });
    expect(retired.lifecycle).toBe('retired');
    const apps = await client.operations['kernel.apps.list']({
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    expect(apps.items).toHaveLength(1);
    expect(apps.items[0]).toMatchObject({ appId: created.appId, lifecycle: 'retired' });
    await expect(
      client.operations['kernel.records.update']({
        ...update,
        requestId: randomUUID(),
        schemaRevision: 2,
        expectedRecordRevision: 2,
      })
    ).rejects.toMatchObject({ status: 400, code: 'unsupported_operation' });
    expect(
      (await client.operations['kernel.records.get']({ ...selectors, schemaRevision: 2 })).data
    ).toEqual({ note: 'Updated' });
  } finally {
    f.coreDb.sqlite.close();
  }
});

it('names the affected records in mixed-batch audit evidence without duplicating replay effects', async () => {
  const f = await fixture();
  const { createCoreClient } = await import('../../../packages/core-client/src/index.js');
  const client = createCoreClient({
    baseUrl: 'http://nanocore.test',
    fetch: createLoopbackAppFetch(f.app),
  });
  try {
    const created = await client.operations['kernel.apps.create']({
      ...schema,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      requestId: randomUUID(),
    } as never);
    const scope = { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', appId: created.appId };
    const selectors = { ...scope, collection: 'entries', schemaRevision: 1 };
    const record = await client.operations['kernel.records.create']({
      ...selectors,
      data: { note: '514 private initial value' },
    });
    await client.operations['kernel.records.update']({
      ...selectors,
      recordId: record.id,
      expectedRecordRevision: 1,
      data: { note: '514 private updated value' },
    });
    const batch = {
      ...scope,
      requestId: randomUUID(),
      schemaRevision: 1,
      requests: [
        {
          method: 'POST' as const,
          url: '/api/collections/entries/records',
          body: { data: { note: '514 private created value' } },
        },
        {
          method: 'PATCH' as const,
          url: `/api/collections/entries/records/${record.id}`,
          body: { expectedRecordRevision: 2, data: { note: '514 private batch value' } },
        },
      ],
    };
    const result = await client.operations['kernel.records.batch'](batch);
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({
      revision: 1,
      data: { note: '514 private created value' },
    });
    expect(result.items[1]).toMatchObject({
      id: record.id,
      revision: 3,
      data: { note: '514 private batch value' },
    });
    const appDb = openExistingAppDb(f.store.getDataRoot()!, scope.workspaceId, scope.appId);
    try {
      const beforeReplay = listSqliteAuditEvents(appDb.sqlite);
      const events = beforeReplay.filter((audit) => audit.action === 'kernel.records.batch');
      expect(events).toHaveLength(1);
      const audit = events[0]!;
      expect(audit).toMatchObject({
        resource: `light-app:${created.appId}`,
        resourceRevision: 1,
        actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        requestId: batch.requestId,
        threadId: null,
        turnId: null,
        itemId: null,
        capabilityCallId: null,
        outcome: 'succeeded',
      });
      // Audit owner155 permits direct stable IDs; no summary wording or encoding is specified.
      // Record/schema revision association also requires independent review of the actual summary.
      expect.soft(audit.summary).toContain(created.schema!.collections[0]!.id);
      for (const item of result.items) expect.soft(audit.summary).toContain(item.id);
      expect(audit.summary).not.toContain('514 private');
      expect(await client.operations['kernel.records.batch'](batch)).toEqual(result);
      expect(listSqliteAuditEvents(appDb.sqlite)).toEqual(beforeReplay);
      const listed = await client.operations['kernel.records.list'](selectors);
      expect(listed.items).toHaveLength(2);
      expect(listed.items.find((item) => item.id === record.id)).toEqual(result.items[1]);
    } finally {
      appDb.sqlite.close();
    }
  } finally {
    f.coreDb.sqlite.close();
  }
});

it('preserves publication, JSON resources, refresh and conditional action receipts across HTTP and remote MCP', async () => {
  let acceptingProductWork = true;
  const f = await fixture(() => ({
    ...computeBootReadinessSnapshot({ bootId: 'boot_ui' }),
    acceptingProductWork,
  }));
  const { createCoreClient } = await import('../../../packages/core-client/src/index.js');
  const { createOpenKitAccessTokenRecord } = await import('./auth/access-token-store.js');
  const client = createCoreClient({
    baseUrl: 'http://nanocore.test',
    fetch: createLoopbackAppFetch(f.app),
  });
  const token = createOpenKitAccessTokenRecord(f.coreDb, {
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    scope: 'workspace',
    workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
    expiresAt: '2999-01-01T00:00:00.000Z',
  });
  const mcp = async (operation: string, input: unknown, expectedError?: string) => {
    const response = await f.app.request('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token.secret}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: remoteMcpInvocation(operation, input),
      }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.error).toBeUndefined();
    const result = JSON.parse(body.result.content[0].text);
    if (expectedError) {
      expect(body.result.isError).toBe(true);
      expect(result.code).toBe(expectedError);
    } else expect(body.result.isError, JSON.stringify(result)).not.toBe(true);
    return result;
  };
  try {
    const created = await client.operations['kernel.apps.create']({
      ...schema,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    } as never);
    const scope = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      appId: created.appId,
      collection: 'entries',
      schemaRevision: 1,
    };
    const record = await client.operations['kernel.records.create']({
      ...scope,
      data: { note: 'Original' },
    });
    const collection = created.schema!.collections[0]!;
    const turn = await f.store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Edit note',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    const publication = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      requestId: randomUUID(),
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: turn.id,
      title: 'Edit note',
      fallbackText: 'Edit note',
      messages: [
        {
          version: 'v0.9',
          createSurface: {
            surfaceId: 'surface',
            catalogId: 'urn:openkit:a2ui:catalog:native:v1',
            sendDataModel: false,
          },
        },
        {
          version: 'v0.9',
          updateComponents: {
            surfaceId: 'surface',
            components: [
              { id: 'root', component: 'Column', children: ['note', 'save', 'refresh'] },
              {
                id: 'note',
                component: 'TextField',
                label: 'Note',
                value: { path: '/records/0/data/note' },
              },
              {
                id: 'save',
                component: 'Button',
                child: 'save-label',
                action: {
                  event: {
                    name: 'save',
                    context: {
                      expectedRecordRevision: { path: '/records/0/revision' },
                      values: { path: '/records/0/data' },
                    },
                  },
                },
              },
              { id: 'save-label', component: 'Text', text: 'Save' },
              {
                id: 'refresh',
                component: 'Button',
                child: 'refresh-label',
                action: { event: { name: 'refresh' } },
              },
              { id: 'refresh-label', component: 'Text', text: 'Refresh' },
            ],
          },
        },
      ],
      source: {
        kind: 'kernel-records',
        appId: created.appId,
        collectionId: collection.id,
        schemaRevision: 1,
        query: { perPage: 1, filter: `id = "${record.id}"`, fields: 'note' },
      },
      actions: [
        {
          name: 'save',
          componentId: 'save',
          kind: 'kernel-record-update',
          recordId: record.id,
          writableFieldIds: [collection.fields[0]!.id],
        },
        { name: 'refresh', componentId: 'refresh', kind: 'refresh' },
      ],
    };
    const published = await client.operations['generative-ui.publish'](publication as never);
    expect(await mcp('generative-ui.publish', publication)).toEqual(published);
    const selected = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      presentationId: published.id,
    };
    expect(await mcp('generative-ui.get', selected)).toEqual(published);
    const resource = await client.operations['generative-ui.resource'](selected);
    expect(await mcp('generative-ui.resource', selected)).toEqual(resource);
    expect(JSON.parse(resource.text)).toEqual(published.messages.slice(0, 2));
    const refreshed = await mcp('generative-ui.refresh', {
      ...selected,
      ...event,
      action: { ...event.action, sourceComponentId: 'refresh' },
    });
    expect(refreshed.messages[0].updateDataModel.value.records[0]).toMatchObject({
      revision: 1,
      data: { note: 'Original' },
    });
    const action = {
      ...selected,
      requestId: randomUUID(),
      version: 'v0.9',
      action: {
        ...event.action,
        name: 'save',
        sourceComponentId: 'save',
        context: { expectedRecordRevision: 1, values: { note: 'Saved' } },
      },
    };
    expect((await mcp('generative-ui.action', action)).record).toMatchObject({
      revision: 2,
      data: { note: 'Saved' },
    });
    expect((await client.operations['generative-ui.action'](action as never)).record).toMatchObject(
      { revision: 2, data: { note: 'Saved' } }
    );
    await expect(
      client.operations['generative-ui.action']({ ...action, requestId: randomUUID() } as never)
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });
    const observed = await client.operations['kernel.records.get']({
      ...scope,
      recordId: record.id,
    });
    expect(observed).toMatchObject({ revision: 2, data: { note: 'Saved' } });
    const appDb = openExistingAppDb(f.store.getDataRoot()!, scope.workspaceId, scope.appId);
    try {
      const actionEvents = listSqliteAuditEvents(appDb.sqlite).filter(
        (audit) => audit.action === 'kernel.records.update'
      );
      expect(actionEvents).toHaveLength(1);
      expect(actionEvents[0]).toMatchObject({ threadId: null, turnId: null });
      expect(actionEvents[0]!.itemId).toBe(
        f.store.listAllItems().find((item) => item.type === 'generative-ui-reference')!.id
      );
    } finally {
      appDb.sqlite.close();
    }

    acceptingProductWork = false;
    const blocked = {
      ...action,
      requestId: randomUUID(),
      action: {
        ...action.action,
        context: { expectedRecordRevision: 2, values: { note: 'Blocked' } },
      },
    };
    await expect(client.operations['generative-ui.action'](blocked as never)).rejects.toMatchObject(
      { status: 503, code: 'product_work_unavailable' }
    );
    await mcp('generative-ui.action', blocked, 'product_work_unavailable');
    await mcp(
      'generative-ui.publish',
      { ...publication, requestId: randomUUID() },
      'product_work_unavailable'
    );
    expect(
      await client.operations['kernel.records.get']({ ...scope, recordId: record.id })
    ).toEqual(observed);
    expect(
      f.store.listAllItems().filter((item) => item.type === 'generative-ui-reference')
    ).toHaveLength(1);
  } finally {
    f.coreDb.sqlite.close();
  }
});

it('retains Workspace availability failures and refuses before any app or presentation write', async () => {
  const f = await fixture();
  const available = f.store.getWorkspace.bind(f.store);
  const lookup = vi.spyOn(f.store, 'getWorkspace').mockImplementation(() => {
    throw new StoreRecordNotFoundError('Workspace record is missing.');
  });
  try {
    for (const [id, input, status] of [
      ['kernel.apps.create', schema, 400],
      ['generative-ui.publish', publish, 500],
    ] as const) {
      const response = await f.app.request(`/api/app/operations/${id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-openkit-request-id': randomUUID() },
        body: JSON.stringify({ ...input, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' }),
      });
      expect(response.status).toBe(status);
      if (status === 400)
        expect(await response.json()).toMatchObject({
          code: 'invalid_request',
          message: 'Workspace record is missing.',
        });
      else
        expect(await response.json()).toEqual({
          protocolVersion: PROTOCOL_VERSION,
          code: 'internal_error',
          message: 'Internal Server Error',
        });
    }
    expect(lookup).toHaveBeenCalledWith('ws_00000000-0000-7000-8000-000000000001');
    lookup.mockImplementation(available);
    const response = await f.app.request('/api/app/operations/kernel.apps.list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws_00000000-0000-7000-8000-000000000001' }),
    });
    expect(await response.json()).toMatchObject({ totalItems: 0, items: [] });
    expect(
      f.store.listAllItems().filter((item) => item.type === 'generative-ui-reference')
    ).toHaveLength(0);
  } finally {
    lookup.mockRestore();
    f.coreDb.sqlite.close();
  }
});

it('refuses read-only and revoked credentials before any newly migrated Kernel or UI write', async () => {
  const f = await fixture();
  const server = createApp({
    mode: 'server',
    coreDb: f.coreDb,
    dataRoot: f.store.getDataRoot()!,
    store: f.store,
  });
  const { createOpenKitAccessTokenRecord, revokeOpenKitAccessTokenRecord } = await import(
    './auth/access-token-store.js'
  );
  const token = createOpenKitAccessTokenRecord(f.coreDb, {
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    scope: 'workspace-readonly',
    workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
    expiresAt: '2999-01-01T00:00:00.000Z',
  });
  const headers = { authorization: `Bearer ${token.secret}`, 'content-type': 'application/json' };
  const read = () =>
    server.request('/api/app/operations/kernel.apps.list', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: 'ws_00000000-0000-7000-8000-000000000001' }),
    });
  try {
    const response = await read();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ totalItems: 0, items: [] });
    for (const [id, input] of [
      ['kernel.apps.create', schema],
      ['generative-ui.publish', publish],
    ] as const) {
      const denied = await server.request(`/api/app/operations/${id}`, {
        method: 'POST',
        headers: { ...headers, 'x-openkit-request-id': randomUUID() },
        body: JSON.stringify({ ...input, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' }),
      });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ code: 'workspace_access_denied' });
    }
    const unchanged = await read();
    expect(await unchanged.json()).toMatchObject({ totalItems: 0, items: [] });
    expect(
      f.store.listAllItems().filter((item) => item.type === 'generative-ui-reference')
    ).toHaveLength(0);
    revokeOpenKitAccessTokenRecord(f.coreDb, token.record.tokenId);
    expect((await read()).status).toBe(401);
  } finally {
    f.coreDb.sqlite.close();
  }
});

it('refuses caller-supplied executing lineage in the native public mutation input', async () => {
  const f = await fixture();
  try {
    const requestId = randomUUID();
    const response = await f.app.request('/api/app/operations/kernel.apps.create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
      body: JSON.stringify({
        ...schema,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        requestId,
        threadId: publish.threadId,
        turnId: publish.turnId,
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'invalid_request' });
    const listed = await f.app.request('/api/app/operations/kernel.apps.list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws_00000000-0000-7000-8000-000000000001' }),
    });
    expect(await listed.json()).toMatchObject({ totalItems: 0 });
  } finally {
    f.coreDb.sqlite.close();
  }
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});

it('refuses an oversized app inventory without truncating owner-created titles', async () => {
  const f = await fixture();
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  const title = 'T'.repeat(192 * 1024);
  try {
    for (let index = 0; index < 11; index += 1) {
      const response = await f.app.request('/api/app/operations/kernel.apps.create', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-openkit-request-id': randomUUID() },
        body: JSON.stringify({ ...schema, title, workspaceId }),
      });
      expect(response.status).toBe(201);
      expect((await response.json()).title).toBe(title);
    }
    const small = await f.app.request('/api/app/operations/kernel.apps.list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId, perPage: 1 }),
    });
    expect(small.status).toBe(200);
    const page = await small.json();
    expect(page.totalItems).toBe(11);
    expect(page.items).toHaveLength(1);
    expect(page.items[0].title).toBe(title);
    expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThan(2 * 1024 * 1024);
    const response = await f.app.request('/api/app/operations/kernel.apps.list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId, perPage: 100 }),
    });
    expect.soft(response.status).toBe(400);
    const body = await response.json();
    expect(body.code).toBe('limit_exceeded');
  } finally {
    f.coreDb.sqlite.close();
  }
});

it('refuses an oversized mutation before records, Audit or receipts change', async () => {
  const f = await fixture();
  const { createCoreClient } = await import('../../../packages/core-client/src/index.js');
  const client = createCoreClient({
    baseUrl: 'http://nanocore.test',
    fetch: createLoopbackAppFetch(f.app),
  });
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  let appDb: ReturnType<typeof openExistingAppDb> | undefined;
  try {
    const definition = (await import('@openkit/protocol/retained')).LightAppSchemaInputSchema.parse(
      schema
    );
    const created = await client.operations['kernel.apps.create']({
      ...definition,
      workspaceId,
      requestId: randomUUID(),
    });
    const scope = { workspaceId, appId: created.appId, schemaRevision: created.schemaRevision };
    const small = await client.operations['kernel.records.batch']({
      ...scope,
      requestId: randomUUID(),
      requests: [
        {
          method: 'POST',
          url: '/api/collections/entries/records',
          body: { data: { note: 'Accepted small batch.' } },
        },
      ],
    });
    expect(small.items).toHaveLength(1);
    expect(small.items[0]!.data.note).toBe('Accepted small batch.');
    const query = { ...scope, collection: 'entries' };
    const beforeRecords = await client.operations['kernel.records.list'](query);
    appDb = openExistingAppDb(f.store.getDataRoot()!, workspaceId, created.appId);
    const beforeAudit = appDb.sqlite
      .prepare('SELECT * FROM audit_events ORDER BY audit_event_id')
      .all();
    const beforeReceipts = appDb.sqlite
      .prepare('SELECT * FROM idempotency_requests ORDER BY request_key')
      .all();
    const oversized = {
      ...scope,
      requestId: randomUUID(),
      requests: [
        {
          method: 'POST' as const,
          url: '/api/collections/entries/records',
          body: { data: { note: 'Must not commit.' }, padding: 'x'.repeat(1024 * 1024) },
        },
      ],
    };
    expect(Buffer.byteLength(JSON.stringify(oversized), 'utf8')).toBeGreaterThan(1024 * 1024);
    // The absolute ceiling forbids commit; invalid body shape may also refuse before the byte check.
    await expect.soft(client.operations['kernel.records.batch'](oversized)).rejects.toMatchObject({
      status: 400,
      code: expect.stringMatching(/^(validation_failed|limit_exceeded)$/),
    });
    expect.soft(await client.operations['kernel.records.list'](query)).toEqual(beforeRecords);
    expect
      .soft(appDb.sqlite.prepare('SELECT * FROM audit_events ORDER BY audit_event_id').all())
      .toEqual(beforeAudit);
    expect(
      appDb.sqlite.prepare('SELECT * FROM idempotency_requests ORDER BY request_key').all()
    ).toEqual(beforeReceipts);
  } finally {
    appDb?.sqlite.close();
    f.coreDb.sqlite.close();
  }
});

it('discovers the fixed Kernel vocabulary and returns precise revision and query failures', async () => {
  const f = await fixture();
  const { createCoreClient } = await import('@openkit/core-client');
  const client = createCoreClient({
    baseUrl: 'http://nanocore.test',
    fetch: createLoopbackAppFetch(f.app),
  });
  try {
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const app = await client.operations['kernel.apps.create']({
      ...schema,
      workspaceId,
      requestId: randomUUID(),
    } as never);
    const scope = { workspaceId, appId: app.appId };
    const current = await client.operations['kernel.apps.get'](scope);
    // Data Operations217/223 and Semantic Discovery require the complete inspected vocabulary.
    expect.soft(current.capabilities).toMatchObject({
      maxAppDirectories: 128,
      maxSchemaBytes: 256 * 1024,
      maxCollections: 16,
      maxFields: 64,
      maxIndexes: 8,
      maxIndexFields: 4,
      maxRecords: 10_000,
      maxDataObjectBytes: 16 * 1024,
      maxTextBytes: 4096,
      maxMutationRequestBytes: 1024 * 1024,
      maxReadResponseBytes: 2 * 1024 * 1024,
      maxBatchEntries: 50,
      maxFilterBytes: 2048,
      maxPredicates: 32,
      maxGroupingDepth: 4,
      maxPerPage: 100,
      maxOffset: 10_000,
      maxSortFields: 3,
      maxSelectValues: 100,
      maxNameLength: 63,
    });
    expect
      .soft(new Set((current.capabilities as unknown as { operations?: string[] }).operations))
      .toEqual(
        new Set([
          'kernel.apps.list',
          'kernel.apps.create',
          'kernel.apps.get',
          'kernel.schema.update',
          'kernel.apps.retire',
          'kernel.records.list',
          'kernel.records.get',
          'kernel.records.create',
          'kernel.records.update',
          'kernel.records.batch',
          'kernel.apps.instantiate',
          'kernel.schema.activate',
          'kernel.snapshots.list',
          'kernel.snapshots.rollback',
          'kernel.format.upgrade',
        ])
      );
    const record = await client.operations['kernel.records.create']({
      ...scope,
      collection: 'entries',
      schemaRevision: 1,
      data: { note: 'Retain the original value.' },
    });
    const selector = { ...scope, collection: 'entries', recordId: record.id };
    await expect
      .soft(
        client.operations['kernel.records.update']({
          ...selector,
          requestId: randomUUID(),
          schemaRevision: 1,
          expectedRecordRevision: 2,
          data: { note: 'Must not commit.' },
        })
      )
      .rejects.toMatchObject({
        code: 'conflict',
        details: { expectedRevision: 2, currentRevision: 1 },
      });
    await expect
      .soft(
        client.operations['kernel.apps.retire']({
          ...scope,
          requestId: randomUUID(),
          expectedAppRevision: 2,
        })
      )
      .rejects.toMatchObject({
        code: 'conflict',
        details: { expectedRevision: 2, currentRevision: 1 },
      });
    const { appId: _appId, schemaRevision: _schemaRevision, ...proposal } = app.schema!;
    await expect
      .soft(
        client.operations['kernel.schema.update']({
          ...scope,
          requestId: randomUUID(),
          expectedAppRevision: 1,
          expectedSchemaRevision: 2,
          schema: proposal,
        })
      )
      .rejects.toMatchObject({
        code: 'conflict',
        details: { expectedRevision: 2, currentRevision: 1 },
      });
    await expect
      .soft(client.operations['kernel.records.get']({ ...selector, schemaRevision: 2 }))
      .rejects.toMatchObject({
        code: 'schema_stale',
        details: { expectedRevision: 2, currentRevision: 1 },
      });
    for (const query of [
      { filter: 'missing = true' },
      { sort: 'missing' },
      { fields: 'missing' },
    ]) {
      const path = Object.keys(query)[0]!;
      await expect
        .soft(
          client.operations['kernel.records.list']({
            ...scope,
            collection: 'entries',
            schemaRevision: 1,
            ...query,
          })
        )
        .rejects.toMatchObject({ code: 'validation_failed', path: [path] });
    }
    expect(
      await client.operations['kernel.records.get']({ ...selector, schemaRevision: 1 })
    ).toEqual(record);
    expect(await client.operations['kernel.apps.get'](scope)).toMatchObject({
      appRevision: 1,
      schemaRevision: 1,
      lifecycle: 'active',
    });
  } finally {
    f.coreDb.sqlite.close();
  }
});
