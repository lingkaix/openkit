import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type BootReadinessSnapshot,
  CreateOpenKitAccessTokenResponseSchema,
  OPERATION_DEFINITIONS,
  operationMcpEligible,
  operationToolName,
  RotateOpenKitAccessTokenResponseSchema,
} from '@openkit/app-api-schemas';
import { PROTOCOL_VERSION } from '@openkit/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { listServerAuditEvents } from './audit-events.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from './auth/access-token-store.js';
import { computeBootReadinessSnapshot } from './bootstrap/readiness.js';
import {
  importWorkspaceSkill,
  purgeWorkspaceSkillVersion,
  setWorkspaceSkillPin,
  skillSnapshotPath,
} from './catalog/resource-catalog.js';
import { createLightApp, getLightApp, listRecords } from './generative-kernel/commands.js';
import { KnowledgePageValidationError } from './knowledge/okf.js';
import { AutomationStore } from './lib/automation-store.js';
import * as invocation from './operation-composition.js';
import { OperationError } from './operation-error.js';
import { feedbackFilePath } from './runtime/feedback.js';
import * as goalCoordinator from './runtime/goal-coordinator.js';
import {
  createSchedulerAdmissionEntry,
  denySchedulerAdmissionEntry,
  requireSchedulerAdmissionEntry,
} from './scheduler-records.js';
import { openExistingAppDb } from './storage/app-db.js';
import { closeWorkspaceProductReadHandles } from './storage/control-store-product-records.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from './storage/db.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import { users } from './storage/schema/index.js';
import { createApp } from './test-support/app.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from './test-support/demo-store.js';
import { testEntityId } from './test-support/entity-ids.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import { schedulerFixtureInput } from './test-support/scheduler-admissions.js';
import { createTestStore } from './test-support/store.js';
import * as materialOwners from './workspace-materials.js';
import { createWorkspaceMaterial, saveWorkspaceMaterialRevision } from './workspace-materials.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

interface PreparedRemoteBase {
  dataRoot: string;
  appId: string;
}

let preparedRemoteBase: PreparedRemoteBase | undefined;
let preparedRemoteRoot: string | undefined;

/** Real isolated credential, membership and Kernel owners behind the App listener. */
async function fixture(
  mode: 'local' | 'server' = 'server',
  getBootReadiness?: () => BootReadinessSnapshot,
  prepared: PreparedRemoteBase | undefined = preparedRemoteBase
) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-remote-mcp-'));
  if (prepared) cpSync(prepared.dataRoot, dataRoot, { recursive: true });
  const coreDb = openCoreDb(dataRoot);
  if (!prepared) {
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    coreDb.db
      .insert(users)
      .values({
        id: testEntityId('usr', 'user_remote_mcp'),
        kind: 'human',
        displayName: 'Remote User',
        email: 'remote@example.test',
        emailVerified: false,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        lastSeenAt: new Date().toISOString(),
      })
      .run();
  }
  const store = prepared ? createTestStore({ dataRoot }) : await createDemoStore({ dataRoot });
  const command = {
    store,
    dataRoot,
    workspaceId: DEMO_WORKSPACE_ID,
    actor: { kind: 'user' as const, id: testEntityId('usr', 'user_remote_mcp') },
    requestId: randomUUID(),
    inflightCommands: new WeakMap(),
  };
  let appRecord: Awaited<ReturnType<typeof createLightApp>> | { appId: string };
  if (prepared) {
    appRecord = { appId: prepared.appId };
  } else {
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: testEntityId('usr', 'user_remote_mcp'),
      workspaceId: DEMO_WORKSPACE_ID,
    });
    appRecord = await createLightApp(command, {
      format: 'openkit.light-app',
      schemaVersion: 1,
      title: 'Remote MCP',
      purpose: 'Regression',
      collections: [
        {
          name: 'entries',
          type: 'base',
          description: 'Entries',
          indexes: [],
          fields: [{ name: 'note', type: 'text', required: true, description: 'Note' }],
        },
      ],
    });
  }
  const token = (
    scope: 'workspace' | 'workspace-readonly' = 'workspace',
    workspaceIds = [DEMO_WORKSPACE_ID]
  ) =>
    createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: testEntityId('usr', 'user_remote_mcp'),
      scope,
      workspaceIds,
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
  const automationStore = new AutomationStore(coreDb);
  const app = createApp({
    automationStore,
    coreDb,
    dataRoot,
    store,
    mode,
    ...(getBootReadiness ? { getBootReadiness } : {}),
  });
  const selectors = { workspaceId: DEMO_WORKSPACE_ID, appId: appRecord.appId };
  const message = async (
    method: string,
    params: unknown,
    secret?: string,
    path = '/mcp',
    headers = {}
  ) =>
    app.request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(secret ? { authorization: `Bearer ${secret}` } : {}),
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
  const call = async (
    name: string,
    args: unknown,
    secret: string,
    headers: Record<string, string> = {}
  ) => {
    const response = await message(
      'tools/call',
      { name, arguments: args },
      secret,
      '/mcp',
      headers
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.error).toBeUndefined();
    return body.result;
  };
  /** Sends the modern revision's per-request identity envelope through real bearer admission. */
  const modernMessage = (method: string, params: Record<string, unknown>, secret?: string) =>
    message(
      method,
      {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'remote-era-regression', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
      secret,
      '/mcp',
      {
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
      }
    );
  return {
    app,
    coreDb,
    dataRoot,
    store,
    command,
    appRecord,
    token,
    selectors,
    message,
    modernMessage,
    call,
    automationStore,
  };
}

beforeAll(async () => {
  const base = await fixture();
  preparedRemoteRoot = base.dataRoot;
  preparedRemoteBase = { dataRoot: base.dataRoot, appId: base.appRecord.appId };
  await shutdownControlStoreWorkerClient();
  if (base.coreDb.sqlite.open) base.coreDb.sqlite.close();
  closeWorkspaceProductReadHandles(base.dataRoot);
}, 60_000);

afterAll(() => {
  if (preparedRemoteRoot) rmSync(preparedRemoteRoot, { recursive: true, force: true });
});

afterEach(() => vi.restoreAllMocks());

