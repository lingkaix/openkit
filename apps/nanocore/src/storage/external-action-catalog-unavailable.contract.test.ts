import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
} from '../auth/access-token.js';
import {
  applyAccessTokenLifecycleOffMain,
  ensureLocalUserOffMain,
} from '../auth/identity-storage.js';
import { computeBootReadinessSnapshot, createBootId } from '../bootstrap/readiness.js';
import { resourceCatalogDocumentPath } from '../catalog/resource-catalog.js';
import { composeCore } from '../composition/compose.js';
import { createRuntimeConfigManager, loadStartupBootAndConfig } from '../config/runtime-config.js';
import {
  readBootReleaseIdentity,
  SOURCE_BUILD_WORKER_IMAGE,
} from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { mcpToolDef } from '../test-support/mcp-action-fixture.js';
import { createMcpHttpStub } from '../test-support/mcp-http-stub.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { prepareDatabases } from './boot-preparation.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { admitDataRootForBoot } from './db.js';
import { DEFAULT_FILE_RESERVE_BYTES } from './file-reserve.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { ensureLayout, ensureUserLayout, workspaceGenerationPath } from './fs-layout.js';

interface OperationReply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function parseMcpToolReply(result: {
  readonly content: unknown;
  readonly isError?: boolean | undefined;
}): { readonly refused: boolean; readonly text: string; readonly json: Record<string, unknown> } {
  const texts = (result.content as ReadonlyArray<{ readonly text: string }>).map(
    (part) => part.text
  );
  const text = texts[0] ?? '';
  let json: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      json = parsed as Record<string, unknown>;
    }
  } catch {
    json = {};
  }
  return { refused: result.isError === true, text, json };
}

/*
 * Contract test for A-MED-18 / A-STO-37 (S2 SQLite Supply replacement for retired catalog.json
 * corruption check): when a Workspace's persisted `supply.catalog/default` revision fails digest
 * verification in Workspace SQLite while Server Supply, Workspace membership, and Policy remain
 * healthy, `action.search`, `action.describe`, `action.read`, and `action.call` MUST all fail
 * closed with `503 action_unavailable` over both `/api/app/operations/*` and `/mcp`, with zero
 * upstream MCP calls.
 */
