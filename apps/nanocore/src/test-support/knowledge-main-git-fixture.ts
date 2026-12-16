import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceConfigSchema } from '@openkit/config-schema';
import { formatReferenceUri } from '@openkit/protocol';
import { onTestFinished, vi } from 'vitest';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  type RuntimeConfigManager,
} from '../config/runtime-config.js';
import { openAssistantTimeline } from '../internal-agents/assistant-timeline.js';
import type { ServerKnowledgeManagerAgentRun } from '../internal-agents/knowledge-manager-agent.js';
import {
  askKnowledgeAgent,
  type KnowledgeAgentDependencies,
} from '../knowledge/knowledge-agent.js';
import { readMemoryUser, saveMemoryPage } from '../knowledge/memory-lifecycle.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import { registerUserKnowledgeSource } from '../knowledge/scoped-knowledge-sources.js';
import { initializeScopedNotebook } from '../knowledge/scoped-notebook-owner.js';
import type { ServerKnowledgeMaintenanceDependencies } from '../knowledge/server-knowledge-maintenance.js';
import { registerServerKnowledgeSource } from '../knowledge/server-knowledge-owner.js';
import { FsStore } from '../lib/store.js';
import type { LLMGatewayProviderDispatcher } from '../llm/provider-dispatcher.js';
import { ProviderRegistry } from '../providers/registry.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openUserDb, openWorkspaceDb } from '../storage/db.js';
import { closeWorkspaceProductReadHandles } from '../storage/main-read-handles.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { serializeKnowledgePageFixture } from './knowledge-page.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID } from './local-user.js';
import { openTestServerWork } from './server-work-store.js';
import { createTestStore } from './store.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';
import { readTestWorkspaceNotebookSelection } from './workspace-notebook.js';

/**
 * Shared real-storage setup for the Main-thread Git launch witnesses. Each fixture owns its
 * private data root and closes its storage handles when the calling test finishes; it holds no
 * witness counter, window or expectation.
 */

