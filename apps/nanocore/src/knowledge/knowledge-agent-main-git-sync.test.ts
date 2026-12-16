// openkit-test-platform: posix

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { operationToolName } from '@openkit/app-api-schemas';
import { WorkspaceConfigSchema } from '@openkit/config-schema';
import { formatReferenceUri } from '@openkit/protocol';
import { expect, it, onTestFinished, vi } from 'vitest';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from '../config/runtime-config.js';
import { openAssistantTimeline } from '../internal-agents/assistant-timeline.js';
import type { LLMGatewayProviderDispatcher } from '../llm/provider-dispatcher.js';
import { ProviderRegistry } from '../providers/registry.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openUserDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { serializeKnowledgePageFixture } from '../test-support/knowledge-page.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { askKnowledgeAgent, type KnowledgeAgentDependencies } from './knowledge-agent.js';
import { readMemoryUser, saveMemoryPage } from './memory-lifecycle.js';
import { KnowledgeNotebook } from './notebook.js';
import { registerUserKnowledgeSource } from './scoped-knowledge-sources.js';
import { initializeScopedNotebook } from './scoped-notebook-owner.js';

/** Counts synchronous git child-process launches made on the Main thread, which serves the ask. */
const mainSyncGit = vi.hoisted(() => ({ count: 0 }));

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const { isMainThread } = await import('node:worker_threads');
  const isGit = (command: unknown) =>
    typeof command === 'string' && /^(?:\S*\/)?git(?:\s|$)/.test(command);
  const counted =
    <F extends (...args: never[]) => unknown>(fn: F) =>
    (...args: Parameters<F>): ReturnType<F> => {
      if (isMainThread && isGit(args[0])) mainSyncGit.count += 1;
      return fn(...args) as ReturnType<F>;
    };
  return {
    ...real,
    default: real,
    execFileSync: counted(real.execFileSync),
    execSync: counted(real.execSync),
    spawnSync: counted(real.spawnSync),
  };
});

type TransportRequest = Parameters<LLMGatewayProviderDispatcher['createResponses']>[1];
type Transport = Parameters<LLMGatewayProviderDispatcher['createResponses']>[2];
type ProviderResponse = Awaited<ReturnType<LLMGatewayProviderDispatcher['createResponses']>>;

/** Same Provider Tool request shape as knowledge-agent.test.ts `call`. */
function call(name: string, args: Record<string, unknown>, callId = `call-${name}`) {
  return {
    id: randomUUID(),
    object: 'response' as const,
    output: [
      {
        type: 'function_call' as const,
        call_id: callId,
        name: operationToolName(name),
        arguments: JSON.stringify(args),
      },
    ],
  };
}