describe('External Action fail-closed 503 when Workspace SQLite Supply catalog is unreadable (A-MED-18, A-STO-37)', () => {
  it('returns 503 action_unavailable across search, describe, read, and call over HTTP and /mcp with zero upstream calls', async () => {
    const received: string[] = [];
    const stub = await createMcpHttpStub({
      toolNames: ['read_note', 'write_note'],
      onCall: (message) => received.push(message),
    });
    cleanups.push(() => stub.close());

    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-action-catalog-unavail-'));
    const stopping = new AbortController();
    let httpServer: ReturnType<typeof serve> | undefined;
    let mcpClient: Client | undefined;
    cleanups.push(async () => {
      await mcpClient?.close().catch(() => undefined);
      if (httpServer) {
        await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      }
      stopping.abort();
      await shutdownCoreStorageClient(dataRoot, { drain: true }).catch(() => undefined);
      await shutdownFileWorker(500).catch(() => undefined);
      rmSync(dataRoot, { recursive: true, force: true });
    });

    const freshInitialization = await admitDataRootForBoot(dataRoot);
    ensureLayout(dataRoot, { seedLegacyConfigTemplates: false });
    await prepareDatabases(dataRoot, {
      freshInitialization,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const localUserId = await ensureLocalUserOffMain(dataRoot, { freshInitialization });
    ensureUserLayout(dataRoot, localUserId);

    const bootId = createBootId();
    const vault = createVaultUnlockState({ dataRoot });
    await vault.unlock({ masterKey: randomBytes(32) });
    cleanups.push(async () => {
      vault.lock();
    });

    const startup = loadStartupBootAndConfig({
      dataRoot,
      env: { OPENKIT_CORE_MODE: 'local' },
    });
    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: startup.initialSnapshot,
      s2ConfigActive: startup.s2ConfigActive,
    });

    const composition = composeCore(
      {
        dataRoot,
        deploymentId: 'dep_0195f000-0000-7000-8000-000000000199',
        mode: 'local',
        bootId,
        releaseIdentity: readBootReleaseIdentity().build,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        runtimeConfig,
        vault,
        fileAdmission: new FileStorageAdmission(dataRoot, () => BigInt(DEFAULT_FILE_RESERVE_BYTES)),
        readiness: () => computeBootReadinessSnapshot({ bootId }),
        listenerPosture: () => ({
          app: {
            bindHost: '127.0.0.1',
            port: 0,
            loopback: true,
            tlsEnabled: false,
            certificateNotAfter: null,
          },
          nanoHost: null,
        }),
        shutdown: stopping.signal,
      },
      {}
    );
    const app = createApp({ composition, localUserId });

    const port = await new Promise<number>((resolve, reject) => {
      const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info) =>
        resolve(info.port)
      );
      server.once('error', reject);
      httpServer = server;
    });
    const baseUrl = `http://127.0.0.1:${port}`;

    const callOp = async (
      operation: string,
      input: Readonly<Record<string, unknown>>,
      authorization?: string,
      requestId?: string
    ): Promise<OperationReply> => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (authorization) headers.authorization = authorization;
      const effectiveRequestId =
        requestId ?? (typeof input.requestId === 'string' ? input.requestId : randomUUID());
      headers['x-openkit-request-id'] = effectiveRequestId;
      const response = await fetch(`${baseUrl}/api/app/operations/${operation}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(input),
      });
      return {
        status: response.status,
        body: (await response.json()) as Record<string, unknown>,
      };
    };

    const ok = (reply: OperationReply, label: string): Record<string, unknown> => {
      expect(
        reply.status >= 200 && reply.status < 300,
        `${label} (status ${reply.status}): ${JSON.stringify(reply.body)}`
      ).toBe(true);
      return reply.body;
    };

    // Create one fresh Workspace; in local mode every HTTP and /mcp call runs as the local administrator/owner.
    const createdWorkspace = ok(
      await callOp('workspace.create', {
        name: 'Action Catalog Unavailable Fixture',
        requestId: randomUUID(),
      }),
      'workspace.create'
    );
    const workspaceId = createdWorkspace.id as string;

    // Register and open a shared Server HTTP MCP server for people.
    const serverList0 = ok(
      await callOp('administration.server-mcp-list', {}),
      'administration.server-mcp-list'
    );
    const mcpId = 'team-tool';
    ok(
      await callOp('administration.server-mcp-create', {
        id: mcpId,
        displayName: 'Shared Team Tool',
        allowedTools: [],
        declaration: { kind: 'http', endpoint: stub.url },
        expectedRevision: serverList0.revision as number,
      }),
      'administration.server-mcp-create'
    );

    const workerRef = ok(
      await callOp('vault.server-mcp-secret-create', {
        material: `fixture-shared-worker-${randomUUID()}`,
      }),
      'vault.server-mcp-secret-create worker'
    ).referenceId as string;
    const workerGrantId = ok(
      await callOp('vault.server-mcp-grant-create', {
        referenceId: workerRef,
        destination: new URL(stub.url).origin,
      }),
      'vault.server-mcp-grant-create worker'
    ).grantId as string;

    const personRef = ok(
      await callOp('vault.server-mcp-secret-create', {
        material: `fixture-shared-person-${randomUUID()}`,
      }),
      'vault.server-mcp-secret-create person'
    ).referenceId as string;
    const personGrantId = ok(
      await callOp('vault.server-mcp-grant-create', {
        referenceId: personRef,
        actionMcpTarget: {
          serverId: mcpId,
          endpoint: stub.url,
          slot: 'token',
        },
      }),
      'vault.server-mcp-grant-create person'
    ).grantId as string;

    const serverRead = ok(
      await callOp('administration.server-mcp-read', { mcpId }),
      'administration.server-mcp-read'
    );
    const serverEntry = serverRead.entry as { readonly bindingRevision: number };
    ok(
      await callOp('administration.server-mcp-update-binding', {
        mcpId,
        expectedRevision: serverRead.revision as number,
        bindingRevision: serverEntry.bindingRevision,
        allowedTools: ['read_note', 'write_note'],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 10_000,
        credentialBindings: [
          {
            slot: 'token',
            vaultGrantId: workerGrantId,
            sink: { kind: 'header', name: 'Authorization' },
            presentation: 'bearer',
          },
        ],
        personActions: {
          tools: [
            { name: 'read_note', effect: 'read', definition: mcpToolDef('read_note') },
            { name: 'write_note', effect: 'write', definition: mcpToolDef('write_note') },
          ],
          credentialBindings: [
            {
              slot: 'token',
              vaultGrantId: personGrantId,
              sink: { kind: 'header', name: 'Authorization' },
              presentation: 'bearer',
            },
          ],
        },
      }),
      'administration.server-mcp-update-binding'
    );

    // Verify healthy discovery and live read before Workspace catalog corruption.
    const initialSearch = ok(
      await callOp('action.search', { workspaceId, query: '', limit: 50 }),
      'action.search initial'
    );
    const items = initialSearch.items as ReadonlyArray<Record<string, unknown>>;
    const readPin = items.find(
      (item) =>
        (item.key as Record<string, unknown>)?.origin === 'mcp' &&
        (item.key as Record<string, unknown>)?.toolName === 'read_note'
    );
    const writePin = items.find(
      (item) =>
        (item.key as Record<string, unknown>)?.origin === 'mcp' &&
        (item.key as Record<string, unknown>)?.toolName === 'write_note'
    );
    expect(readPin).toBeDefined();
    expect(writePin).toBeDefined();

    ok(
      await callOp('action.read', {
        workspaceId,
        key: readPin!.key,
        version: readPin!.version,
        bindingRevision: readPin!.bindingRevision,
        arguments: { message: 'before-disable' },
      }),
      'action.read initial'
    );
    expect(received).toEqual(['before-disable']);

    // Commit one Workspace supply.catalog/default revision in Workspace SQLite (zero catalog.json).
    const wsCatalog0 = ok(await callOp('catalog.read', { workspaceId }), 'catalog.read');
    ok(
      await callOp('catalog.shared-mcp-set-disabled', {
        workspaceId,
        mcpId,
        disabled: true,
        expectedRevision: wsCatalog0.revision as number,
      }),
      'catalog.shared-mcp-set-disabled'
    );
    expect(existsSync(resourceCatalogDocumentPath(dataRoot, { kind: 'server' }))).toBe(false);
    expect(
      existsSync(resourceCatalogDocumentPath(dataRoot, { kind: 'workspace', workspaceId }))
    ).toBe(false);

    // Tamper ONLY with the Workspace supply.catalog relational body so its revision fails digest
    // verification while Workspace membership, Workspace Policy, and Server Supply remain healthy.
    const wsDbPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    const wsDb = new Database(wsDbPath, { fileMustExist: true });
    try {
      const tampered = wsDb
        .prepare(`UPDATE supply_disabled_shared_mcp SET server_id = 'tampered-after-commit'`)
        .run();
      expect(tampered.changes).toBe(1);
    } finally {
      wsDb.close();
    }

    // Confirm Server Supply and Workspace membership/Policy are still healthy and readable.
    const healthyServerList = ok(
      await callOp('administration.server-mcp-list', {}),
      'administration.server-mcp-list still healthy'
    );
    expect(healthyServerList.entries).toHaveLength(1);
    ok(await callOp('thread.list', { workspaceId }), 'thread.list still healthy');

    // Over HTTP `/api/app/operations/*`: search, describe, read, and call MUST ALL fail closed
    // with 503 action_unavailable (never 200, never 404 not_found, zero upstream calls).
    const searchUnavailable = await callOp('action.search', {
      workspaceId,
      query: '',
      limit: 50,
    });
    expect(searchUnavailable.status).toBe(503);
    expect(searchUnavailable.body.code).toBe('action_unavailable');

    const describeUnavailable = await callOp('action.describe', {
      workspaceId,
      key: readPin!.key,
      version: readPin!.version,
      bindingRevision: readPin!.bindingRevision,
    });
    expect(describeUnavailable.status).toBe(503);
    expect(describeUnavailable.body.code).toBe('action_unavailable');

    const readUnavailable = await callOp('action.read', {
      workspaceId,
      key: readPin!.key,
      version: readPin!.version,
      bindingRevision: readPin!.bindingRevision,
      arguments: { message: 'corrupt-http-read' },
    });
    expect(readUnavailable.status).toBe(503);
    expect(readUnavailable.body.code).toBe('action_unavailable');

    const callReqId = randomUUID();
    const callUnavailable = await callOp(
      'action.call',
      {
        workspaceId,
        key: writePin!.key,
        version: writePin!.version,
        bindingRevision: writePin!.bindingRevision,
        arguments: { message: 'corrupt-http-write' },
        requestId: callReqId,
      },
      undefined,
      callReqId
    );
    expect(callUnavailable.status).toBe(503);
    expect(callUnavailable.body.code).toBe('action_unavailable');

    // Over `/mcp` agent interface: issue a real Workspace access Token through the identity owner
    // and verify search, describe, read, and call ALL refuse with action_unavailable and zero calls.
    const mcpTokenSecret = createOpenKitAccessTokenSecret();
    await applyAccessTokenLifecycleOffMain(dataRoot, {
      kind: 'issue',
      actor: { kind: 'local', userId: localUserId },
      ownerUserId: localUserId,
      scope: 'workspace',
      workspaceIds: [workspaceId],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      token: {
        tokenId: allocateEntityId('tok'),
        tokenHash: hashOpenKitAccessTokenSecret(mcpTokenSecret),
      },
    });
    mcpClient = new Client(
      { name: 'outside-agent-catalog-unavail', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } }
    );
    await mcpClient.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${mcpTokenSecret}` } },
      })
    );

    const mcpSearch = parseMcpToolReply(
      await mcpClient.callTool({
        name: 'openkit_read',
        arguments: {
          operation: 'action.search',
          input: { workspaceId, query: '', limit: 50 },
        },
      })
    );
    expect(mcpSearch.refused, mcpSearch.text).toBe(true);
    expect(mcpSearch.json.code ?? mcpSearch.text).toContain('action_unavailable');

    const mcpDescribe = parseMcpToolReply(
      await mcpClient.callTool({
        name: 'openkit_read',
        arguments: {
          operation: 'action.describe',
          input: {
            workspaceId,
            key: readPin!.key,
            version: readPin!.version,
            bindingRevision: readPin!.bindingRevision,
          },
        },
      })
    );
    expect(mcpDescribe.refused, mcpDescribe.text).toBe(true);
    expect(mcpDescribe.json.code ?? mcpDescribe.text).toContain('action_unavailable');

    const mcpRead = parseMcpToolReply(
      await mcpClient.callTool({
        name: 'openkit_read',
        arguments: {
          operation: 'action.read',
          input: {
            workspaceId,
            key: readPin!.key,
            version: readPin!.version,
            bindingRevision: readPin!.bindingRevision,
            arguments: { message: 'corrupt-mcp-read' },
          },
        },
      })
    );
    expect(mcpRead.refused, mcpRead.text).toBe(true);
    expect(mcpRead.json.code ?? mcpRead.text).toContain('action_unavailable');

    const mcpCallReqId = randomUUID();
    const mcpCall = parseMcpToolReply(
      await mcpClient.callTool({
        name: 'openkit_call',
        arguments: {
          operation: 'action.call',
          input: {
            workspaceId,
            key: writePin!.key,
            version: writePin!.version,
            bindingRevision: writePin!.bindingRevision,
            arguments: { message: 'corrupt-mcp-write' },
            requestId: mcpCallReqId,
          },
          requestId: mcpCallReqId,
        },
      })
    );
    expect(mcpCall.refused, mcpCall.text).toBe(true);
    expect(mcpCall.json.code ?? mcpCall.text).toContain('action_unavailable');

    expect(received).toEqual(['before-disable']);
  }, 60_000);
});