describe('remote MCP App endpoint', () => {
  it('serves modern server discovery only after bearer admission without initialization', async () => {
    const f = await fixture();
    const token = f.token();
    try {
      const refused = await f.modernMessage('server/discover', {}, undefined);
      expect(refused.status).toBe(401);
      expect(refused.headers.get('www-authenticate')).toBe('Bearer');
      expect(
        listServerAuditEvents(f.coreDb).filter((event) => event.action === 'remote-mcp.request')
      ).toHaveLength(0);

      const response = await f.modernMessage('server/discover', {}, token.secret);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.error).toBeUndefined();
      expect(body.result.supportedVersions).toContain('2026-07-28');
      expect(body.result.capabilities.tools).toBeDefined();
      expect(body.result.instructions).toBe('Search OpenKit Skills before acting.');
      // Remote MCP owns one attributed audit for each admitted request, including discovery.
      const audits = listServerAuditEvents(f.coreDb).filter(
        (event) => event.action === 'remote-mcp.request'
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actor: { kind: 'user', id: testEntityId('usr', 'user_remote_mcp') },
        authentication: { credentialKind: 'token', credentialId: token.record.tokenId },
        resource: '/mcp',
        outcome: 'succeeded',
      });
      expect(JSON.stringify(audits)).not.toContain(token.secret);
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it('initializes the legacy protocol with only the short Skill instruction', async () => {
    const f = await fixture();
    const token = f.token();
    try {
      const response = await f.message(
        'initialize',
        {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'fixture', version: '1' },
        },
        token.secret
      );
      expect(response.status).toBe(200);
      expect((await response.json()).result.instructions).toBe(
        'Search OpenKit Skills before acting.'
      );
    } finally {
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('lists the same tools for modern and legacy stateless requests', async () => {
    const f = await fixture();
    const token = f.token();
    try {
      const modern = await f.modernMessage('tools/list', {}, token.secret);
      expect(modern.status).toBe(200);
      const modernBody = await modern.json();
      expect(modernBody.error).toBeUndefined();
      const legacy = await f.message('tools/list', {}, token.secret, '/mcp', {
        'mcp-protocol-version': '2025-11-25',
      });
      expect(legacy.status).toBe(200);
      const legacyBody = await legacy.json();
      expect(legacyBody.error).toBeUndefined();
      expect(modernBody.result.tools.map((tool: { name: string }) => tool.name)).toContain(
        'openkit_read'
      );
      expect(modernBody.result.tools).toEqual(legacyBody.result.tools);
      expect(
        listServerAuditEvents(f.coreDb).filter((event) => event.action === 'remote-mcp.request')
      ).toHaveLength(2);
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it('executes modern calls as the Token user and preserves tool refusals and next-request revocation', async () => {
    const f = await fixture();
    const token = f.token('workspace-readonly');
    const requestId = randomUUID();
    try {
      // Neither a successful read nor its later refusal needs initialize or a retained session.
      const read = await f.modernMessage(
        'tools/call',
        {
          name: 'openkit_read',
          arguments: { operation: 'kernel.apps.get', input: f.selectors },
        },
        token.secret
      );
      expect(read.status).toBe(200);
      const readBody = await read.json();
      expect(readBody.error).toBeUndefined();
      expect(readBody.result.isError).not.toBe(true);
      expect(JSON.parse(readBody.result.content[0].text)).toEqual(
        getLightApp(f.dataRoot, DEMO_WORKSPACE_ID, f.appRecord.appId)
      );
      const auditRows = () =>
        listServerAuditEvents(f.coreDb).filter((event) => event.action === 'remote-mcp.request');
      expect(auditRows()).toHaveLength(1);
      expect(auditRows()[0]).toMatchObject({
        actor: { kind: 'user', id: testEntityId('usr', 'user_remote_mcp') },
        authentication: { credentialKind: 'token', credentialId: token.record.tokenId },
        resource: 'operation:kernel.apps.get',
        outcome: 'succeeded',
      });
      expect(auditRows()[0].summary).toContain('remote-mcp');

      const refused = await f.modernMessage(
        'tools/call',
        {
          name: 'openkit_call',
          arguments: {
            operation: 'kernel.records.create',
            input: {
              ...f.selectors,
              collection: 'entries',
              schemaRevision: 1,
              requestId,
              data: { note: 'modern read-only refusal' },
            },
          },
        },
        token.secret
      );
      expect(refused.status).toBe(200);
      const refusedBody = await refused.json();
      expect(refusedBody.error).toBeUndefined();
      expect(refusedBody.result.isError).toBe(true);
      expect(JSON.parse(refusedBody.result.content[0].text).code).toBe('workspace_access_denied');
      expect(
        listRecords(f.dataRoot, DEMO_WORKSPACE_ID, f.appRecord.appId, 'entries', {
          schemaRevision: 1,
        }).items
      ).toHaveLength(0);
      expect(auditRows()).toHaveLength(2);
      expect(auditRows().find((event) => event.requestId === requestId)).toMatchObject({
        actor: { kind: 'user', id: testEntityId('usr', 'user_remote_mcp') },
        authentication: { credentialKind: 'token', credentialId: token.record.tokenId },
        resource: 'operation:kernel.records.create',
        outcome: 'denied',
      });
      expect(JSON.stringify(auditRows())).not.toContain(token.secret);

      revokeOpenKitAccessTokenRecord(f.coreDb, token.record.tokenId);
      const revoked = await f.modernMessage(
        'tools/call',
        {
          name: 'openkit_call',
          arguments: { operation: 'kernel.apps.get', input: f.selectors },
        },
        token.secret
      );
      expect(revoked.status).toBe(401);
      expect(revoked.headers.get('www-authenticate')).toBe('Bearer');
      expect(auditRows()).toHaveLength(2);
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it('refuses Artifact and archive streams before processing and omits support discovery', async () => {
    const f = await fixture();
    const admin = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: FIXTURE_LOCAL_USER_ID,
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const before = f.store.listWorkspaces();
    const registryBefore = f.coreDb.sqlite
      .prepare('SELECT * FROM workspace_registry ORDER BY workspace_id')
      .all();
    const exportDirectories = readdirSync(join(f.dataRoot, 'server', 'exports'), {
      recursive: true,
    }).sort();
    const workspaceDirectories = readdirSync(join(f.dataRoot, 'workspaces')).sort();
    const native = vi.spyOn(invocation, 'createOperationInvocation');
    try {
      const artifactsBefore = f.store.listArtifacts('ws_00000000-0000-7000-8000-000000000001');
      for (const operation of [
        'artifact.import',
        'artifact.download',
        'artifact.version-file-commit',
        'workspace.archive-download',
      ]) {
        const search = await f.call('openkit_search', { query: operation }, admin.secret);
        expect(
          JSON.parse(search.content[0].text).items.some(
            (item: { id: string }) => item.id === operation
          )
        ).toBe(false);
        for (const tool of ['openkit_describe', 'openkit_call']) {
          const result = await f.call(
            tool,
            {
              operation,
              ...(tool === 'openkit_call'
                ? {
                    input: {
                      workspaceId: DEMO_WORKSPACE_ID,
                      exportId: 'absent',
                      requestId: randomUUID(),
                    },
                  }
                : {}),
            },
            admin.secret
          );
          expect(result.isError).toBe(true);
          expect(JSON.parse(result.content[0].text)).toEqual({
            code: 'mcp_streaming_operation',
            message:
              'Streaming operations are unavailable over MCP. Use Web or the administrator CLI file-transfer interface.',
            status: 400,
          });
        }
      }
      expect(native).not.toHaveBeenCalled();
      expect(f.store.listArtifacts('ws_00000000-0000-7000-8000-000000000001')).toEqual(
        artifactsBefore
      );
      expect(existsSync(join(f.dataRoot, 'server', 'files', 'workspace-archive-requests'))).toBe(
        false
      );
      expect(
        readdirSync(join(f.dataRoot, 'server', 'exports'), { recursive: true }).sort()
      ).toEqual(exportDirectories);
      expect(readdirSync(join(f.dataRoot, 'workspaces')).sort()).toEqual(workspaceDirectories);
      expect(f.store.listWorkspaces()).toEqual(before);
      expect(
        f.coreDb.sqlite.prepare('SELECT * FROM workspace_registry ORDER BY workspace_id').all()
      ).toEqual(registryBefore);
      for (const operation of [
        'connection.meta',
        'health',
        'diagnostics',
        'openapi',
        'workspace.archive-import-dry-run',
        'workspace.archive-import',
      ]) {
        const result = await f.call('openkit_describe', { operation }, admin.secret);
        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0].text)).toMatchObject({
          code: 'unsupported_operation',
          status: 400,
        });
      }
      const guide = await f.call('openkit_guide', {}, admin.secret);
      expect(guide.content[0].text).toContain('use a streaming binding');
      expect(guide.content[0].text).toContain('existing authenticated streaming App API binding');
      expect(guide.content[0].text).toContain('authorized Web file controls');
      expect(guide.content[0].text).toContain(
        'Bytes from streaming-only operations do not enter JSON MCP arguments or results.'
      );
      expect(guide.content[0].text).toContain('administrator CLI');
    } finally {
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('serves both named diagnostics only to current administrators through real MCP', async () => {
    const f = await fixture();
    const admin = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: FIXTURE_LOCAL_USER_ID,
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const member = f.token();
    try {
      for (const operation of ['diagnostics.app', 'diagnostics.setup']) {
        const permitted = await f.call('openkit_read', { operation, input: {} }, admin.secret);
        expect(permitted.isError).not.toBe(true);
        expect(JSON.parse(permitted.content[0].text)).toMatchObject({ service: 'nanocore' });
        const denied = await f.call('openkit_read', { operation, input: {} }, member.secret);
        expect(denied.isError).toBe(true);
        expect(JSON.parse(denied.content[0].text)).toMatchObject({
          code: 'deployment_admin_required',
          status: 403,
        });
      }
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it.each([
    ['omitted query', {}],
    ['empty query', { query: '' }],
    ['whitespace query', { query: ' \t\n ' }],
  ] as const)(
    'returns the exact empty search result for %s through authorized HTTP and remote MCP',
    async (_label, input) => {
      const f = await fixture();
      const bearer = f.token('workspace-readonly');
      try {
        const http = await f.app.request('/api/app/operations/app.search', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer.secret}` },
          body: JSON.stringify(input),
        });
        expect(http.status).toBe(200);
        expect(await http.json()).toEqual({ items: [] });

        const mcp = await f.call('openkit_read', { operation: 'app.search', input }, bearer.secret);
        expect(mcp.isError).not.toBe(true);
        expect(JSON.parse(mcp.content[0].text)).toEqual({ items: [] });
      } finally {
        f.coreDb.sqlite.close();
      }
    }
  );

  it.each(['missing', 'private', 'foreign'] as const)(
    'preserves the known %s scheduler refusal through HTTP and MCP without changing queue rows',
    async (target) => {
      const f = await fixture();
      const bearer = f.token();
      const thread = await f.store.createThread(
        DEMO_WORKSPACE_ID,
        'Private queue',
        undefined,
        'conversation',
        {
          visibility: 'private',
          privateOwnerUserId: testEntityId('usr', 'user_other'),
        }
      );
      for (const [queueEntryId, workspaceId] of [
        ['queue_private', DEMO_WORKSPACE_ID],
        ['queue_foreign', testEntityId('ws', 'ws_foreign')],
      ] as const) {
        createSchedulerAdmissionEntry(f.coreDb, {
          backendId: 'nanohost',
          queueEntryId,
          workspaceId,
          threadId: thread.id,
          turnId: `turn_${queueEntryId}`,
          triggerActor: { kind: 'user', id: testEntityId('usr', 'user_remote_mcp') },
          inputRef: schedulerFixtureInput(workspaceId, `turn_${queueEntryId}`, 'Protected work'),
          requestedAgentId: 'agent_codex_host',
        });
        denySchedulerAdmissionEntry(f.coreDb, { queueEntryId, denialReason: 'authority-denied' });
      }
      const before = ['queue_private', 'queue_foreign'].map((id) =>
        requireSchedulerAdmissionEntry(f.coreDb, id)
      );
      try {
        for (const operation of ['scheduler.retry', 'scheduler.cancel'] as const) {
          const input = { workspaceId: DEMO_WORKSPACE_ID, queueEntryId: `queue_${target}` };
          const http = await f.app.request(`/api/app/operations/${operation}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${bearer.secret}`,
            },
            body: JSON.stringify(input),
          });
          expect(http.status).toBe(404);
          expect(await http.json()).toEqual({
            protocolVersion: PROTOCOL_VERSION,
            code: 'not_found',
            message: 'Thread not found.',
          });
          expect(
            ['queue_private', 'queue_foreign'].map((id) =>
              requireSchedulerAdmissionEntry(f.coreDb, id)
            )
          ).toEqual(before);
          const mcp = await f.call('openkit_call', { operation, input }, bearer.secret);
          expect(mcp.isError).toBe(true);
          expect(JSON.parse(mcp.content[0].text)).toEqual({
            code: 'not_found',
            message: 'Thread not found.',
            status: 404,
          });
          expect(
            ['queue_private', 'queue_foreign'].map((id) =>
              requireSchedulerAdmissionEntry(f.coreDb, id)
            )
          ).toEqual(before);
        }
      } finally {
        f.coreDb.sqlite.close();
      }
    }
  );

  it('creates a Goal through remote MCP and wakes its existing coordinator owner', async () => {
    const createCoordinator = goalCoordinator.createGoalCoordinator;
    const wake = vi.fn();
    vi.spyOn(goalCoordinator, 'createGoalCoordinator').mockImplementation((options) => ({
      ...createCoordinator(options),
      wake,
    }));
    const f = await fixture();
    try {
      const result = await f.call(
        'openkit_call',
        {
          operation: 'goal.create',
          input: {
            workspaceId: DEMO_WORKSPACE_ID,
            requestId: randomUUID(),
            intent: 'Prepare a reviewed design',
          },
        },
        f.token().secret
      );
      expect(result.isError).not.toBe(true);
      const created = JSON.parse(result.content[0].text);
      expect(created.goal).toMatchObject({
        workspaceId: DEMO_WORKSPACE_ID,
        responsibleUserId: testEntityId('usr', 'user_remote_mcp'),
        intent: 'Prepare a reviewed design',
      });
      expect(f.store.getThread(DEMO_WORKSPACE_ID, created.goal.threadId).visibility).toBe(
        'workspace'
      );
      expect(wake).toHaveBeenCalledExactlyOnceWith(DEMO_WORKSPACE_ID, created.goal.goalId);
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it('refuses mutating calls while product admission is closed and keeps non-mutating calls available', async () => {
    let readiness = computeBootReadinessSnapshot({ bootId: 'boot_mcp_admission' });
    const f = await fixture('server', () => readiness);
    const token = f.token();
    readiness = computeBootReadinessSnapshot({
      bootId: readiness.bootId,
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
    });
    const threadCount = f.store.listThreads(DEMO_WORKSPACE_ID).length;
    const mutation = await f.call(
      'openkit_call',
      {
        operation: 'thread.create',
        input: {
          workspaceId: DEMO_WORKSPACE_ID,
          name: 'Blocked MCP Thread',
          requestId: randomUUID(),
        },
      },
      token.secret
    );
    expect(f.store.listThreads(DEMO_WORKSPACE_ID)).toHaveLength(threadCount);
    expect(mutation.isError).toBe(true);
    expect(JSON.parse(mutation.content[0].text)).toEqual({
      code: 'product_work_unavailable',
      message: 'NanoCore is not accepting product work during the current boot readiness state.',
      status: 503,
    });
    const read = await f.call('workspace_list', {}, token.secret);
    expect(read.isError).not.toBe(true);
    expect(JSON.parse(read.content[0].text).items).toEqual([
      expect.objectContaining({ workspace: expect.objectContaining({ id: DEMO_WORKSPACE_ID }) }),
    ]);
  });

  it('gates all B6 Vault mutations on HTTP and MCP readiness without changing Vault rows', async () => {
    let readiness = computeBootReadinessSnapshot({ bootId: 'boot_b6_admission' });
    const f = await fixture('server', () => readiness);
    const token = f.token();
    const rows = () => ({
      references: f.coreDb.sqlite.prepare('SELECT * FROM vault_references').all(),
      grants: f.coreDb.sqlite.prepare('SELECT * FROM vault_grants').all(),
      audit: f.coreDb.sqlite
        .prepare('SELECT * FROM audit_events WHERE kernel_evidence_json IS NOT NULL')
        .all(),
    });
    const before = rows();
    readiness = { ...readiness, acceptingProductWork: false };
    try {
      for (const [operation, input] of [
        ['vault.unlock', {}],
        ['vault.lock', {}],
        ['vault.bootstrap-codex-auth', { authJsonBase64: 'e30=' }],
        ['vault.provider-api-key-set', { providerId: 'provider-b6', apiKey: 'synthetic-b6-key' }],
        [
          'vault.secret-create',
          {
            workspaceId: DEMO_WORKSPACE_ID,
            secretKind: 'github-token',
            material: 'synthetic-b6-material',
          },
        ],
        [
          'vault.secret-rotate',
          {
            workspaceId: DEMO_WORKSPACE_ID,
            referenceId: testEntityId('vault', 'vault_b6'),
            material: 'synthetic-b6-next',
          },
        ],
        [
          'vault.secret-revoke',
          { workspaceId: DEMO_WORKSPACE_ID, referenceId: testEntityId('vault', 'vault_b6') },
        ],
        [
          'vault.grant-create',
          { workspaceId: DEMO_WORKSPACE_ID, referenceId: testEntityId('vault', 'vault_b6') },
        ],
        [
          'vault.grant-revoke',
          { workspaceId: DEMO_WORKSPACE_ID, grantId: testEntityId('grant', 'grant_b6') },
        ],
        [
          'vault.reference-rebind',
          {
            workspaceId: DEMO_WORKSPACE_ID,
            referenceId: testEntityId('vault', 'vault_b6'),
            materialBase64: 'e30=',
          },
        ],
      ] as const) {
        expect(OPERATION_DEFINITIONS[operation].mutating).toBe(true);
        expect(OPERATION_DEFINITIONS[operation].returnsOneTimeSecret).toBe(false);
        OPERATION_DEFINITIONS[operation].inputSchema.parse(input);
        const http = await f.app.request(`/api/app/operations/${operation}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token.secret}`, 'content-type': 'application/json' },
          body: JSON.stringify(input),
        });
        expect(http.status).toBe(503);
        await expect(http.json()).resolves.toMatchObject({ code: 'product_work_unavailable' });
        const mcp = await f.call('openkit_call', { operation, input }, token.secret);
        expect(mcp.isError).toBe(true);
        expect(JSON.parse(mcp.content[0].text)).toMatchObject({ code: 'product_work_unavailable' });
        expect(rows()).toEqual(before);
      }
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it('gates every migrated mutation on HTTP and MCP readiness before the protected owner changes', async () => {
    let readiness = computeBootReadinessSnapshot({ bootId: 'boot_b9_admission' });
    const f = await fixture('server', () => readiness);
    const token = f.token();
    const automation = await f.automationStore.createAutomation(
      testEntityId('usr', 'user_remote_mcp'),
      {
        workspaceId: DEMO_WORKSPACE_ID,
        name: 'Existing',
        intervalSeconds: 60,
        threadId: DEMO_THREAD_ID,
        prompt: 'Work',
      }
    );
    const thread = await f.store.createThread(DEMO_WORKSPACE_ID, 'Recovery admission');
    const turn = await f.store.createTurn(DEMO_WORKSPACE_ID, thread.id, 'Interrupted work', {
      kind: 'user',
      id: testEntityId('usr', 'user_remote_mcp'),
    });
    await f.store.updateTurn(turn.id, {
      status: 'interrupted',
      completedAt: new Date().toISOString(),
    });
    for (const queueEntryId of ['queue_b9_retry', 'queue_b9_cancel'])
      createSchedulerAdmissionEntry(f.coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: testEntityId('usr', 'user_remote_mcp') },
        queueEntryId,
        requestId: `request_${queueEntryId}`,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: thread.id,
        turnId: `turn_${queueEntryId}`,
        inputRef: schedulerFixtureInput(DEMO_WORKSPACE_ID, `turn_${queueEntryId}`, 'Work'),
        requestedAgentId: 'agent_codex_host',
      });
    denySchedulerAdmissionEntry(f.coreDb, {
      queueEntryId: 'queue_b9_retry',
      denialReason: 'authority-denied',
    });
    const workspaceDb = openWorkspaceDb(f.dataRoot, DEMO_WORKSPACE_ID);
    applyScopedMigrations(workspaceDb);
    const beforeTurn = { ...f.store.getTurnById(turn.id) };
    const beforeRetry = requireSchedulerAdmissionEntry(f.coreDb, 'queue_b9_retry');
    const beforeCancel = requireSchedulerAdmissionEntry(f.coreDb, 'queue_b9_cancel');
    readiness = { ...readiness, acceptingProductWork: false };
    try {
      for (const [operation, input] of [
        [
          'automation.create',
          {
            workspaceId: DEMO_WORKSPACE_ID,
            name: 'Blocked',
            intervalSeconds: 60,
            threadId: DEMO_THREAD_ID,
            prompt: 'Work',
          },
        ],
        [
          'automation.update',
          { automationId: automation.id, expectedRevision: 1, name: 'Updated' },
        ],
        ['automation.delete', { automationId: automation.id }],
        ['scheduler.retry', { workspaceId: DEMO_WORKSPACE_ID, queueEntryId: 'queue_b9_retry' }],
        ['scheduler.cancel', { workspaceId: DEMO_WORKSPACE_ID, queueEntryId: 'queue_b9_cancel' }],
        [
          'recovery.checkpoint-retry',
          {
            workspaceId: DEMO_WORKSPACE_ID,
            threadId: thread.id,
            turnId: turn.id,
            requestId: 'req_b9_closed',
          },
        ],
      ] as const) {
        const http = await f.app.request(`/api/app/operations/${operation}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token.secret}`,
            'content-type': 'application/json',
            'x-openkit-request-id': 'req_b9_closed',
          },
          body: JSON.stringify(input),
        });
        expect(http.status).toBe(503);
        await expect(http.json()).resolves.toMatchObject({ code: 'product_work_unavailable' });
        const mcp = await f.call('openkit_call', { operation, input }, token.secret);
        expect(mcp.isError).toBe(true);
        expect(JSON.parse(mcp.content[0].text)).toMatchObject({ code: 'product_work_unavailable' });
        expect(f.automationStore.listAuthorizedAutomations([DEMO_WORKSPACE_ID])).toEqual([
          automation,
        ]);
        expect(requireSchedulerAdmissionEntry(f.coreDb, 'queue_b9_retry')).toEqual(beforeRetry);
        expect(requireSchedulerAdmissionEntry(f.coreDb, 'queue_b9_cancel')).toEqual(beforeCancel);
        expect(f.store.getTurnById(turn.id)).toEqual(beforeTurn);
        expect(
          f.store.getCommandRequest(
            'worker.recovery.retry',
            'req_b9_closed',
            { workspaceId: DEMO_WORKSPACE_ID, threadId: thread.id, turnId: turn.id },
            workspaceDb
          )
        ).toBeNull();
      }
    } finally {
      workspaceDb.sqlite.close();
      f.coreDb.sqlite.close();
    }
  });

  it('projects automation deletion as logical null through MCP and refuses readonly or revoked mutations before changing the record', async () => {
    const f = await fixture();
    const token = f.token();
    const readonly = f.token('workspace-readonly');
    const automation = await f.automationStore.createAutomation(
      testEntityId('usr', 'user_remote_mcp'),
      {
        workspaceId: DEMO_WORKSPACE_ID,
        name: 'Existing',
        intervalSeconds: 60,
        threadId: DEMO_THREAD_ID,
        prompt: 'Work',
      }
    );
    try {
      for (const [operation, input] of [
        [
          'automation.update',
          { automationId: automation.id, expectedRevision: 1, name: 'Updated' },
        ],
        ['automation.delete', { automationId: automation.id }],
      ] as const) {
        const denied = await f.call('openkit_call', { operation, input }, readonly.secret);
        expect(denied.isError).toBe(true);
        expect(f.automationStore.getAutomation(automation.id)).toEqual(automation);
      }
      const deleted = await f.call(
        'openkit_call',
        { operation: 'automation.delete', input: { automationId: automation.id } },
        token.secret
      );
      expect(deleted.isError).not.toBe(true);
      expect(JSON.parse(deleted.content[0].text)).toBeNull();
      expect(f.automationStore.listAuthorizedAutomations([DEMO_WORKSPACE_ID])).toEqual([
        f.automationStore.getAutomation(automation.id),
      ]);
      expect(f.automationStore.getAutomation(automation.id)).toMatchObject({
        status: 'deleted',
        actor: automation.actor,
        revision: 2,
      });
      const retained = await f.automationStore.createAutomation(
        testEntityId('usr', 'user_remote_mcp'),
        {
          workspaceId: DEMO_WORKSPACE_ID,
          name: 'Retained',
          intervalSeconds: 60,
          threadId: DEMO_THREAD_ID,
          prompt: 'Work',
        }
      );
      revokeOpenKitAccessTokenRecord(f.coreDb, token.record.tokenId);
      const revoked = await f.message(
        'tools/call',
        {
          name: 'openkit_call',
          arguments: { operation: 'automation.delete', input: { automationId: retained.id } },
        },
        token.secret
      );
      expect(revoked.status).toBe(401);
      expect(f.automationStore.getAutomation(retained.id)).toEqual(retained);
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it('gates every newly migrated command before MCP effects during closed boot admission', async () => {
    let readiness = computeBootReadinessSnapshot({ bootId: 'boot_core_command_mcp' });
    const f = await fixture('server', () => readiness);
    const token = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: testEntityId('usr', 'user_remote_mcp'),
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2999-01-01T00:00:00.000Z',
    });
    const turn = await f.store.createTurn(DEMO_WORKSPACE_ID, DEMO_THREAD_ID, 'Preserve this Turn', {
      kind: 'user',
      id: testEntityId('usr', 'user_remote_mcp'),
    });
    const workspaces = f.store.listWorkspaces();
    const threads = f.store.listThreads(DEMO_WORKSPACE_ID);
    const receipts = f.store.listCommandRequests();
    const feedbackPath = feedbackFilePath(f.store, turn);
    expect(existsSync(feedbackPath)).toBe(false);
    readiness = computeBootReadinessSnapshot({
      bootId: readiness.bootId,
      subsystems: {
        storage: {
          state: 'failed',
          reasons: [{ code: 'storage.failed', message: 'Unavailable.', blocks: ['product_work'] }],
        },
      },
    });
    for (const [operation, input] of [
      ['workspace.create', { name: 'Blocked' }],
      ['workspace.update', { workspaceId: DEMO_WORKSPACE_ID, name: 'Blocked' }],
      [
        'thread.update',
        { workspaceId: DEMO_WORKSPACE_ID, threadId: DEMO_THREAD_ID, name: 'Blocked' },
      ],
      ['thread.archive', { workspaceId: DEMO_WORKSPACE_ID, threadId: DEMO_THREAD_ID }],
      [
        'turn.start',
        { workspaceId: DEMO_WORKSPACE_ID, threadId: DEMO_THREAD_ID, input: 'Blocked' },
      ],
      [
        'turn.interrupt',
        { workspaceId: DEMO_WORKSPACE_ID, threadId: DEMO_THREAD_ID, turnId: turn.id },
      ],
      ['turn.feedback', { turnId: turn.id, rating: 'good', note: 'Blocked' }],
    ] as const) {
      const result = await f.call(
        'openkit_call',
        {
          operation,
          input: {
            ...input,
            ...(operation === 'turn.feedback' ? {} : { requestId: randomUUID() }),
          },
        },
        token.secret
      );
      expect(result.isError, operation).toBe(true);
      expect(JSON.parse(result.content[0].text), operation).toEqual({
        code: 'product_work_unavailable',
        message: 'NanoCore is not accepting product work during the current boot readiness state.',
        status: 503,
      });
      expect(f.store.listWorkspaces()).toEqual(workspaces);
      expect(f.store.listThreads(DEMO_WORKSPACE_ID)).toEqual(threads);
      expect(f.store.getTurnById(turn.id)).toEqual(turn);
      expect(existsSync(feedbackPath)).toBe(false);
      expect(f.store.listCommandRequests()).toEqual(receipts);
    }
  });

  it('preserves the native interrupt refusal through MCP without a receipt or Turn write', async () => {
    const f = await fixture();
    const token = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: testEntityId('usr', 'user_remote_mcp'),
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2999-01-01T00:00:00.000Z',
    });
    const turn = await f.store.createTurn(
      DEMO_WORKSPACE_ID,
      DEMO_THREAD_ID,
      'No assigned session',
      {
        kind: 'user',
        id: testEntityId('usr', 'user_remote_mcp'),
      }
    );
    const receipts = f.store.listCommandRequests();
    const result = await f.call(
      'openkit_call',
      {
        operation: 'turn.interrupt',
        input: {
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: DEMO_THREAD_ID,
          turnId: turn.id,
          requestId: randomUUID(),
        },
      },
      token.secret
    );
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ code: 'recovery_required' });
    expect(f.store.getTurnById(turn.id)).toEqual(turn);
    expect(f.store.listCommandRequests()).toEqual(receipts);
  });

  it('preserves a typed owner validation refusal through MCP without a Workspace or receipt write', async () => {
    const f = await fixture();
    const token = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: testEntityId('usr', 'user_remote_mcp'),
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2999-01-01T00:00:00.000Z',
    });
    const workspace = f.store.getWorkspace(DEMO_WORKSPACE_ID);
    const receipts = f.store.listCommandRequests();
    vi.spyOn(f.store, 'updateWorkspace').mockImplementation(() => {
      throw new KnowledgePageValidationError();
    });
    const result = await f.call(
      'openkit_call',
      {
        operation: 'workspace.update',
        input: { workspaceId: DEMO_WORKSPACE_ID, name: 'Refused', requestId: randomUUID() },
      },
      token.secret
    );
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({
      code: 'invalid_request',
      message: 'Knowledge Page validation failed.',
      status: 400,
    });
    expect(f.store.getWorkspace(DEMO_WORKSPACE_ID)).toEqual(workspace);
    expect(f.store.listCommandRequests()).toEqual(receipts);
  });

  it('challenges missing, unknown, malformed, expired and revoked credentials uniformly before dispatch', async () => {
    const f = await fixture();
    const expired = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: testEntityId('usr', 'user_remote_mcp'),
      scope: 'workspace',
      workspaceIds: [DEMO_WORKSPACE_ID],
      expiresAt: '2000-01-01T00:00:00.000Z',
    });
    const revoked = f.token();
    revokeOpenKitAccessTokenRecord(f.coreDb, revoked.record.tokenId);
    const invoke = vi.spyOn(invocation, 'createOperationInvocation');
    const bodies: string[] = [];
    for (const secret of [
      undefined,
      ['o', 'kt_unknown_fake'].join(''),
      'malformed',
      expired.secret,
      revoked.secret,
    ]) {
      const response = await f.message(
        'tools/call',
        { name: 'openkit_call', arguments: { operation: 'kernel.records.create' } },
        secret
      );
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      const body = await response.text();
      if (secret) expect(body).not.toContain(secret);
      bodies.push(body);
    }
    expect(new Set(bodies).size).toBe(1);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('requires the bearer header even in local mode and ignores cookie, body and query credentials', async () => {
    const f = await fixture('local');
    const token = f.token();
    for (const [path, params, headers] of [
      [`/mcp?token=${token.secret}`, {}, {}],
      ['/mcp', { token: token.secret }, {}],
      ['/mcp', {}, { cookie: `token=${token.secret}; session=browser` }],
    ] as const) {
      expect((await f.message('tools/list', params, undefined, path, headers)).status).toBe(401);
    }
    expect(
      (
        await f.message('tools/list', {}, token.secret, `/mcp?token=malformed`, {
          cookie: 'token=malformed',
        })
      ).status
    ).toBe(200);
  });

  it('refuses real non-loopback plaintext before verification even with a loopback Host', async () => {
    const f = await fixture();
    const token = f.token();
    const response = await f.app.fetch(
      new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token.secret}` },
        body: '{}',
      }),
      { incoming: { socket: { remoteAddress: '192.0.2.1', encrypted: false } } }
    );
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('core.auth.insecure_transport');
    expect(
      f.coreDb.sqlite
        .prepare('SELECT last_used_at FROM openkit_access_tokens WHERE token_id = ?')
        .get(token.record.tokenId)
    ).toEqual({ last_used_at: null });
  });

  it('calls only namespace-qualified supplied names and preserves the canonical operation id', async () => {
    const f = await fixture();
    const token = f.token();
    const native = vi.fn(async () => ({ reached: true }));
    vi.spyOn(invocation, 'createOperationInvocation').mockReturnValue(native);
    try {
      const result = await f.call('workspace_list', {}, token.secret);
      expect(result.isError).not.toBe(true);
      expect(native).toHaveBeenCalledWith('workspace.list', {}, expect.any(Object));
      const guide = await f.call('openkit_guide', {}, token.secret);
      expect(guide.content[0].text).toContain('use openkit_search');
      expect(guide.content[0].text).toContain('openkit_read');
      expect(guide.content[0].text).toContain('openkit_describe');
      expect(guide.content[0].text).toContain('openkit_call');
      for (const name of ['search', 'describe', 'guide', 'call', 'openkit.call']) {
        const refused = await f.call(name, {}, token.secret);
        expect(refused.isError).toBe(true);
        expect(JSON.parse(refused.content[0].text).code).toBe('unsupported_operation');
      }
      expect(native).toHaveBeenCalledTimes(1);
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it('derives native tools and truthful annotations, with bounded ranked tail search', async () => {
    const f = await fixture();
    const token = f.token();
    // Real Token and native Audit owners each settle before the next metadata request.
    try {
      const listed = await (await f.message('tools/list', {}, token.secret)).json();
      const promoted = Object.entries(OPERATION_DEFINITIONS).filter(
        ([, definition]) => 'remoteMcp' in definition && definition.remoteMcp === 'native'
      );
      expect(promoted).toHaveLength(7);
      expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
        'openkit_search',
        'openkit_describe',
        'openkit_guide',
        'openkit_read',
        'openkit_call',
        ...promoted.map(([id]) => operationToolName(id)),
      ]);
      for (const [id, definition] of promoted) {
        const tool = listed.result.tools.find(
          (item: { name: string }) => item.name === operationToolName(id)
        );
        expect(tool.annotations).toMatchObject({
          readOnlyHint: !definition.mutating,
          destructiveHint: definition.mutating,
        });
        expect(tool.inputSchema).toEqual(z.toJSONSchema(definition.inputSchema, { io: 'input' }));
      }
      expect(
        listed.result.tools
          .slice(0, 4)
          .every(
            (tool: { annotations: { readOnlyHint: boolean } }) => tool.annotations.readOnlyHint
          )
      ).toBe(true);
      expect(listed.result.tools[4].annotations.readOnlyHint).toBe(false);
      for (const [id, definition] of Object.entries(OPERATION_DEFINITIONS).filter(
        ([, definition]) => operationMcpEligible(definition) && !('remoteMcp' in definition)
      )) {
        const result = await f.call('openkit_describe', { operation: id }, token.secret);
        const data = JSON.parse(result.content[0].text);
        expect(data.id).toBe(id);
        expect(data.stability).toBe(definition.stability);
        expect(data.annotations.readOnlyHint).toBe(!definition.mutating);
        expect(data.inputSchema.type).toBe('object');
      }
      const a = JSON.parse(
        (await f.call('openkit_search', { query: 'kernel record create' }, token.secret)).content[0]
          .text
      );
      const b = JSON.parse(
        (await f.call('openkit_search', { query: 'create record kernel' }, token.secret)).content[0]
          .text
      );
      expect(a).toEqual(b);
      expect(a.items[0].id).toBe('kernel.records.create');
      expect(a.items[0].inputContract).toMatchObject({ type: 'object' });
      expect(
        a.items.every(
          (item: { id: keyof typeof OPERATION_DEFINITIONS; stability: string }) =>
            item.stability === OPERATION_DEFINITIONS[item.id].stability
        )
      ).toBe(true);
      const additions = Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [
          `test.record.${i}`,
          OPERATION_DEFINITIONS['kernel.records.create'],
        ])
      );
      Object.assign(OPERATION_DEFINITIONS, additions);
      try {
        const page = JSON.parse(
          (await f.call('openkit_search', { query: 'record' }, token.secret)).content[0].text
        );
        expect(page.items.length).toBeLessThan(page.total);
        expect(page.hasMore).toBe(true);
      } finally {
        for (const id of Object.keys(additions))
          delete (OPERATION_DEFINITIONS as unknown as Record<string, unknown>)[id];
      }
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it('discovers pinned Skills and presents only the exact root bytes with the admitted file inventory', async () => {
    const f = await fixture();
    const token = f.token('workspace-readonly');
    const workspaceId = DEMO_WORKSPACE_ID;
    const header = '---\nname: guide-fixture\ndescription: Exercise Skill discovery.\n---\n';
    const root = `${header}# Fixture\n${'A durable reference.\n'.repeat(4000)}`;
    const sibling = Buffer.from([0, 255, 12, 99]).toString('base64');
    const seed = (text: string, expectedRevision: number) =>
      importWorkspaceSkill({
        activate: true,
        createdAt: new Date().toISOString(),
        dataRoot: f.dataRoot,
        workspaceId,
        displayName: 'Guide Fixture',
        id: 'guide-fixture',
        expectedRevision,
        producer: { kind: 'user', id: f.command.actor.id },
        tree: [
          { kind: 'file', path: 'SKILL.md', contentBase64: Buffer.from(text).toString('base64') },
          { kind: 'file', path: 'reference.bin', contentBase64: sibling, executable: true },
        ],
      });
    const search = async (scope: Record<string, string>) =>
      JSON.parse(
        (
          await f.call(
            'openkit_search',
            {
              query: 'guide fixture',
              kind: 'skill',
              ...scope,
            },
            token.secret
          )
        ).content[0].text
      );
    try {
      const old = seed(root, 0);
      const latest = seed(`${header}# New default`, old.catalog.revision);
      const identity = { workspaceId, skillId: 'guide-fixture', digest: old.version.digest };
      const admitted: string[] = [];
      const create = invocation.createOperationInvocation;
      vi.spyOn(invocation, 'createOperationInvocation').mockImplementation((deps) => {
        const invoke = create(deps);
        return ((...args: Parameters<typeof invoke>) => {
          admitted.push(args[0]);
          return invoke(...args);
        }) as typeof invoke;
      });
      expect(await search({ workspaceId })).toEqual({
        items: [
          {
            workspaceId,
            skillId: identity.skillId,
            name: 'Guide Fixture',
            description: null,
            digest: latest.version.digest,
            pinDigest: null,
          },
        ],
        total: 1,
        hasMore: false,
      });
      expect(admitted.splice(0)).toEqual(['catalog.read']);
      const pinned = setWorkspaceSkillPin({
        ...identity,
        dataRoot: f.dataRoot,
        entryId: identity.skillId,
        expectedRevision: latest.catalog.revision,
      });
      expect(await search({})).toMatchObject({
        items: [{ ...identity, pinDigest: identity.digest }],
        total: 1,
      });
      expect(admitted.splice(0)).toEqual(['workspace.list', 'catalog.read']);
      const foreign = await f.call(
        'openkit_search',
        {
          query: '',
          kind: 'skill',
          workspaceId: testEntityId('ws', 'foreign-skill-workspace'),
        },
        token.secret
      );
      expect(JSON.parse(foreign.content[0].text).code).toBe('workspace_access_denied');
      admitted.length = 0;
      const verify = await f.call(
        'catalog_skill-content-read',
        { ...identity, path: 'SKILL.md' },
        token.secret
      );
      expect(verify.isError).not.toBe(true);
      expect(verify.content).toHaveLength(3);
      expect(JSON.parse(verify.content[0].text)).toEqual({
        contentBase64: Buffer.from(root).toString('base64'),
        path: 'SKILL.md',
        digest: identity.digest,
        entryId: identity.skillId,
      });
      expect(verify.content[1].text).toBe(root);
      expect(admitted.splice(0)).toEqual([
        'catalog.skill-content-read',
        'catalog.skill-version-read',
      ]);
      const http = await f.app.request('/api/app/operations/catalog.skill-content-read', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token.secret}` },
        body: JSON.stringify({ ...identity, path: 'SKILL.md' }),
      });
      expect(http.status).toBe(200);
      expect(await http.json()).toEqual(JSON.parse(verify.content[0].text));
      expect(JSON.parse(verify.content[2].text).inventory).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'SKILL.md' }),
          expect.objectContaining({ path: 'reference.bin', executable: true }),
        ])
      );
      expect(JSON.stringify(verify.content)).not.toContain(sibling);
      expect(admitted.splice(0)).toEqual(['catalog.skill-content-read']);
      const ref = await f.call(
        'catalog_skill-content-read',
        { ...identity, path: 'reference.bin' },
        token.secret
      );
      expect(ref.content).toHaveLength(1);
      expect(JSON.parse(ref.content[0].text).contentBase64).toBe(sibling);
      expect(admitted.splice(0)).toEqual(['catalog.skill-content-read']);
      for (const path of ['../reference.bin', 'missing.md']) {
        const refused = await f.call(
          'catalog_skill-content-read',
          { ...identity, path },
          token.secret
        );
        expect(refused.isError).toBe(true);
        expect(refused.content).toHaveLength(1);
      }
      const snapshot = skillSnapshotPath(
        f.dataRoot,
        workspaceId,
        identity.skillId,
        identity.digest
      );
      writeFileSync(join(snapshot, 'reference.bin'), 'corrupt sibling');
      const corrupt = await f.call(
        'catalog_skill-content-read',
        { ...identity, path: 'SKILL.md' },
        token.secret
      );
      expect(corrupt.isError).toBe(true);
      expect(JSON.parse(corrupt.content[0].text).code).toBe('recovery_required');
      const unpinned = setWorkspaceSkillPin({
        ...identity,
        dataRoot: f.dataRoot,
        digest: null,
        entryId: identity.skillId,
        expectedRevision: pinned.revision,
      });
      await purgeWorkspaceSkillVersion({
        ...identity,
        dataRoot: f.dataRoot,
        entryId: identity.skillId,
        expectedRevision: unpinned.revision,
        retainedReferences: [],
      });
      const purged = await f.call(
        'catalog_skill-content-read',
        { ...identity, path: 'SKILL.md' },
        token.secret
      );
      expect(purged.isError).toBe(true);
      expect(JSON.parse(purged.content[0].text).code).toBe('resource_unavailable');
      const history = await f.call(
        'openkit_read',
        { operation: 'catalog.skill-version-read', input: identity },
        token.secret
      );
      expect(history.isError).not.toBe(true);
      expect(JSON.parse(history.content[0].text).version).toMatchObject({
        digest: identity.digest,
        contentState: 'purged',
      });
      revokeOpenKitAccessTokenRecord(f.coreDb, token.record.tokenId);
      const revoked = await f.message(
        'tools/call',
        {
          name: 'openkit_search',
          arguments: {
            kind: 'skill',
            query: '',
            workspaceId,
          },
        },
        token.secret
      );
      expect(revoked.status).toBe(401);
    } finally {
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('counts only admitted, retained Skill matches in unscoped search', async () => {
    const f = await fixture();
    const peer = testEntityId('ws', 'skill-search-peer');
    const denied = testEntityId('ws', 'skill-search-denied');
    const outside = testEntityId('ws', 'skill-search-outside');
    const token = f.token('workspace-readonly', [DEMO_WORKSPACE_ID, peer, denied]);
    const digest = 'a'.repeat(64);
    const purged = 'b'.repeat(64);
    const skill = {
      id: 'sample',
      displayName: 'Sample',
      description: 'A sample Skill',
      availability: 'available',
      currentDigest: digest,
      pinDigest: null,
      versions: [
        { digest, contentState: 'retained' },
        { digest: purged, contentState: 'purged' },
      ],
    };
    const calls: string[] = [];
    const invoke = vi.fn(async (id: string, input: { workspaceId?: string }) => {
      calls.push(input.workspaceId ?? id);
      if (id === 'workspace.list') {
        return {
          items: [DEMO_WORKSPACE_ID, peer, denied, outside].map((id) => ({ workspace: { id } })),
        };
      }
      if (id !== 'catalog.read') throw new Error('Discovery must not read Skill bytes.');
      if (input.workspaceId === denied)
        throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
      return {
        skills: [
          skill,
          { ...skill, id: 'removed', availability: 'removed' },
          { ...skill, id: 'bad-pin', pinDigest: purged },
        ],
      };
    });
    vi.spyOn(invocation, 'createOperationInvocation').mockReturnValue(invoke);
    try {
      const response = await f.call('openkit_search', { kind: 'skill', query: '' }, token.secret);
      expect(response.isError).not.toBe(true);
      expect(JSON.parse(response.content[0].text)).toEqual({
        items: [DEMO_WORKSPACE_ID, peer].sort().map((workspaceId) => ({
          workspaceId,
          skillId: skill.id,
          digest,
          pinDigest: null,
          name: skill.displayName,
          description: skill.description,
        })),
        total: 2,
        hasMore: false,
      });
      expect(calls).toEqual(['workspace.list', DEMO_WORKSPACE_ID, peer, denied]);
    } finally {
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it.each(['denied', 'admitted'] as const)(
    'discards unscoped Skill rows when the bearer is revoked during a later %s catalog read',
    async (laterRead) => {
      const f = await fixture();
      const peer = testEntityId('ws', 'skill-search-after-revocation');
      const token = f.token('workspace-readonly', [DEMO_WORKSPACE_ID, peer]);
      const digest = 'a'.repeat(64);
      const catalog = {
        skills: [
          {
            id: 'previously-admitted',
            displayName: 'Previously admitted Skill',
            description: null,
            availability: 'available',
            currentDigest: digest,
            pinDigest: null,
            versions: [{ digest, contentState: 'retained' }],
          },
        ],
      };
      const reads: string[] = [];
      const invoke = vi.fn(async (id: string, input: { workspaceId?: string }) => {
        if (id === 'workspace.list') {
          return { items: [DEMO_WORKSPACE_ID, peer].map((id) => ({ workspace: { id } })) };
        }
        if (id !== 'catalog.read' || input.workspaceId === undefined)
          throw new Error('Unexpected Skill search invocation.');
        reads.push(input.workspaceId);
        if (input.workspaceId === peer) {
          // Let the earlier read settle before revoking the real bearer during fan-out.
          await Promise.resolve();
          revokeOpenKitAccessTokenRecord(f.coreDb, token.record.tokenId);
          if (laterRead === 'denied') {
            throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
          }
        }
        return catalog;
      });
      vi.spyOn(invocation, 'createOperationInvocation').mockReturnValue(invoke);
      try {
        const response = await f.call('openkit_search', { kind: 'skill', query: '' }, token.secret);
        expect(reads).toEqual([DEMO_WORKSPACE_ID, peer]);
        expect(response.isError).toBe(true);
        expect(response.content).toHaveLength(1);
        expect(JSON.parse(response.content[0].text)).toEqual({
          code: 'workspace_access_denied',
          message: 'Workspace access denied.',
          status: 403,
        });
      } finally {
        f.coreDb.sqlite.close();
        rmSync(f.dataRoot, { recursive: true, force: true });
      }
    }
  );

  it('correlates wrong invocation routes without dispatching to the owner or recording arguments', async () => {
    const f = await fixture();
    const token = f.token();
    const invoke = vi.spyOn(invocation, 'createOperationInvocation');
    const marker = 'audit must not retain this argument';
    try {
      const attempts = [
        { operation: 'kernel.records.create', requestId: randomUUID() },
        { operation: 'material.create', requestId: randomUUID() },
        { operation: 'kernel.records.create', requestId: 'not-a-request-uuid' },
      ];
      for (const { operation, requestId } of attempts) {
        const refused = await f.call(
          'openkit_read',
          { operation, input: { requestId, marker } },
          token.secret
        );
        expect(refused.isError).toBe(true);
        expect(JSON.parse(refused.content[0].text).code).toBe('unsupported_operation');
      }
      const unrelatedId = randomUUID();
      await f.call(
        'openkit_read',
        { operation: 'not.a.definition', input: { requestId: unrelatedId } },
        token.secret
      );
      await f.call(
        'openkit_read',
        { operation: 'kernel.records.create', input: unrelatedId },
        token.secret
      );
      await f.call('openkit_describe', { operation: 'material.create' }, token.secret);
      expect(invoke).not.toHaveBeenCalled();
      const rows = listServerAuditEvents(f.coreDb).filter(
        (row) => row.action === 'remote-mcp.request'
      );
      expect(rows).toHaveLength(6);
      for (const { operation, requestId } of attempts.slice(0, 2)) {
        expect(rows).toContainEqual(
          expect.objectContaining({
            resource: `operation:${operation}`,
            requestId,
            outcome: 'denied',
          })
        );
      }
      expect(rows).toContainEqual(
        expect.objectContaining({
          resource: 'operation:kernel.records.create',
          requestId: null,
          outcome: 'denied',
        })
      );
      expect(
        rows.filter(
          (row) => row.resource === '/mcp' && row.requestId === null && row.outcome === 'denied'
        )
      ).toHaveLength(3);
      expect(JSON.stringify(rows)).not.toContain(marker);
      expect(JSON.stringify(rows)).not.toContain(unrelatedId);
    } finally {
      f.coreDb.sqlite.close();
    }
  });

  it.each([0, 1])(
    'reaches each eligible definition through only its declared route as the exact Token actor (cohort %i)',
    async (cohort) => {
      const f = await fixture();
      const token = f.token();
      const native = vi.fn(async () => ({ reached: true }));
      vi.spyOn(invocation, 'createOperationInvocation').mockReturnValue(native);
      // Keep real bearer and native Audit publication; Main must not hold SQL across the request await.
      try {
        const excluded = Object.entries(OPERATION_DEFINITIONS)
          .filter(([, definition]) => !operationMcpEligible(definition))
          .map(([id]) => id)
          .sort();
        expect(excluded).toEqual([
          'administration.report-prepare',
          'artifact.download',
          'artifact.import',
          'artifact.version-file-commit',
          'bootstrap.consume',
          'channel.discord.pair',
          'knowledge.package.export',
          'knowledge.package.import',
          'token.create',
          'token.rotate',
          'workspace.archive-download',
          'workspace.backup-download',
        ]);
        // Disjoint cohorts retain exhaustive coverage and the original per-case bound with real FULL Audit ACKs.
        for (const [operation, definition] of Object.entries(OPERATION_DEFINITIONS).filter(
          (_, index) => index % 2 === cohort
        )) {
          const search = JSON.parse(
            (await f.call('openkit_search', { query: operation }, token.secret)).content[0].text
          );
          const described = await f.call('openkit_describe', { operation }, token.secret);
          const input = { requestId: randomUUID(), reachProbe: operation };
          const before = native.mock.calls.length;
          const tailName = definition.mutating ? 'openkit_call' : 'openkit_read';
          const other = definition.mutating ? 'openkit_read' : 'openkit_call';
          const tail = await f.call(tailName, { operation, input }, token.secret);
          const wrong = await f.call(other, { operation, input }, token.secret);
          const ids = search.items.map((item: { id: string }) => item.id);
          const promoted = 'remoteMcp' in definition && definition.remoteMcp === 'native';
          if (operationMcpEligible(definition)) {
            expect(JSON.parse(wrong.content[0].text).code).toBe('unsupported_operation');
            if (promoted) {
              expect(ids).not.toContain(operation);
              for (const result of [described, tail]) {
                expect(result.isError).toBe(true);
                expect(JSON.parse(result.content[0].text).code).toBe('unsupported_operation');
              }
              expect(native.mock.calls.length).toBe(before);
              const called = await f.call(operationToolName(operation), input, token.secret);
              expect(called.isError).not.toBe(true);
            } else {
              expect(ids).toContain(operation);
              expect(JSON.parse(described.content[0].text).id).toBe(operation);
              expect(tail.isError).not.toBe(true);
            }
            expect(native).toHaveBeenLastCalledWith(
              operation,
              input,
              expect.objectContaining({
                kind: 'public',
                delivery: 'model',
                actor: expect.objectContaining({
                  userId: testEntityId('usr', 'user_remote_mcp'),
                  tokenId: token.record.tokenId,
                }),
              })
            );
            expect(native.mock.calls.length).toBe(before + 1);
          } else {
            expect(search.items.map((item: { id: string }) => item.id)).not.toContain(operation);
            for (const result of [described, tail, wrong]) {
              expect(result.isError).toBe(true);
              expect(JSON.parse(result.content[0].text).code).toBe(
                definition.returnsOneTimeSecret
                  ? 'mcp_secret_returning_operation'
                  : definition.binding === 'json'
                    ? 'mcp_person_only_operation'
                    : 'mcp_streaming_operation'
              );
            }
            expect(native.mock.calls.length).toBe(before);
          }
        }
      } finally {
        f.coreDb.sqlite.close();
        rmSync(f.dataRoot, { recursive: true, force: true });
      }
    }
  );

  it('serves progressive product guidance and never issues OAuth metadata or a refresh token', async () => {
    const f = await fixture();
    const token = f.token();
    const guide = await f.call('openkit_guide', {}, token.secret);
    expect(guide.content[0].text.split('\n\n')[3]).toBe(
      'Follow the product loop: select a Workspace, inspect authorized resources and data sources, select or create a Thread, and read its durable state. Inspect repositories only when a Git source or code host is selected. Use Chat for a lightweight answer, Task for bounded delegated work, or Goal for a continuous outcome with immutable Plan approval and completion acceptance. Describe Goal operations before use; card and intent edits do not steer running workers, and there is no Goal step, pause or resume. Formal Task/Goal Threads use workspace visibility explicitly. Read Action Center, the exact receiving Thread and Turn, artifacts, evidence, audit and usage before reporting completion. Command acceptance and configured Worker health do not prove Worker success. Private audiences and credential limits remain enforced even when operation metadata is visible.'
    );
    expect(guide.content[0].text.split('\n\n')[4]).toBe(
      'Read durable state after a mutation. A transport failure does not prove that an effect did not happen. Inspect the owner outcome before retrying; reuse the exact requestId only for an exact replay with unchanged input. Never claim cancellation from a disconnected client. Follow long work through bounded reads with a deadline. For recovery_required, stale lineage, denied admission or contradictory evidence, retain the typed refusal and inspect the owning records; do not manufacture receipts, edit storage, silently substitute Worker storage or automatically rerun work. Worker storage selection is an eligibility preview, not attachment or retained work-slot recovery. Preserve exact storage revisions and predecessor work-slot lineage. Administrator-originated Tasks retain the presented credential for later effect revalidation.'
    );
    expect(guide.content[0].text).toContain('Ask the user');
    expect(guide.content[0].text).toContain(
      'allow only the read tools you intend to trust and ask on mutations'
    );
    expect(guide.content[0].text).toMatch(
      /Deposit —.*material_create.*material\.revision-save.*expectedRevisionId.*material\.revision-read.*compare content and digest/
    );
    expect(guide.content[0].text).toMatch(
      /Hand-off —.*task_start.*acceptance is not completion.*turn_read.*bounded polling deadline/
    );
    const malformedGuide = await f.call(
      'openkit_guide',
      { workspaceId: DEMO_WORKSPACE_ID },
      token.secret
    );
    expect(malformedGuide.isError).toBe(true);
    expect(JSON.parse(malformedGuide.content[0].text).code).toBe('invalid_request');
    expect(guide.content[0].text).not.toContain('default_tools_approval_mode');
    expect(guide.content[0].text).toContain('Search OpenKit Skills before acting:');
    expect(guide.content[0].text).not.toMatch(
      /not yet migrated|Goal execution remains unavailable/
    );
    for (const criterion of [
      'Chat',
      'Task',
      'Goal',
      'Action Center',
      'exact proposal',
      'requestId',
      'Web file controls',
      'openkit-ops',
      'bootstrap',
      'knowledge',
      'acceptance',
    ]) {
      expect(guide.content[0].text).toContain(criterion);
    }
    const init = await (
      await f.message(
        'initialize',
        {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'regression', version: '1' },
        },
        token.secret
      )
    ).json();
    expect(init.result.protocolVersion).toBe('2025-11-25');
    expect(JSON.stringify(init)).not.toMatch(/refresh_token|resource_metadata/);
    expect(
      (await f.app.request('http://127.0.0.1/.well-known/oauth-protected-resource')).status
    ).toBe(404);
  });

  it('deposits local text through create and revision save, then reads back the exact revision', async () => {
    const f = await fixture();
    const token = f.token();
    const workspaceId = DEMO_WORKSPACE_ID;
    const content = 'Independent readback of the deposited result.\n';
    const contentDigest = materialDigest(content);
    try {
      const created = await f.call(
        'material_create',
        {
          workspaceId,
          title: 'Local result',
          kind: 'text',
          sensitivity: 'internal',
          requestId: randomUUID(),
        },
        token.secret
      );
      expect(created.isError).not.toBe(true);
      const { materialId } = JSON.parse(created.content[0].text);
      expect(typeof materialId).toBe('string');
      expect(JSON.parse(created.content[0].text)).toEqual({ materialId });
      const input = {
        workspaceId,
        materialId,
        content,
        contentDigest,
        expectedRevisionId: null,
        requestId: randomUUID(),
      };
      const saved = await f.call(
        'openkit_call',
        { operation: 'material.revision-save', input },
        token.secret
      );
      expect(saved.isError).not.toBe(true);
      const { revisionId } = JSON.parse(saved.content[0].text);
      expect(typeof revisionId).toBe('string');
      const read = () =>
        f.call(
          'openkit_read',
          {
            operation: 'material.revision-read',
            input: { workspaceId, materialId, revisionId },
          },
          token.secret
        );
      const observed = await read();
      expect(observed.isError).not.toBe(true);
      expect(JSON.parse(observed.content[0].text).revision).toMatchObject({
        revisionId,
        materialId,
        content,
        contentDigest,
      });
      const stale = await f.call(
        'openkit_call',
        {
          operation: 'material.revision-save',
          input: { ...input, requestId: randomUUID() },
        },
        token.secret
      );
      expect(stale.isError).toBe(true);
      expect(JSON.parse(stale.content[0].text)).toMatchObject({ code: 'conflict', status: 409 });
      expect(await read()).toEqual(observed);
    } finally {
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('invokes natively as the Token user and records server-owned channel and credential attribution', async () => {
    const f = await fixture();
    const token = f.token();
    const invoke = vi.spyOn(invocation, 'createOperationInvocation');
    const requestId = randomUUID();
    const result = await f.call(
      'openkit_call',
      {
        operation: 'kernel.records.create',
        input: {
          ...f.selectors,
          collection: 'entries',
          schemaRevision: 1,
          requestId,
          data: { note: 'MCP attribution' },
        },
      },
      token.secret,
      {
        'x-openkit-client-channel': 'caller-channel',
        'x-openkit-client-source': 'caller-source',
      }
    );
    expect(result.isError).not.toBe(true);
    expect(invoke).toHaveBeenCalled();
    const records = listRecords(f.dataRoot, DEMO_WORKSPACE_ID, f.appRecord.appId, 'entries', {
      schemaRevision: 1,
    });
    expect(records.items).toHaveLength(1);
    const appDb = openExistingAppDb(f.dataRoot, DEMO_WORKSPACE_ID, f.appRecord.appId);
    try {
      expect(
        appDb.sqlite
          .prepare("SELECT actor_json FROM audit_events WHERE action = 'kernel.records.create'")
          .get()
      ).toEqual({
        actor_json: JSON.stringify({ kind: 'user', id: testEntityId('usr', 'user_remote_mcp') }),
      });
    } finally {
      appDb.sqlite.close();
    }
    const row = f.coreDb.sqlite
      .prepare(
        'SELECT owner_user_id, last_used_channel, last_used_source FROM openkit_access_tokens WHERE token_id = ?'
      )
      .get(token.record.tokenId);
    expect(row).toEqual({
      owner_user_id: testEntityId('usr', 'user_remote_mcp'),
      last_used_channel: 'remote-mcp',
      last_used_source: 'remote-mcp',
    });
    const audit = listServerAuditEvents(f.coreDb).find(
      (event) => event.action === 'remote-mcp.request'
    );
    expect(audit?.actor).toEqual({ kind: 'user', id: testEntityId('usr', 'user_remote_mcp') });
    expect.soft(audit?.authentication).toEqual({
      credentialKind: 'token',
      credentialId: token.record.tokenId,
    });
    expect(audit?.outcome).toBe('succeeded');
    expect(audit?.summary).toContain(token.record.tokenId);
    expect(audit?.summary).toContain('remote-mcp');
    expect(audit?.requestId).toBe(requestId);
    expect(audit?.resource).toBe('operation:kernel.records.create');
    expect(JSON.stringify(audit)).not.toContain(token.secret);
    const read = await f.call(
      'openkit_read',
      { operation: 'kernel.apps.get', input: f.selectors },
      token.secret
    );
    expect(JSON.parse(read.content[0].text)).toEqual(
      getLightApp(f.dataRoot, DEMO_WORKSPACE_ID, f.appRecord.appId)
    );
  });

  it('keeps read-only reads, mutation refusals as tool results and next-request revocation', async () => {
    const f = await fixture();
    const token = f.token('workspace-readonly');
    expect(
      (
        await f.call(
          'openkit_read',
          { operation: 'kernel.apps.get', input: f.selectors },
          token.secret
        )
      ).isError
    ).not.toBe(true);
    const refused = await f.call(
      'openkit_call',
      {
        operation: 'kernel.records.create',
        input: {
          ...f.selectors,
          collection: 'entries',
          schemaRevision: 1,
          requestId: randomUUID(),
          data: { note: 'forbidden' },
        },
      },
      token.secret
    );
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content[0].text).code).toBe('workspace_access_denied');
    expect(
      listRecords(f.dataRoot, DEMO_WORKSPACE_ID, f.appRecord.appId, 'entries', {
        schemaRevision: 1,
      }).items
    ).toHaveLength(0);
    revokeOpenKitAccessTokenRecord(f.coreDb, token.record.tokenId);
    expect((await f.message('tools/list', {}, token.secret)).status).toBe(401);
  });

  it('preserves an owner bearer refusal with its exact native outcome and actor', async () => {
    const f = await fixture();
    const token = f.token();
    const actor = {
      kind: 'token' as const,
      userId: testEntityId('usr', 'user_remote_mcp'),
      tokenId: token.record.tokenId,
      tokenScope: 'workspace' as const,
      tokenWorkspaceIds: [DEMO_WORKSPACE_ID],
    };
    const expected = await invocation
      .createOperationInvocation({ coreDb: f.coreDb })(
        'nanohost.runtime-target',
        {},
        { kind: 'public', actor }
      )
      .catch((error: Error & { code: string; status: number }) => ({
        code: error.code,
        message: error.message,
        status: error.status,
      }));
    const result = await f.call(
      'openkit_read',
      { operation: 'nanohost.runtime-target', input: {} },
      token.secret
    );
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual(expected);
  });

  it.each(['token.create', 'token.rotate', 'bootstrap.consume'] as const)(
    'omits and refuses %s over remote MCP before token writes',
    async (id) => {
      const f = await fixture();
      const token = createOpenKitAccessTokenRecord(f.coreDb, {
        ownerUserId: testEntityId('usr', 'user_remote_mcp'),
        scope: 'server-admin',
        workspaceIds: [],
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
      const input =
        id === 'token.create'
          ? { scope: 'server-admin', expiresAt: '2099-01-01T00:00:00.000Z' }
          : id === 'token.rotate'
            ? { tokenId: token.record.tokenId }
            : {
                token: ['o', 'kt_bootstrap_fixture'].join(''),
                ownerUserId: testEntityId('usr', 'user_bootstrap'),
                displayName: 'Owner',
                email: 'owner@example.test',
                password: 'fixture-password',
                tokenExpiresAt: '2099-01-01T00:00:00.000Z',
              };
      const before = f.coreDb.sqlite
        .prepare(
          'SELECT token_id, token_hash, status, revoked_at, predecessor_token_id, rotated_grace_expires_at FROM openkit_access_tokens ORDER BY token_id'
        )
        .all();
      // Collect every projection and row boundary so one missing declaration cannot mask later evidence.
      for (const name of ['openkit_search', 'openkit_describe', 'openkit_call']) {
        const result = await f.call(
          name,
          name === 'openkit_search'
            ? { query: id }
            : name === 'openkit_describe'
              ? { operation: id }
              : { operation: id, input },
          token.secret
        );
        if (name === 'openkit_search') {
          expect.soft(result.isError).not.toBe(true);
          expect
            .soft(JSON.parse(result.content[0].text).items)
            .not.toContainEqual(expect.objectContaining({ id }));
        } else {
          expect.soft(result.isError).toBe(true);
          expect
            .soft(JSON.parse(result.content[0].text).code)
            .toBe('mcp_secret_returning_operation');
        }
        expect.soft(JSON.stringify(result)).not.toContain(token.secret);
        expect.soft(JSON.stringify(result)).not.toMatch(/okt_|token_hash/);
        expect
          .soft(
            f.coreDb.sqlite
              .prepare(
                'SELECT token_id, token_hash, status, revoked_at, predecessor_token_id, rotated_grace_expires_at FROM openkit_access_tokens ORDER BY token_id'
              )
              .all()
          )
          .toEqual(before);
      }
    }
  );

  it('refuses declared one-time-secret results before dispatch when a credential definition is added', async () => {
    const f = await fixture();
    const token = f.token();
    const invoke = vi.spyOn(invocation, 'createOperationInvocation');
    for (const outputSchema of [
      CreateOpenKitAccessTokenResponseSchema,
      RotateOpenKitAccessTokenResponseSchema,
    ]) {
      Object.assign(OPERATION_DEFINITIONS, {
        'test.secret': {
          ...OPERATION_DEFINITIONS['kernel.apps.get'],
          outputSchema,
          returnsOneTimeSecret: true,
        },
      });
      try {
        const result = await f.call(
          'openkit_call',
          { operation: 'test.secret', input: {} },
          token.secret
        );
        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0].text).code).toBe('mcp_secret_returning_operation');
        const search = await f.call('openkit_search', { query: 'test.secret' }, token.secret);
        expect(search.isError).not.toBe(true);
        expect(JSON.parse(search.content[0].text).items).not.toContainEqual(
          expect.objectContaining({ id: 'test.secret' })
        );
        const described = await f.call(
          'openkit_describe',
          { operation: 'test.secret' },
          token.secret
        );
        expect(described.isError).toBe(true);
        expect(described.content).toEqual(result.content);
        expect(described.content[0].text).not.toMatch(
          /"inputSchema"|"outputSchema"|"properties"|"token"|"record"/
        );
        expect(invoke).not.toHaveBeenCalled();
      } finally {
        delete (OPERATION_DEFINITIONS as unknown as Record<string, unknown>)['test.secret'];
      }
    }
  });

  it('returns MCP protocol errors without effects for malformed messages and unknown methods', async () => {
    const f = await fixture();
    const token = f.token();
    const response = await f.message('unknown/method', {}, token.secret);
    expect((await response.json()).error.code).toBe(-32601);
    const malformed = await f.app.request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token.secret}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: '{',
    });
    expect((await malformed.json()).error).toBeDefined();
    expect(
      listRecords(f.dataRoot, DEMO_WORKSPACE_ID, f.appRecord.appId, 'entries', {
        schemaRevision: 1,
      }).items
    ).toHaveLength(0);
  });
});

it('preserves Workspace sharing HTTP/MCP conflict status and safe details without changing the target row or receipt', async () => {
  const f = await fixture('server', () => computeBootReadinessSnapshot({ bootId: 'boot_b23_mcp' }));
  try {
    const timestamp = new Date().toISOString();
    f.coreDb.sqlite
      .prepare(
        `INSERT INTO workspace_members (workspace_id,user_id,status,joined_at,revision,created_at,updated_at) VALUES ('${DEMO_WORKSPACE_ID}','${FIXTURE_LOCAL_USER_ID}','active',?,1,?,?)`
      )
      .run(timestamp, timestamp, timestamp);
    const token = f.token();
    const before = f.coreDb.sqlite
      .prepare(
        `SELECT * FROM workspace_members WHERE workspace_id = '${DEMO_WORKSPACE_ID}' AND user_id = '${FIXTURE_LOCAL_USER_ID}'`
      )
      .get();
    for (const transport of ['http', 'mcp']) {
      const requestId = randomUUID();
      const input = {
        workspaceId: DEMO_WORKSPACE_ID,
        targetUserId: FIXTURE_LOCAL_USER_ID,
        expectedRevision: 2,
        requestId,
      };
      let error: { code: string; status?: number; details?: unknown };
      if (transport === 'mcp') {
        const result = await f.call(
          'openkit_call',
          { operation: 'workspace.member-remove', input },
          token.secret
        );
        expect(result.isError).toBe(true);
        error = JSON.parse(result.content[0].text);
        expect(error.status).toBe(409);
      } else {
        const { requestId: identity, ...body } = input;
        const response = await f.app.request('/api/app/operations/workspace.member-remove', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token.secret}`,
            'content-type': 'application/json',
            'x-openkit-request-id': identity,
          },
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(409);
        error = await response.json();
      }
      expect(error).toMatchObject({
        code: 'revision_conflict',
        details: {
          resource: 'membership',
          current: {
            userId: FIXTURE_LOCAL_USER_ID,
            revision: 1,
            status: 'active',
          },
        },
      });
      expect(
        f.coreDb.sqlite
          .prepare(
            `SELECT * FROM workspace_members WHERE workspace_id = '${DEMO_WORKSPACE_ID}' AND user_id = '${FIXTURE_LOCAL_USER_ID}'`
          )
          .get()
      ).toEqual(before);
      expect(
        f.coreDb.sqlite
          .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
          .all(requestId)
      ).toEqual([]);
    }
    const requestId = randomUUID();
    const input = {
      workspaceId: DEMO_WORKSPACE_ID,
      targetUserId: FIXTURE_LOCAL_USER_ID,
      expectedRevision: 1,
      requestId,
    };
    const accepted = await f.call(
      'openkit_call',
      { operation: 'workspace.member-remove', input },
      token.secret
    );
    expect(accepted.isError).not.toBe(true);
    const committedMember = f.coreDb.sqlite
      .prepare(
        `SELECT * FROM workspace_members WHERE workspace_id='${DEMO_WORKSPACE_ID}' AND user_id='${FIXTURE_LOCAL_USER_ID}'`
      )
      .get();
    const committedReceipt = f.coreDb.sqlite
      .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
      .all(requestId);
    expect(committedReceipt).toHaveLength(1);
    const conflict = await f.call(
      'openkit_call',
      { operation: 'workspace.member-remove', input: { ...input, expectedRevision: 2 } },
      token.secret
    );
    expect(conflict.isError).toBe(true);
    expect(JSON.parse(conflict.content[0].text)).toMatchObject({
      code: 'idempotency_key_conflict',
      status: 409,
    });
    expect(
      f.coreDb.sqlite
        .prepare(
          `SELECT * FROM workspace_members WHERE workspace_id='${DEMO_WORKSPACE_ID}' AND user_id='${FIXTURE_LOCAL_USER_ID}'`
        )
        .get()
    ).toEqual(committedMember);
    expect(
      f.coreDb.sqlite
        .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
        .all(requestId)
    ).toEqual(committedReceipt);
  } finally {
    f.coreDb.sqlite.close();
  }
});

it('refuses user.disable through MCP closed product admission without changing the target or a receipt', async () => {
  let readiness = computeBootReadinessSnapshot({ bootId: 'boot_b23_disable_mcp' });
  const f = await fixture('server', () => readiness);
  try {
    const admin = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: testEntityId('usr', 'user_remote_mcp'),
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    readiness = computeBootReadinessSnapshot({
      bootId: readiness.bootId,
      subsystems: {
        storage: {
          state: 'failed',
          reasons: [{ code: 'storage.failed', message: 'Unavailable', blocks: ['product_work'] }],
        },
      },
    });
    const before = f.coreDb.sqlite
      .prepare(`SELECT * FROM users WHERE id = '${FIXTURE_LOCAL_USER_ID}'`)
      .get();
    const requestId = randomUUID();
    const result = await f.call(
      'openkit_call',
      { operation: 'user.disable', input: { targetUserId: FIXTURE_LOCAL_USER_ID, requestId } },
      admin.secret
    );
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ code: 'product_work_unavailable' });
    expect(
      f.coreDb.sqlite.prepare(`SELECT * FROM users WHERE id = '${FIXTURE_LOCAL_USER_ID}'`).get()
    ).toEqual(before);
    expect(
      f.coreDb.sqlite
        .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
        .all(requestId)
    ).toEqual([]);
  } finally {
    f.coreDb.sqlite.close();
  }
});
for (const projection of ['HTTP', 'MCP'] as const) {
  it(`keeps turn.interrupt cross-Workspace lineage refusal typed through ${projection} without effects`, async () => {
    const f = await fixture();
    try {
      const foreignWorkspace = await f.store.createWorkspace('Foreign');
      const foreignThread = await f.store.createThread(foreignWorkspace.id, 'Foreign Thread');
      const addressed = await f.store.createTurn(DEMO_WORKSPACE_ID, DEMO_THREAD_ID, 'Addressed', {
        kind: 'user',
        id: testEntityId('usr', 'user_remote_mcp'),
      });
      const foreign = await f.store.createTurn(foreignWorkspace.id, foreignThread.id, 'Foreign', {
        kind: 'user',
        id: testEntityId('usr', 'user_remote_mcp'),
      });
      const before = {
        addressed: f.store.getTurnById(addressed.id),
        foreign: f.store.getTurnById(foreign.id),
        receipts: f.store.listCommandRequests(),
      };
      const input = {
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: DEMO_THREAD_ID,
        turnId: foreign.id,
        requestId: randomUUID(),
      };
      const secret = f.token().secret;
      if (projection === 'HTTP') {
        const response = await f.app.request(
          ...operationRequest(
            'turn.interrupt',
            {},
            { body: JSON.stringify(input), headers: { authorization: `Bearer ${secret}` } }
          )
        );
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: 'workspace_access_denied' });
      } else {
        const result = await f.call('openkit_call', { operation: 'turn.interrupt', input }, secret);
        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0].text)).toMatchObject({
          code: 'workspace_access_denied',
          message: 'Workspace access denied.',
        });
      }
      expect(f.store.getTurnById(addressed.id)).toEqual(before.addressed);
      expect(f.store.getTurnById(foreign.id)).toEqual(before.foreign);
      expect(f.store.listCommandRequests()).toEqual(before.receipts);
    } finally {
      f.coreDb.sqlite.close();
    }
  });
}

/** Exact Material bytes used by the channel regressions. */
function materialDigest(content: string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

for (const sensitivity of ['restricted', 'public', 'internal'] as const) {
  it(`keeps ${sensitivity} Material content at its trusted delivery boundary with no refused writes`, async () => {
    const f = await fixture();
    const db = openWorkspaceDb(f.dataRoot, DEMO_WORKSPACE_ID);
    applyScopedMigrations(db);
    try {
      const token = f.token();
      const content = `Exact ${sensitivity} Material bytes`;
      const { materialId } = createWorkspaceMaterial(db, {
        title: 'Channel boundary',
        kind: 'text',
        sensitivity,
        requestId: randomUUID(),
        actor: { kind: 'user', id: testEntityId('usr', 'user_remote_mcp') },
        acceptedAt: new Date().toISOString(),
      });
      const { revisionId } = saveWorkspaceMaterialRevision(db, {
        materialId,
        content,
        contentDigest: materialDigest(content),
        expectedRevisionId: null,
        requestId: randomUUID(),
        actor: { kind: 'user', id: testEntityId('usr', 'user_remote_mcp') },
        acceptedAt: new Date().toISOString(),
      });
      const selectors = { workspaceId: DEMO_WORKSPACE_ID, materialId };
      const records = () => ({
        materials: materialOwners.listWorkspaceMaterials(db),
        revisions: materialOwners
          .listWorkspaceMaterials(db)
          .flatMap((material) =>
            materialOwners.listWorkspaceMaterialRevisions(db, material.materialId)
          ),
        receipts: f.store.listCommandRequests(),
      });
      const before = records();
      const contentRead = vi.spyOn(materialOwners, 'getWorkspaceMaterialRevision');
      const readInput = { ...selectors, revisionId };
      const saveInput = {
        ...selectors,
        requestId: randomUUID(),
        expectedRevisionId: revisionId,
        content: 'New exact bytes',
        contentDigest: materialDigest('New exact bytes'),
      };
      const read = await f.call(
        'openkit_read',
        { operation: 'material.revision-read', input: readInput },
        token.secret
      );
      const save = await f.call(
        'openkit_call',
        { operation: 'material.revision-save', input: saveInput },
        token.secret
      );
      const create = await f.call(
        'material_create',
        {
          workspaceId: DEMO_WORKSPACE_ID,
          requestId: randomUUID(),
          title: 'MCP create',
          kind: 'text',
          sensitivity,
        },
        token.secret
      );
      if (sensitivity === 'restricted') {
        for (const result of [read, save, create]) {
          expect(result.isError).toBe(true);
          expect(JSON.parse(result.content[0].text)).toMatchObject({
            code: 'sensitive_content',
            status: 409,
          });
          expect(JSON.stringify(result)).not.toContain(content);
          expect(JSON.stringify(result)).not.toContain(saveInput.content);
        }
        expect(records()).toEqual(before);
        expect(contentRead).not.toHaveBeenCalled();
        const metadata = await f.call(
          'openkit_read',
          { operation: 'material.read', input: selectors },
          token.secret
        );
        expect(metadata.isError).not.toBe(true);
        expect(JSON.parse(metadata.content[0].text).material.sensitivity).toBe('restricted');
        const admin = createOpenKitAccessTokenRecord(f.coreDb, {
          ownerUserId: testEntityId('usr', 'user_remote_mcp'),
          scope: 'server-admin',
          workspaceIds: [],
          expiresAt: '2099-01-01T00:00:00.000Z',
        });
        const adminRead = await f.call(
          'openkit_read',
          { operation: 'material.revision-read', input: readInput },
          admin.secret
        );
        expect(JSON.parse(adminRead.content[0].text)).toMatchObject({
          code: 'sensitive_content',
          status: 409,
        });
        expect(records()).toEqual(before);
        const injected = await f.call(
          'openkit_read',
          { operation: 'material.revision-read', input: { ...readInput, delivery: 'human' } },
          token.secret
        );
        expect(JSON.parse(injected.content[0].text)).toMatchObject({
          code: 'invalid_request',
          status: 400,
        });
        expect(records()).toEqual(before);
        const humanRead = await f.app.request(
          ...operationRequest('material.revision-read', readInput, {
            headers: { authorization: `Bearer ${token.secret}` },
          })
        );
        expect(humanRead.status).toBe(200);
        expect((await humanRead.json()).revision.content).toBe(content);
        const humanSave = await f.app.request(
          ...operationRequest(
            'material.revision-save',
            {},
            {
              headers: { authorization: `Bearer ${token.secret}` },
              body: JSON.stringify(saveInput),
            }
          )
        );
        expect(humanSave.status).toBe(201);
        expect((await humanSave.json()).revisionId).toBeTruthy();
      } else {
        for (const result of [read, save, create]) expect(result.isError).not.toBe(true);
        expect(JSON.parse(read.content[0].text).revision.content).toBe(content);
        expect(records().receipts).toHaveLength(before.receipts.length + 2);
        const savedId = JSON.parse(save.content[0].text).revisionId;
        expect(savedId).not.toBe(revisionId);
        expect(materialOwners.getWorkspaceMaterial(db, materialId).currentRevisionId).toBe(savedId);
        const createdId = JSON.parse(create.content[0].text).materialId;
        expect(createdId).not.toBe(materialId);
        expect(materialOwners.getWorkspaceMaterial(db, createdId)).toMatchObject({
          materialId: createdId,
          title: 'MCP create',
          sensitivity,
          currentRevisionId: null,
        });
        expect(records().materials).toHaveLength(before.materials.length + 1);
        expect(records().revisions).toHaveLength(before.revisions.length + 1);
        const saved = await f.call(
          'openkit_read',
          { operation: 'material.revision-read', input: { ...selectors, revisionId: savedId } },
          token.secret
        );
        expect(JSON.parse(saved.content[0].text).revision.content).toBe(saveInput.content);
      }
    } finally {
      db.sqlite.close();
      f.coreDb.sqlite.close();
    }
  });
}

for (const projection of ['HTTP', 'MCP'] as const) {
  it(`fences Material mutation through ${projection} when product work is unavailable without a row or receipt`, async () => {
    const readiness = computeBootReadinessSnapshot({
      bootId: 'material-closed',
      subsystems: {
        storage: {
          state: 'failed',
          reasons: [{ code: 'storage.failed', message: 'Unavailable', blocks: ['product_work'] }],
        },
      },
    });
    const f = await fixture('server', () => readiness);
    const db = openWorkspaceDb(f.dataRoot, DEMO_WORKSPACE_ID);
    applyScopedMigrations(db);
    try {
      const token = f.token();
      const rows = () => ({
        materials: db.sqlite.prepare('SELECT * FROM workspace_materials').all(),
        revisions: db.sqlite.prepare('SELECT * FROM workspace_material_revisions').all(),
        receipts: f.store.listCommandRequests(),
      });
      const before = rows();
      const input = {
        workspaceId: DEMO_WORKSPACE_ID,
        requestId: randomUUID(),
        title: 'Closed',
        kind: 'text',
        sensitivity: 'internal',
      };
      if (projection === 'HTTP') {
        const response = await f.app.request(
          ...operationRequest(
            'material.create',
            {},
            {
              headers: { authorization: `Bearer ${token.secret}` },
              body: JSON.stringify(input),
            }
          )
        );
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ code: 'product_work_unavailable' });
      } else {
        const result = await f.call('material_create', input, token.secret);
        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0].text)).toMatchObject({
          code: 'product_work_unavailable',
        });
      }
      expect(rows()).toEqual(before);
    } finally {
      db.sqlite.close();
      f.coreDb.sqlite.close();
    }
  });
}

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