/** Minimum of `fixture` and `memoryFixture` in knowledge-agent.test.ts for the current-self Memory ask. */
async function memoryFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'km-main-git-'));
  const store = createTestStore({ dataRoot });
  const workspace = await store.createWorkspace('Knowledge Main git witness');
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: userId });
  const actor = { kind: 'user' as const, id: userId };
  const requestActor = { kind: 'local' as const, userId };
  const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
  applyScopedMigrations(workspaceDb);
  onTestFinished(async () => {
    await closeRetrievalServices();
    workspaceDb.sqlite.close();
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const metadata = { tool_call: true, limit: { context: 64_000, output: 2_000 } };
  const providerRegistry = new ProviderRegistry([
    {
      id: 'fixture',
      displayName: 'Fake transport',
      kind: 'custom',
      baseUrl: 'https://provider.invalid/v1',
      models: ['default-model', 'knowledge-model'],
      modelMetadata: { 'default-model': metadata, 'knowledge-model': metadata },
    },
  ]);
  const snapshot = createInMemoryRuntimeConfigSnapshot({
    dataRoot,
    providerRegistry,
    gatewayConfig: {
      schemaVersion: 1,
      enabled: true,
      requiredFeatures: [],
      defaultLogicalModelId: 'ordinary',
      logicalModels: ['ordinary', 'knowledge'].map((id) => ({
        id,
        displayName: id,
        contextManagement: [{ type: 'compaction', compactThreshold: 32_000 }],
        routes: [
          {
            id: 'route',
            providerProfileId: 'fixture',
            providerModel: id === 'knowledge' ? 'knowledge-model' : 'default-model',
          },
        ],
      })),
    },
    internalRoleProfiles: {
      schemaVersion: 1,
      profiles: [
        {
          id: 'workspace-knowledge',
          roleId: 'knowledge-manager',
          preferredLogicalModelId: 'knowledge',
          compatibleLogicalModelIds: [],
          requiredLogicalModelCapabilities: ['responses', 'tool-calling'],
          limits: { maxModelTurns: 8, maxToolCalls: 24, deadlineMs: 120_000 },
        },
      ],
    },
    workspaceConfigs: [
      {
        workspaceId: workspace.id,
        path: join(dataRoot, 'workspace.yaml'),
        config: WorkspaceConfigSchema.parse({
          schemaVersion: 1,
          workspace: {
            name: workspace.name,
            internalRoles: [{ roleId: 'knowledge-manager', profileId: 'workspace-knowledge' }],
          },
        }),
      },
    ],
  });
  const createResponses = vi.fn(
    async (
      _provider: unknown,
      _request: TransportRequest,
      _context: Transport
    ): Promise<ProviderResponse> => {
      throw new Error('unexpected Provider call');
    }
  );
  const dependencies: KnowledgeAgentDependencies = {
    store,
    runtimeConfig: () => snapshot,
    dispatcher: { createResponses },
    resolveGatewayProvider: (_id, model) => ({
      id: 'fixture',
      displayName: 'Fake transport',
      adapterId: 'fixture',
      models: [model],
      baseUrl: null,
      apiKey: '',
      requiresApiKey: false,
      gatewayCapabilities: { responses: 'native', chatCompletions: 'native' },
      modelMetadata: { [model]: metadata },
    }),
    openWorkspace: (workspaceId) => openWorkspaceDb(dataRoot, workspaceId),
  };
  const thread = await store.createThread(
    workspace.id,
    'Asking conversation',
    undefined,
    'conversation',
    { visibility: 'private', privateOwnerUserId: userId }
  );
  const turn = await store.createTurn(workspace.id, thread.id, 'Which tea?', actor);
  const userDb = openUserDb(dataRoot, userId);
  try {
    applyScopedMigrations(userDb);
    initializeScopedNotebook({
      coreDb,
      userDb,
      actor: requestActor,
      target: { kind: 'user' },
      initialization: { requestId: randomUUID(), instructionReference: 'test:private-km' },
    });
  } finally {
    userDb.sqlite.close();
  }
  const writer = {
    coreDb,
    userDb: await readMemoryUser(dataRoot, userId),
    workspaceDb,
    store,
    actor: requestActor,
    runtimeConfigManager: createRuntimeConfigManager({ dataRoot }),
    inflightCommands: new WeakMap(),
  };
  const source = await registerUserKnowledgeSource(writer, {
    requestId: randomUUID(),
    kind: 'document',
    title: 'Private User preference',
    content: 'I prefer the meridian violet tea. USER_PRIVATE_SOURCE',
  });
  writer.userDb = await readMemoryUser(dataRoot, userId);
  const memoryNotebook = new KnowledgeNotebook({
    repositoryPath: join(dataRoot, 'users', userId, 'memory', 'notebook.git'),
  });
  const pageId = 'preferences';
  const publication = await saveMemoryPage(writer, {
    requestId: randomUUID(),
    baseRevision: memoryNotebook.publishedRevision(),
    pageId,
    summary: 'Save private preference',
    content: serializeKnowledgePageFixture(
      {
        title: 'Meridian tea preference',
        content: 'I prefer meridian violet tea. USER_PRIVATE_PAGE',
        sourceReferences: [`source:${source.id}@${source.contentDigest}`],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      { kind: 'user', userId }
    ),
  });
  writer.userDb = await readMemoryUser(dataRoot, userId);
  const timeline = await openAssistantTimeline(store, workspace.id, userId, 'Private Assistant');
  const question = {
    workspaceId: workspace.id,
    question: 'Which meridian tea do I prefer?',
    caller: 'internal-agent' as const,
    source: 'memory' as const,
    access: {
      store,
      coreDb,
      actor,
      userDb: writer.userDb,
      requestActor,
      outputThreadId: timeline.id,
      outputTurnId: turn.id,
    },
    signal: new AbortController().signal,
  };
  const memoryPage = memoryNotebook.readRevision(publication.notebookRevision, [`${pageId}.md`])
    .files[`${pageId}.md`]!;
  return {
    source,
    createResponses,
    citation: formatReferenceUri({
      scopeId: `page/user/${userId}/${readDefaultKnowledgeBaseId({ dataRoot, scope: { kind: 'user', userId } })}`,
      objectId: pageId,
    }),
    memoryPageDigest: `sha256:${createHash('sha256').update(memoryPage).digest('hex')}`,
    askMemory: () => askKnowledgeAgent(dependencies, question),
  };
}

it('control: the counter sees one synchronous git launch on Main inside the window', () => {
  mainSyncGit.count = 0;
  execFileSync('git', ['--version']);
  expect(mainSyncGit.count).toBe(1);
});

it('launches no synchronous git process on Main during a current-self Memory ask', async () => {
  const f = await memoryFixture();
  let step = 0;
  f.createResponses.mockImplementation(async (_provider, _request, context) => {
    await context?.onUsage?.({ input_tokens: 9, output_tokens: 3, total_tokens: 12 });
    if (++step === 1) return call('knowledge.retrieval', { query: 'meridian violet tea' });
    if (step === 2) {
      const page = call('knowledge.page.read', { pageId: f.citation });
      const source = call('knowledge.source.read', { pageId: f.citation, sourceId: f.source.id });
      return { ...page, output: [...page.output, ...source.output] };
    }
    return call(
      'knowledge.result',
      { answer: 'You prefer violet tea.', citationIds: [f.citation], uncertainty: null },
      randomUUID()
    );
  });

  mainSyncGit.count = 0;
  const answer = await f.askMemory();
  const count = mainSyncGit.count;

  expect(answer).toMatchObject({
    answer: 'You prefer violet tea.',
    citations: [
      {
        reference: `${f.citation}@${f.memoryPageDigest}`,
        sourceReferences: [`source:${f.source.id}@${f.source.contentDigest}`],
      },
    ],
  });
  expect(count, 'synchronous git launches on Main during askKnowledgeAgent').toBe(0);
}, 60_000);
