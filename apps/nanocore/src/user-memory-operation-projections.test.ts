import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { listWorkspaceCapabilityCalls } from './capability/usage-ledger.js';
import { createRuntimeConfigManager, type RuntimeConfigManager } from './config/runtime-config.js';
import { openAssistantTimeline } from './internal-agents/assistant-timeline.js';
import type { KnowledgeManagerAgentRun } from './internal-agents/knowledge-manager-agent.js';
import { readMemoryUser } from './knowledge/memory-lifecycle.js';
import { KnowledgeNotebook } from './knowledge/notebook.js';
import {
  listUserKnowledgeSources,
  readUserKnowledgeSource,
} from './knowledge/scoped-knowledge-sources.js';
import {
  initializeScopedNotebook,
  resolveScopedNotebookOwner,
} from './knowledge/scoped-notebook-owner.js';
import { runUserMemoryMaintenanceCommand } from './knowledge/user-memory-agent-maintenance.js';
import { createOperationInvocation } from './operation-composition.js';
import { openCoreDb, openUserDb, openWorkspaceDb } from './storage/db.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { createTestServerWorkStore } from './test-support/server-work-store.js';
import { disposeTestStore, shutdownTestStoreWorker } from './test-support/store.js';
import { ensureUserQuickChatWorkspace } from './workspace-membership.js';

/** Real authority, native invocation and delivery ledger; only the already tested role runner is injected. */
async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'memory-km-operations-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const actor = { kind: 'local' as const, userId };
  const store = await createTestServerWorkStore(coreDb);
  await ensureUserQuickChatWorkspace({ coreDb, store, userId });
  const workspace = await store.ensureQuickChatWorkspace(userId);
  const timeline = await openAssistantTimeline(store, workspace.id, userId, 'Private question');
  const turn = await store.createTurn(
    workspace.id,
    timeline.id,
    'My preference?',
    { kind: 'user', id: userId },
    null
  );
  const userDb = openUserDb(dataRoot, userId);
  applyScopedMigrations(userDb);
  const baseRevision = initializeScopedNotebook({
    coreDb,
    userDb,
    actor,
    target: { kind: 'user' },
    initialization: { requestId: randomUUID(), instructionReference: 'test:User Memory' },
  });
  const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
  applyScopedMigrations(workspaceDb);
  const answer = {
    threadId: timeline.id,
    turnId: turn.id,
    answer: 'No saved preference.',
    citations: [],
    uncertainty: 'No matching page.',
  };
  const ask = vi.fn(async () => answer);
  const notebook = () =>
    new KnowledgeNotebook({
      repositoryPath: join(
        resolveScopedNotebookOwner({ coreDb, actor, target: { kind: 'user' } }).notebookRoot,
        'notebook.git'
      ),
    });
  const maintenanceConfig = {
    current: () => ({
      openKitConfig: {},
      userConfigs: [
        {
          userId,
          config: { knowledgeMaintenance: { enabled: true, reviewRequiredPageIds: [] } },
        },
      ],
    }),
  } as unknown as RuntimeConfigManager;
  const maintainRun = vi.fn(async (input: KnowledgeManagerAgentRun) => {
    const submit = input.tools.find(({ name }) => name === 'knowledge.notebook.update')!;
    await submit.execute(
      { summary: 'Saved your preference to Memory: use green labels.' },
      { callId: randomUUID(), toolOccurrence: 1, signal: input.signal }
    );
    await store.updateTurn(input.turn.id, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    return {
      turnId: input.turn.id,
      text: JSON.stringify({ summary: 'Saved your preference to Memory: use green labels.' }),
    };
  });
  const invoke = createOperationInvocation({
    coreDb,
    store,
    runtimeConfigManager: createRuntimeConfigManager({ dataRoot }),
    inflightCommands: new WeakMap(),
    repositoryWorkspaceDb: (id) => openWorkspaceDb(dataRoot, id),
    knowledgeAgent: {
      ask,
      maintainMemory: (input, memoryUserDb) =>
        runUserMemoryMaintenanceCommand(
          {
            store,
            coreDb,
            userDb: memoryUserDb,
            runtimeConfigManager: maintenanceConfig,
            openWorkspace: (id) => openWorkspaceDb(dataRoot, id),
            inflightCommands: new WeakMap(),
            pin: async (run) => {
              await store.updateTurn(run.turn.id, {
                internalExecution: {
                  roleId: 'knowledge-manager',
                  logicalModelId: 'fixture-model',
                  limits: { maxModelTurns: 16, maxToolCalls: 48, deadlineMs: 300_000 },
                  contextStrategy: 'compaction',
                  threshold: 1000,
                  knowledge: run.inputs!,
                },
              });
            },
            run: maintainRun,
          },
          input
        ),
      maintain: vi.fn(),
    },
  });
  const context = {
    kind: 'public' as const,
    actor,
    delivery: 'model' as const,
    queryContext: { threadId: timeline.id, turnId: turn.id },
  };
  onTestFinished(async () => {
    await shutdownTestStoreWorker();
    workspaceDb.sqlite.close();
    userDb.sqlite.close();
    coreDb.sqlite.close();
    await disposeTestStore(dataRoot);
  });
  return {
    invoke,
    ask,
    context,
    coreDb,
    actor,
    userDb,
    dataRoot,
    userId,
    notebook,
    baseRevision,
    workspace,
    timeline,
    turn,
    workspaceDb,
    answer,
    store,
  };
}

