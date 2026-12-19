// Contract: docs/core/fault-tolerance.md (boot readiness closes product admission): a Boot readiness snapshot that blocks product_work refuses product writes, gateway calls and Turn starts with product_work_unavailable while reads stay open.
import { describe, expect, it } from 'vitest';
import { computeBootReadinessSnapshot } from './bootstrap/readiness.js';
import { operationRequest } from './test-support/operation-request.js';
import {
  createApp,
  createDemoStore,
  useServerRouteFixtures,
} from './test-support/server-route-fixture.js';

useServerRouteFixtures();

describe('boot readiness closes product admission', () => {
  it('rejects product work when boot readiness closes product admission', async () => {
    const canonicalStore = await createDemoStore();
    const app = await createApp({
      ...{
        bootReadiness: computeBootReadinessSnapshot({
          bootId: 'boot_failed',
          subsystems: {
            storage: {
              state: 'failed',
              reasons: [
                {
                  code: 'storage.failed',
                  message: 'Storage is unavailable.',
                  blocks: ['product_work'],
                },
              ],
            },
          },
        }),
      },
      store: canonicalStore,
    });
    const canonicalApp = await createApp(
      {
        ...{
          bootReadiness: computeBootReadinessSnapshot({
            bootId: 'boot_failed',
            subsystems: {
              storage: {
                state: 'failed',
                reasons: [
                  {
                    code: 'storage.failed',
                    message: 'Storage is unavailable.',
                    blocks: ['product_work'],
                  },
                ],
              },
            },
          }),
        },
        store: canonicalStore,
      },
      true
    );

    const diagnostics = await app.request(...operationRequest('diagnostics.app', {}));
    const read = await canonicalApp.request('/api/app/operations/workspace.list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const write = await app.request(
      ...operationRequest(
        'workspace.create',
        {},
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Blocked Workspace' }),
        }
      )
    );
    const gateway = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ content: 'Hello', role: 'user' }], model: 'gpt-test' }),
    });
    const responses = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'Hello', model: 'gpt-test' }),
    });
    const turn = await app.request(
      ...operationRequest(
        'turn.start',
        {},
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            input: 'Hello',
            threadId: 'th_00000000-0000-7b57-9450-529f9b9cd0a5',
            workspaceId: 'ws_00000000-0000-78b7-97e1-b6c5b0981867',
          }),
        }
      )
    );

    const threadCount = canonicalStore.listThreads(
      'ws_00000000-0000-7000-8000-000000000001'
    ).length;
    const requestId = 'd366ec14-5110-43ab-b086-94a768a3d1d6';
    const createThread = await canonicalApp.request('/api/app/operations/thread.create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
      body: JSON.stringify({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        name: 'Blocked Thread',
        requestId,
      }),
    });
    expect(createThread.status).toBe(503);
    await expect(createThread.json()).resolves.toMatchObject({ code: 'product_work_unavailable' });
    expect(canonicalStore.listThreads('ws_00000000-0000-7000-8000-000000000001')).toHaveLength(
      threadCount
    );
    const createRecord = await canonicalApp.request('/api/app/operations/kernel.records.create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
      body: JSON.stringify({ workspaceId: 'ws_00000000-0000-7000-8000-000000000001', requestId }),
    });
    expect(createRecord.status).toBe(503);
    await expect(createRecord.json()).resolves.toMatchObject({ code: 'product_work_unavailable' });

    expect(diagnostics.status).toBe(200);
    expect(read.status).toBe(200);
    expect(write.status).toBe(503);
    await expect(write.json()).resolves.toMatchObject({
      code: 'product_work_unavailable',
    });
    expect(gateway.status).toBe(503);
    await expect(gateway.json()).resolves.toMatchObject({
      code: 'product_work_unavailable',
    });
    expect(responses.status).toBe(503);
    await expect(responses.json()).resolves.toMatchObject({
      code: 'product_work_unavailable',
    });

    expect(turn.status).toBe(503);
    await expect(turn.json()).resolves.toMatchObject({
      code: 'product_work_unavailable',
    });
  });
});
