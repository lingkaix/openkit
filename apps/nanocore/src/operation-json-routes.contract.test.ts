// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { ApiErrorSchema } from '@openkit/protocol';
import { afterAll, describe, expect, it } from 'vitest';
import { disposeCores, fixtureRoot, ok, seedTeam, startCore } from './test-support/core-process.js';
import { contentDigest } from './test-support/workspace-content.js';

afterAll(disposeCores);

it('publishes the UUID header for Workspace export and accepts it for export and inline import', async () => {
  const core = await startCore({ dataRoot: await fixtureRoot(), mode: 'local' });
  const workspaceId = ok(await core.call('workspace.create', { name: 'Transfer' })).id;
  const path = '/api/app/operations/workspace.export';
  const document = await core.send('/api/openapi.json', { method: 'GET' });
  expect((await document.json()).paths[path].post.parameters).toContainEqual({
    name: 'x-openkit-request-id',
    in: 'header',
    required: true,
    schema: { type: 'string', format: 'uuid' },
  });
  const missing = await core.request(path, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspaceId }),
  });
  expect(missing).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
  expect((await core.call('workspace.export', { workspaceId })).status).toBe(200);
  const imported = await core.call('artifact.import-inline', {
    workspaceId,
    title: 'File',
    mediaType: 'text/plain',
    byteLength: 1,
    contentDigest: contentDigest('a'),
    contentBase64: 'YQ==',
  });
  expect(imported.status).toBe(201);
});

describe('A-EVO-44 retired and unknown operation HTTP boundary', () => {
  it('omits retired operations from OpenAPI and returns typed ApiError JSON for unmatched operation POSTs while keeping live and non-operation routes intact', async () => {
    const localRoot = await fixtureRoot();
    const localCore = await startCore({ dataRoot: localRoot, mode: 'local' });

    // 1. OpenAPI discovery omits each retired operation and its stability entry.
    const openApiRes = await localCore.send('/api/openapi.json', { method: 'GET' });
    expect(openApiRes.status).toBe(200);
    const openApi = (await openApiRes.json()) as {
      paths: Record<string, unknown>;
      'x-openkit-operation-stability': Record<string, unknown>;
    };
    const retired = ['administration.report-prepare', 'workspace.deleted-recover', 'turn.feedback'];
    for (const opId of retired) {
      expect(openApi.paths[`/api/app/operations/${opId}`]).toBeUndefined();
      expect(openApi['x-openkit-operation-stability'][opId]).toBeUndefined();
    }

    // 2. Posting to a retired operation and to any unknown operation returns typed JSON ApiError.
    for (const opId of [...retired, 'unknown.never-existed']) {
      const response = await localCore.send(`/api/app/operations/${opId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(response.status).toBe(400);
      expect(response.headers.get('content-type')).toContain('application/json');
      const body = ApiErrorSchema.parse(await response.json());
      expect(body.code).toBe('unsupported_operation');
    }

    // 3. Live JSON operations and non-operation routes stay intact.
    const caller = ok(await localCore.call('caller.read', {}));
    expect(caller).toBeTruthy();

    // Streaming operation routes registered before the fallback are not hijacked.
    const streamRes = await localCore.send('/api/app/operations/knowledge.package.export', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(streamRes.status).toBe(400);
    const streamBody = ApiErrorSchema.parse(await streamRes.json());
    expect(streamBody.code).not.toBe('unsupported_operation');

    // Non-operation paths keep standard HTTP 404.
    const nonOpRes = await localCore.send('/api/not-an-operation-path', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(nonOpRes.status).toBe(404);
  });

  it('requires authentication before the unmatched operation fallback in Server mode', async () => {
    const { dataRoot, workspaceId, owner } = await seedTeam();
    const serverCore = await startCore({ dataRoot, mode: 'server', identified: true });

    // Unauthenticated call fails authentication before reaching the fallback.
    const unauth = await serverCore.send('/api/app/operations/administration.report-prepare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(unauth.status).toBe(401);

    // Authenticated call reaches the shared fallback and returns typed JSON ApiError.
    const auth = await serverCore.send(
      '/api/app/operations/administration.report-prepare',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
      owner.session
    );
    expect(auth.status).toBe(400);
    expect(auth.headers.get('content-type')).toContain('application/json');
    const body = ApiErrorSchema.parse(await auth.json());
    expect(body.code).toBe('unsupported_operation');

    // Send the former request for a Turn this caller can still read.
    const { id: threadId } = ok(
      await serverCore.call(
        'thread.create',
        { workspaceId, name: 'Notes', visibility: 'private' },
        owner.session
      )
    );
    const { turnId } = ok(
      await serverCore.call(
        'thread.message-append',
        { workspaceId, threadId, text: 'Recorded' },
        owner.session
      )
    );
    expect(
      ok(await serverCore.call('turn.read', { workspaceId, threadId, turnId }, owner.session)).id
    ).toBe(turnId);
    const path = '/api/app/operations/turn.feedback';
    const stale = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openkit-request-id': randomUUID() },
      body: JSON.stringify({ turnId, rating: 'good', note: null }),
    };
    expect((await serverCore.send(path, stale)).status).toBe(401);
    const refused = await serverCore.send(path, stale, owner.session);
    expect(refused.status).toBe(400);
    expect(refused.headers.get('content-type')).toContain('application/json');
    expect(ApiErrorSchema.parse(await refused.json()).code).toBe('unsupported_operation');
  });
});