it('routes private Memory ask and tell to the User KM and retains exact delivered answer bytes', async () => {
  const f = await fixture();
  expect(
    await f.invoke(
      'memory.ask',
      { workspaceId: f.workspace.id, question: 'My preference?' },
      f.context
    )
  ).toEqual(f.answer);
  expect(f.ask).toHaveBeenCalledWith(
    expect.objectContaining({
      source: 'memory',
      caller: 'internal-agent',
      access: expect.objectContaining({
        outputThreadId: f.timeline.id,
        outputTurnId: f.turn.id,
        requestActor: f.context.actor,
      }),
    })
  );
  expect(f.notebook().publishedRevision()).toBe(f.baseRevision);
  const calls = listWorkspaceCapabilityCalls(f.workspaceDb, f.workspace.id);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.extensions?.['openkit.knowledge/delivery']).toEqual({
    answer: JSON.stringify(f.answer),
  });
  const told = await f.invoke(
    'memory.tell',
    {
      workspaceId: f.workspace.id,
      requestId: randomUUID(),
      content: 'Keep answers short.',
      sources: [],
    },
    f.context
  );
  expect(told).toMatchObject({ outcome: 'no-change' });
  expect(f.store.getTurnById((told as { turnId: string }).turnId).internalExecution).toMatchObject({
    knowledge: {
      askingThreadId: f.timeline.id,
      askingTurnId: f.turn.id,
    },
  });
  expect(f.notebook().publishedRevision()).toBe(
    (told as { notebookRevision: string }).notebookRevision
  );
  const toldUser = await readMemoryUser(f.dataRoot, f.userId);
  const sources = listUserKnowledgeSources({
    coreDb: f.coreDb,
    userDb: toldUser,
    actor: f.actor,
  });
  expect(sources).toHaveLength(1);
  expect(
    (
      await readUserKnowledgeSource(
        { coreDb: f.coreDb, userDb: await readMemoryUser(f.dataRoot, f.userId), actor: f.actor },
        sources[0]!.id
      )
    )?.content
  ).toBe('Keep answers short.');
});

it('refuses a shared caller before User recall or tell and keeps human Review unavailable to a model', async () => {
  const f = await fixture();
  const shared = await f.store.createThread(
    f.workspace.id,
    'Shared work',
    undefined,
    'conversation',
    {
      visibility: 'workspace',
    }
  );
  const published = f.notebook().publishedRevision();
  const sourcesBefore = listUserKnowledgeSources({
    coreDb: f.coreDb,
    userDb: await readMemoryUser(f.dataRoot, f.userId),
    actor: f.actor,
  });
  const context = { ...f.context, queryContext: { threadId: shared.id } };
  await expect(
    f.invoke('memory.ask', { workspaceId: f.workspace.id, question: 'My preference?' }, context)
  ).rejects.toMatchObject({ code: 'memory_access_denied' });
  await expect(
    f.invoke(
      'memory.tell',
      {
        workspaceId: f.workspace.id,
        requestId: randomUUID(),
        content: 'Remember shared work.',
        sources: [],
      },
      context
    )
  ).rejects.toMatchObject({ code: 'memory_access_denied' });
  expect(f.ask).not.toHaveBeenCalled();
  expect(f.notebook().publishedRevision()).toBe(published);
  expect(
    listUserKnowledgeSources({
      coreDb: f.coreDb,
      userDb: await readMemoryUser(f.dataRoot, f.userId),
      actor: f.actor,
    })
  ).toEqual(sourcesBefore);
  await expect(
    f.invoke(
      'memory.proposal.decide',
      {
        proposalId: `kp_${'0'.repeat(64)}`,
        requestId: randomUUID(),
        proposalDigest: `sha256:${'0'.repeat(64)}`,
        baseRevision: 'base',
        candidateRevision: 'candidate',
        decision: 'accepted',
      },
      f.context
    )
  ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
  expect(listWorkspaceCapabilityCalls(f.workspaceDb, f.workspace.id)).toEqual([]);
});
