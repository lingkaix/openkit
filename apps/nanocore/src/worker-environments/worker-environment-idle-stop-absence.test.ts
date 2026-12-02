import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OPERATION_DEFINITIONS,
  operationToolName,
  WORKER_ENVIRONMENT_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import { afterEach, describe, expect, it } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { createAppOpenApiDocument } from '../openapi.js';
import type { CoreDb } from '../storage/db.js';
import { createApp } from '../test-support/app.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from '../test-support/store.js';

const OPERATION_ID = 'worker-environment.idle-stop';
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

describe('withdrawn worker-environment.idle-stop', () => {
  const fixtures: Array<{ dataRoot: string; databases: CoreDb[] }> = [];
  afterEach(async () => {
    for (const fixture of fixtures.splice(0).reverse()) {
      await disposeTestStore(fixture.dataRoot, ...fixture.databases);
    }
  });

  it('is absent from OpenAPI, the operation list, the CLI bundle and MCP, and the old route is unknown', async () => {
    expect(Object.hasOwn(OPERATION_DEFINITIONS, OPERATION_ID)).toBe(false);
    expect(Object.hasOwn(WORKER_ENVIRONMENT_OPERATION_DEFINITIONS, OPERATION_ID)).toBe(false);
    const nativeToolNames = Object.entries(OPERATION_DEFINITIONS)
      .filter(([, definition]) => definition.remoteMcp === 'native')
      .map(([id]) => operationToolName(id));
    expect(nativeToolNames).not.toContain(operationToolName(OPERATION_ID));

    const document = createAppOpenApiDocument();
    expect(document.paths).not.toHaveProperty(`/api/app/operations/${OPERATION_ID}`);
    expect(document['x-openkit-operation-stability']).not.toHaveProperty(OPERATION_ID);
    expect(JSON.stringify(document)).not.toContain(OPERATION_ID);

    const cli = spawnSync(
      process.execPath,
      [join(repoRoot, 'skills/openkit-ops/scripts/openkit'), 'ops', 'describe', OPERATION_ID],
      { cwd: tmpdir(), encoding: 'utf8', env: {}, timeout: 15_000 }
    );
    expect(cli.error).toBeUndefined();
    expect(cli.signal).toBeNull();
    expect(cli.status).toBe(2);
    expect(cli.stderr).toBe('');
    expect(JSON.parse(cli.stdout)).toMatchObject({
      ok: false,
      error: {
        code: 'operation_not_found',
        message: `Unknown operation: ${OPERATION_ID}`,
      },
    });

    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-idle-stop-absent-'));
    fixtures.push({ dataRoot, databases: [] });
    const app = createApp({ dataRoot, store: createTestStore({ dataRoot }) });
    const post = (path: string) =>
      app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: 'ws_00000000-0000-7000-8000-000000000001' }),
      });
    const removed = await post(`/api/app/operations/${OPERATION_ID}`);
    const unknown = await post('/api/app/operations/worker-environment.not-a-command');
    const removedBody = await removed.text();
    const unknownBody = await unknown.text();
    expect(removed.status).toBe(404);
    expect(removed.status).toBe(unknown.status);
    expect(removedBody).toBe(unknownBody);
    expect(removedBody).not.toContain('worker_environment_unavailable');

    const mcpRoot = mkdtempSync(join(tmpdir(), 'openkit-idle-stop-mcp-'));
    const mcpStore = createTestStore({ dataRoot: mcpRoot });
    const coreDb = createTestCoreDb(mcpRoot);
    fixtures.push({ dataRoot: mcpRoot, databases: [coreDb] });
    const issued = createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: ensureLocalUser(coreDb),
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const mcpApp = createApp({
      coreDb,
      dataRoot: mcpRoot,
      mode: 'server',
      store: mcpStore,
    });
    const mcp = async (method: string, params: unknown) => {
      const response = await mcpApp.request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${issued.secret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const body = await response.text();
      expect(response.status, body).toBe(200);
      return JSON.parse(body) as {
        result?: {
          tools?: Array<{ name: string }>;
          isError?: boolean;
          content?: Array<{ text: string }>;
        };
      };
    };
    const listed = await mcp('tools/list', {});
    expect(listed.result?.tools?.map((tool) => tool.name)).not.toContain(
      operationToolName(OPERATION_ID)
    );
    const called = await mcp('tools/call', {
      name: 'openkit_call',
      arguments: { operation: OPERATION_ID, input: {} },
    });
    expect(called.result?.isError).toBe(true);
    expect(JSON.parse(called.result?.content?.[0]?.text ?? '{}')).toMatchObject({
      code: 'unsupported_operation',
      message: 'Unknown operation.',
    });
    const searched = await mcp('tools/call', {
      name: 'openkit_search',
      arguments: { query: OPERATION_ID },
    });
    const items = JSON.parse(searched.result?.content?.[0]?.text ?? '{}').items as Array<{
      id: string;
    }>;
    expect(items.some((item) => item.id === OPERATION_ID)).toBe(false);
  });
});
