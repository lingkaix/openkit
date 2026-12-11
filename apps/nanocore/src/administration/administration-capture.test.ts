import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { AuthVariables } from '../auth/middleware.js';
import { listWorkspaceCapabilityCalls } from '../capability/usage-ledger.js';
import { createInMemoryRuntimeConfigSnapshot } from '../config/runtime-config.js';
import { assembleBuiltInSystemPrompt } from '../internal-agents/builtin-prompts.js';
import { quickChatWorkspaceIdForUser } from '../lib/store.js';
import { digestLlmSystemPrompt } from '../llm/system-prompt-digest.js';
import { registerOperationJsonRoutes } from '../operation-json-routes.js';
import { ProviderRegistry } from '../providers/registry.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import {
  readWorkObservations,
  readWorkObservationTurnBinding,
  type WorkObservationRecord,
} from '../storage/work-observations.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  ADMINISTRATION_TOOL_NAMES,
  type AdministrationEnvironmentTools,
} from './administration-tools.js';

it('binds the actual Administration prompt and ordered tools before model access with capture off', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'administration-capture-'));
  const coreDb = openCoreDb(dataRoot);
  try {
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const token = createOpenKitAccessTokenRecord(coreDb, {
      expiresAt: '2999-01-01T00:00:00.000Z',
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      scope: 'server-admin',
      tokenId: 'tok_00000000-0000-788c-8362-50ad2f3e3257',
      workspaceIds: [],
    });
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: quickChatWorkspaceIdForUser('usr_00000000-0000-7000-8000-000000000001'),
    });
    store.setLiveCaptureCoverage({ scope: 'server', value: 'off' });
    const workspaceId = quickChatWorkspaceIdForUser('usr_00000000-0000-7000-8000-000000000001');
    const thread = await store.createThread(
      workspaceId,
      'Administration',
      'th_00000000-0000-7eb0-81a4-c2a65cc0dcba',
      'administration',
      { visibility: 'private', privateOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001' }
    );
    const profile = {
      id: 'provider',
      displayName: 'Provider',
      kind: 'custom' as const,
      baseUrl: 'https://provider.invalid/v1',
      models: ['model'],
      modelMetadata: {
        model: {
          family: 'test',
          limit: { context: 20_000, output: 1_000 },
          modalities: { input: ['text'], output: ['text'] },
          tool_call: true,
        },
      },
    };
    const snapshot = createInMemoryRuntimeConfigSnapshot({
      dataRoot,
      openKitConfig: { policy: { workDataCapture: { value: 'off' } } },
      gatewayConfig: {
        schemaVersion: 1,
        enabled: true,
        defaultLogicalModelId: 'administration',
        logicalModels: [
          {
            id: 'administration',
            displayName: 'Administration',
            contextManagement: [{ type: 'compaction', compactThreshold: 10_000 }],
            routes: [{ id: 'primary', providerProfileId: profile.id, providerModel: 'model' }],
          },
        ],
      },
      internalRoleProfiles: {
        schemaVersion: 1,
        defaultLogicalModelId: 'administration',
        profiles: [],
      },
      providerRegistry: new ProviderRegistry([profile]),
    });
    let rowsAtModelAccess: readonly WorkObservationRecord[] = [];
    const createResponses = vi.fn(async (_provider, _request, context) => {
      rowsAtModelAccess = readWorkObservations(context.capture.workspaceDb, context.capture);
      return {
        id: 'resp_administration_capture',
        object: 'response',
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Ready.' }],
          },
        ],
      };
    });
    const app = new Hono<{ Variables: AuthVariables }>();
    app.use('*', async (context, next) => {
      context.set('actor', {
        kind: 'token',
        tokenId: token.tokenId,
        tokenScope: 'server-admin',
        tokenWorkspaceIds: [],
        userId: 'usr_00000000-0000-7000-8000-000000000001',
      });
      await next();
    });
    registerOperationJsonRoutes({
      app,
      coreDb,
      store,
      requestStore: () => store,
      administrationServices: {
        coreDb,
        environmentToolsForTurn: () =>
          ['list', 'status', 'prepare', 'recover'].map((operation) => ({
            name: `worker-environment.${operation}`,
            description: 'PRIVATE_TOOL_DESCRIPTION',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            execute: async () => ({ content: [] }),
          })) as unknown as AdministrationEnvironmentTools,
        inflightCommands: new WeakMap(),
        llmGatewayDispatcher: { createResponses },
        mode: 'server',
        quickChatWorkspaceIdForUser,
        runtimeConfigFiles: () =>
          ({ listFiles: () => ({ files: [] }), readFile: vi.fn() }) as never,
        reloadRuntimeConfig: vi.fn(),
        resolveGatewayProvider: () => ({
          adapterId: 'provider',
          apiKey: 'unused-fixture',
          backend: 'pi-ai',
          baseUrl: profile.baseUrl,
          displayName: profile.displayName,
          gatewayCapabilities: { chatCompletions: 'native', responses: 'native' },
          id: profile.id,
          models: profile.models,
          modelMetadata: profile.modelMetadata,
          requiresApiKey: true,
        }),
        runtimeConfig: () => snapshot,
      },
    });
    const response = await app.request(
      ...operationRequest(
        'administration.conversation-submit',
        {},
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            input: 'Describe current administration options.',
            requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            threadId: thread.id,
          }),
        }
      )
    );
    expect(response.status).toBe(200);
    expect((await response.json()).outcome).toBe('answered');
    expect(createResponses).toHaveBeenCalledOnce();
    const request = createResponses.mock.calls[0]![1];
    const providerToolNames = [
      'administration_configuration_read',
      'administration_schema_read',
      'administration_configuration_propose',
      'administration_configuration_dispatch',
      'worker-environment_list',
      'worker-environment_status',
      'worker-environment_prepare',
      'worker-environment_recover',
      'nanohost_runtime-target',
    ];
    expect(request.tools.map((tool: { name: string }) => tool.name)).toEqual(providerToolNames);
    expect(rowsAtModelAccess).toHaveLength(1);
    const turn = store.listThreadTurns(workspaceId, thread.id)[0]!;
    const retainedItems = store.listThreadItems(workspaceId, thread.id);
    expect(retainedItems.map(({ type, text }) => ({ type, text }))).toEqual([
      { type: 'user-message', text: 'Describe current administration options.' },
      { type: 'assistant-message', text: 'Ready.' },
    ]);
    for (const name of providerToolNames) expect(JSON.stringify(retainedItems)).not.toContain(name);
    expect(request.instructions).toBe(
      assembleBuiltInSystemPrompt('administration', {
        workspaceId,
        threadId: thread.id,
        workspaceKind: 'personal',
      })
    );
    expect(rowsAtModelAccess[0]).toMatchObject({
      type: 'env.bound',
      obs: 'nanocore',
      turnId: turn.id,
    });
    expect(rowsAtModelAccess[0]!.payload).toEqual({
      version: 'unknown',
      workspaceId,
      systemPromptDigest: digestLlmSystemPrompt({ endpoint: 'responses', request }),
      tools: request.tools.map((tool: { parameters: unknown }, index: number) => ({
        name: ADMINISTRATION_TOOL_NAMES[index],
        inputSchemaDigest: createHash('sha256')
          .update(JSON.stringify(tool.parameters))
          .digest('hex'),
      })),
    });
    expect(
      (rowsAtModelAccess[0]!.payload.tools as { name: string }[]).map(({ name }) => name)
    ).toEqual([...ADMINISTRATION_TOOL_NAMES]);
    expect(JSON.stringify(rowsAtModelAccess)).not.toContain('PRIVATE_TOOL_DESCRIPTION');
    expect(JSON.stringify(rowsAtModelAccess)).not.toContain(request.instructions);
    const db = openWorkspaceDb(dataRoot, workspaceId);
    try {
      expect(listWorkspaceCapabilityCalls(db, workspaceId)).toMatchObject([
        { capabilityId: 'inference.local.administration', status: 'succeeded' },
      ]);
      expect(
        readWorkObservationTurnBinding(db, { threadId: thread.id, turnId: turn.id }).coverage
      ).toEqual({ scope: 'server', value: 'off' });
      expect(turn.status).toBe('completed');
      expect(turn.completedAt).toEqual(expect.any(String));
      const observations = readWorkObservations(db, { threadId: thread.id, turnId: turn.id });
      expect(observations.filter(({ type }) => type === 'env.bound')).toEqual(rowsAtModelAccess);
      // Capture OFF excludes originals; native terminal publication still retains bounded metadata.
      expect(observations.filter(({ type }) => type === 'turn.reap')).toMatchObject([
        {
          obs: 'nanocore',
          ret: 'turn-evidence',
          turnId: turn.id,
          ts: turn.completedAt,
          payload: {
            reason: 'completed',
            lastObservedTs: rowsAtModelAccess[0]!.ts,
            unresolvedCalls: [],
            inferredBy: expect.any(String),
          },
        },
      ]);
      expect(JSON.stringify(observations)).not.toContain('PRIVATE_TOOL_DESCRIPTION');
      expect(JSON.stringify(observations)).not.toContain(request.instructions);
      expect(db.sqlite.prepare('SELECT COUNT(*) AS count FROM evidence_bundles').get()).toEqual({
        count: 0,
      });
    } finally {
      db.sqlite.close();
    }
  } finally {
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
