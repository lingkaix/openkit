// Contract: docs/core/storage.md (the usage ledger records knowledge writes).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapabilityUsageResponseSchema } from '@openkit/app-api-schemas';
import { describe, expect, it } from 'vitest';
import { knowledgeOperationRequest } from './test-support/knowledge-operation.js';
import { operationRequest } from './test-support/operation-request.js';
import {
  artifactDigest,
  createApp,
  createDemoStore,
  fixtureKnowledgeBytes,
  fixtureNotebook,
  fixturePage,
  useServerRouteFixtures,
} from './test-support/server-route-fixture.js';
import { closeTestCoreDb, createTestCoreDb } from './test-support/store.js';

useServerRouteFixtures();

describe('Workspace Notebook usage ledger', () => {
  it('records usage for Workspace Notebook page writes', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-knowledge-notebook-usage-'));
    const coreDb = createTestCoreDb(dataRoot);
    const store = await createDemoStore({ dataRoot });
    const app = await createApp({ coreDb, dataRoot, store });
    const createRes = await app.request(
      ...knowledgeOperationRequest(
        'knowledge.notebook.create',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        {
          method: 'POST',
          body: JSON.stringify({
            requestId: '0190f4c8-0000-7000-8000-000000000201',
            path: 'usage-preference.md',
            summary: 'Create usage page',
            baseRevision: fixtureNotebook(store).publishedRevision(),
            content: fixturePage('Temporary preference', 'Remove this after the test.'),
          }),
          headers: { 'content-type': 'application/json' },
        }
      )
    );
    expect(createRes.status, await createRes.clone().text()).toBe(200);
    expect((await createRes.json()).changedPageIds).toEqual(['usage-preference']);
    const knowledge = { id: 'usage-preference' };

    const updateRes = await app.request(
      ...knowledgeOperationRequest(
        'knowledge.notebook.update',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        {
          method: 'PATCH',
          body: JSON.stringify({
            requestId: '0190f4c8-0000-7000-8000-000000000213',
            baseRevision: fixtureNotebook(store).publishedRevision(),
            changes: [
              {
                path: `${knowledge.id}.md`,
                content: fixtureKnowledgeBytes(store, knowledge.id)!.replace(
                  'Temporary preference',
                  'Updated preference'
                ),
              },
            ],
            summary: 'Update usage page',
          }),
          headers: { 'content-type': 'application/json' },
        }
      )
    );
    expect(updateRes.status).toBe(200);

    const deleteRes = await app.request(
      ...knowledgeOperationRequest(
        'knowledge.notebook.delete',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        {
          method: 'DELETE',
          body: JSON.stringify({
            requestId: '0190f4c8-0000-7000-8000-000000000214',
            baseRevision: fixtureNotebook(store).publishedRevision(),
            path: `${knowledge.id}.md`,
            summary: 'Remove usage page',
            expectedContentDigest: artifactDigest(fixtureKnowledgeBytes(store, knowledge.id)!),
            confirmRemoval: true,
          }),
          headers: { 'content-type': 'application/json' },
        }
      )
    );

    expect(deleteRes.status).toBe(200);

    const listRes = await app.request(
      ...knowledgeOperationRequest('knowledge.notebook.list', {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      })
    );
    const list = (await listRes.json()) as { pages: Array<{ id: string }> };

    expect(list.pages.some((entry) => entry.id === knowledge.id)).toBe(false);

    const usageRes = await app.request(
      ...operationRequest(
        'usage.read',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        {}
      )
    );
    expect(usageRes.status, await usageRes.clone().text()).toBe(200);
    const usage = CapabilityUsageResponseSchema.parse(await usageRes.json());
    expect(
      usage.capabilityCalls.filter((call) =>
        [
          'knowledge.notebook.create',
          'knowledge.notebook.update',
          'knowledge.notebook.delete',
        ].includes(call.capabilityId)
      )
    ).toEqual([
      expect.objectContaining({
        capabilityId: 'knowledge.notebook.create',
        operation: 'knowledge.notebook.create',
        serviceRef: 'knowledge-store',
        status: 'succeeded',
      }),
      expect.objectContaining({
        capabilityId: 'knowledge.notebook.update',
        operation: 'knowledge.notebook.update',
        serviceRef: 'knowledge-store',
        status: 'succeeded',
      }),
      expect.objectContaining({
        capabilityId: 'knowledge.notebook.delete',
        operation: 'knowledge.notebook.delete',
        serviceRef: 'knowledge-store',
        status: 'succeeded',
      }),
    ]);
    expect(
      usage.usageRecords.filter((record) =>
        [
          'knowledge-notebook-create',
          'knowledge-notebook-update',
          'knowledge-notebook-delete',
        ].includes(record.source)
      )
    ).toEqual([
      expect.objectContaining({ source: 'knowledge-notebook-create' }),
      expect.objectContaining({ source: 'knowledge-notebook-update' }),
      expect.objectContaining({ source: 'knowledge-notebook-delete' }),
    ]);

    closeTestCoreDb(coreDb);
  });
});