/** Minimum of the `fixture` and `fixtureWithCitationTarget` setup in server-knowledge-maintenance.test.ts. */
export async function citationFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'server-km-main-git-'));
  const coreDb = openCoreDb(dataRoot);
  onTestFinished(async () => {
    await closeRetrievalServices();
    await shutdownControlStoreWorkerClient();
    closeWorkspaceProductReadHandles(dataRoot);
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const actor = { kind: 'user' as const, id: userId };
  const requestActor = { kind: 'local' as const, userId };
  initializeScopedNotebook({
    coreDb,
    actor: requestActor,
    target: { kind: 'server' },
    initialization: { requestId: randomUUID(), instructionReference: 'fixture' },
  });
  const { store } = await openTestServerWork(coreDb);
  const notebook = new KnowledgeNotebook({
    repositoryPath: join(dataRoot, 'server', 'knowledge', 'notebook.git'),
  });
  const original = notebook.publishedRevision();
  const human = notebook.prepare({
    baseRevision: original,
    changes: {
      'index.md':
        '---\nokf_version: "0.2"\n---\n# Human overview\n\nPreserve this human correction.\n',
    },
    metadata: {
      summary: 'Human correction',
      changeRequest: { requestId: randomUUID(), inputDigest: commandInputHash('human correction') },
      producer: actor,
      authority: { kind: 'direct', instructionReference: 'fixture' },
      sourceReferences: [],
    },
  });
  notebook.publish({ baseRevision: original, candidateRevision: human });
  const run =
    vi.fn<(input: ServerKnowledgeManagerAgentRun) => Promise<{ turnId: string; text: string }>>();
  const dependencies: ServerKnowledgeMaintenanceDependencies = {
    store,
    coreDb,
    runtimeConfigManager: {
      current: () => ({
        openKitConfig: { knowledgeMaintenance: { enabled: true, reviewRequiredPageIds: [] } },
      }),
    } as unknown as RuntimeConfigManager,
    inflightCommands: new WeakMap(),
    pin: async (input) => {
      await store.updateServerTurn(input.turn.id, {
        internalExecution: {
          roleId: 'knowledge-manager',
          logicalModelId: 'server-model',
          limits: { maxModelTurns: 16, maxToolCalls: 48, deadlineMs: 300_000 },
          contextStrategy: 'compaction',
          threshold: 1000,
          knowledge: input.inputs!,
        },
      });
    },
    run,
  };
  const context = { ...dependencies, actor: requestActor };
  const source = await registerServerKnowledgeSource(context, {
    requestId: randomUUID(),
    kind: 'document',
    title: 'Server evidence',
    content: 'Server evidence remains available.',
  });
  const target = serializeKnowledgePageFixture(
    {
      title: 'Target',
      content: 'Server evidence.',
      sourceReferences: [`source:${source.id}@${source.contentDigest}`],
      createdAt: '2026-10-18T00:00:00Z',
      updatedAt: '2026-10-18T00:00:00Z',
    },
    { kind: 'server' }
  );
  const sourceBaseRevision = notebook.publishedRevision();
  const baseRevision = notebook.prepare({
    baseRevision: sourceBaseRevision,
    changes: { 'target.md': target },
    metadata: {
      summary: 'Retain source-backed target',
      producer: actor,
      authority: { kind: 'direct', instructionReference: 'fixture' },
      sourceReferences: [`source:${source.id}@${source.contentDigest}`],
      changeRequest: { requestId: randomUUID(), inputDigest: commandInputHash(target) },
    },
  });
  notebook.publish({ baseRevision: sourceBaseRevision, candidateRevision: baseRevision });
  const input = {
    requestId: randomUUID(),
    requestActor,
    actor,
    trigger: 'request' as const,
    instructions:
      'Integrate the explicit Server fact, preserve human edits, and keep the overview current.',
    sources: [],
    signal: new AbortController().signal,
  };
  return { dataRoot, dependencies, context, input, run, store, notebook, requestActor, target };
}

type TransportRequest = Parameters<LLMGatewayProviderDispatcher['createResponses']>[1];
type Transport = Parameters<LLMGatewayProviderDispatcher['createResponses']>[2];
type ProviderResponse = Awaited<ReturnType<LLMGatewayProviderDispatcher['createResponses']>>;

/** Minimum of `fixture` and `memoryFixture` in knowledge-agent.test.ts for the current-self Memory ask. */
export async function memoryFixture() {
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

const roots: string[] = [];
const databases: ReturnType<typeof openCoreDb>[] = [];

/** Closes the Core handles of each `workspaceNotebookFixture`; the caller runs it before the native writer stops. */
export function closeWorkspaceNotebookFixtureDatabases() {
  for (const db of databases.splice(0)) db.sqlite.close();
}

/** Removes the data root of each `workspaceNotebookFixture`; the caller runs it after the native writer stops. */
export function removeWorkspaceNotebookFixtureRoots() {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

/** Workspace notebook fixture of knowledge-notebook-main-git-launch.test.ts; follows the fixture of knowledge-notebook-reads.test.ts: real storage, membership and Git. */
export async function workspaceNotebookFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-main-git-launch-'));
  roots.push(dataRoot);
  const coreDb = openCoreDb(dataRoot);
  databases.push(coreDb);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const store = new FsStore({ dataRoot });
  const workspace = await store.createWorkspace('Main git launch witness', {
    requestId: randomUUID(),
    producer: { kind: 'user', id: LOCAL_USER_ID },
    instructionReference: 'test-owned-fresh-workspace',
  });
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: LOCAL_USER_ID });
  const notebook = () => readTestWorkspaceNotebookSelection(dataRoot, workspace.id).notebook;
  return { dataRoot, workspaceId: workspace.id, coreDb, store, notebook };
}
