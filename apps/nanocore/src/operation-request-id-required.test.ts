// Contract: docs/core/protocol.md (mutating operations require a request id).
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
  jsonHeaders,
  useServerRouteFixtures,
} from './test-support/server-route-fixture.js';

useServerRouteFixtures();

describe('mutating operations require a request id', () => {
  it('returns invalid_request for missing request ids on all protocol mutating routes', async () => {
    const store = await createDemoStore();
    const app = await createApp({ store });
    const canonicalApp = await createApp({ store }, true);
    const turn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Need input',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    store.createApproval({
      id: 'ap_missing_request',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: turn.id,
      kind: 'permission',
      status: 'pending',
      title: 'Approve',
      description: 'Missing request id.',
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    });

    const cases = [
      app.request(
        ...operationRequest(
          'workspace.update',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {
            method: 'PATCH',
            body: JSON.stringify({ name: 'Missing request id' }),
            headers: jsonHeaders(),
          }
        )
      ),
      canonicalApp.request(
        ...knowledgeOperationRequest(
          'knowledge.notebook.create',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {
            method: 'POST',
            body: JSON.stringify({
              baseRevision: fixtureNotebook(store).publishedRevision(),
              path: 'missing-request-preference.md',
              content: fixturePage('Missing request id', 'Should fail.'),
              summary: 'Missing request id',
            }),
            headers: jsonHeaders(),
          }
        )
      ),
      canonicalApp.request(
        ...knowledgeOperationRequest(
          'knowledge.notebook.update',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          },
          {
            method: 'PATCH',
            body: JSON.stringify({
              baseRevision: fixtureNotebook(store).publishedRevision(),
              changes: [
                { path: 'mem_project.md', content: fixtureKnowledgeBytes(store, 'mem_project')! },
              ],
              summary: 'Missing request id',
            }),
            headers: jsonHeaders(),
          }
        )
      ),
      canonicalApp.request(
        ...knowledgeOperationRequest(
          'knowledge.notebook.delete',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          },
          {
            method: 'DELETE',
            body: JSON.stringify({
              baseRevision: fixtureNotebook(store).publishedRevision(),
              path: 'mem_project.md',
              summary: 'Missing request id',
              expectedContentDigest: artifactDigest(fixtureKnowledgeBytes(store, 'mem_project')!),
              confirmRemoval: true,
            }),
            headers: jsonHeaders(),
          }
        )
      ),
      ((input: Record<string, unknown>) =>
        canonicalApp.request('/api/app/operations/thread.create', {
          method: 'POST',
          headers: {
            ...{ ...jsonHeaders(), 'content-type': 'application/json' },
            ...(typeof input.requestId === 'string'
              ? { 'x-openkit-request-id': input.requestId }
              : {}),
          },
          body: JSON.stringify(input),
        }))({
        ...{ name: 'Missing request id' },
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      }),
      app.request(
        ...operationRequest(
          'turn.start',
          {},
          {
            method: 'POST',
            body: JSON.stringify({
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
              input: 'Missing request id',
            }),
            headers: jsonHeaders(),
          }
        )
      ),
      app.request(
        ...operationRequest(
          'question.answer',
          { userInputRequestId: 'ui_missing_request' },
          {
            method: 'POST',
            body: JSON.stringify({
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
              answers: { question: ['Missing request id'] },
            }),
            headers: jsonHeaders(),
          }
        )
      ),
      app.request(
        ...operationRequest(
          'pending-request.withdraw',
          { pendingRequestId: 'ui_missing_request' },
          {
            method: 'POST',
            body: JSON.stringify({
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
            }),
            headers: jsonHeaders(),
          }
        )
      ),
      app.request(
        ...operationRequest(
          'approval.respond',
          { approvalRequestId: 'ap_missing_request' },
          {
            method: 'POST',
            body: JSON.stringify({
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
              turnId: turn.id,
              decision: 'granted',
            }),
            headers: jsonHeaders(),
          }
        )
      ),
    ];

    for (const responsePromise of cases) {
      const response = await responsePromise;

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('invalid_request');
      expect(body.message).toBe('Invalid operation input.');
      expect(body.details.fields).toContain('requestId');
    }
  });
});
