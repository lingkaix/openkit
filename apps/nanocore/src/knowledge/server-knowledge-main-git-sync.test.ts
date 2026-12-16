// openkit-test-platform: posix

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatReferenceUri } from '@openkit/protocol';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import type { ServerKnowledgeManagerAgentRun } from '../internal-agents/knowledge-manager-agent.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb } from '../storage/db.js';
import { closeWorkspaceProductReadHandles } from '../storage/main-read-handles.js';
import { applyMigrations } from '../storage/migrate.js';
import { serializeKnowledgePageFixture } from '../test-support/knowledge-page.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { openTestServerWork } from '../test-support/server-work-store.js';
import { KnowledgeNotebook } from './notebook.js';
import { attributedNotebookPageBytes } from './okf.js';
import {
  initializeScopedNotebook,
  pinScopedNotebook,
  readScopedNotebookPublicationFacts,
} from './scoped-notebook-owner.js';
import {
  runServerKnowledgeMaintenanceCommand,
  type ServerKnowledgeMaintenanceDependencies,
} from './server-knowledge-maintenance.js';
import { registerServerKnowledgeSource } from './server-knowledge-owner.js';

/** Counts synchronous git child-process launches made on the Main thread, which serves the command. */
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

/** Minimum of the `fixture` and `fixtureWithCitationTarget` setup in server-knowledge-maintenance.test.ts. */
async function citationFixture() {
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

it('control: the counter sees one synchronous git launch on Main inside the window', () => {
  mainSyncGit.count = 0;
  execFileSync('git', ['--version']);
  expect(mainSyncGit.count).toBe(1);
});

it('launches no synchronous git process on Main during Server maintenance publication: candidate-pinned', async () => {
  const f = await citationFixture();
  const pin = pinScopedNotebook({ ...f.context, target: { kind: 'server' } });
  const authoredTarget = f.target.replace('Server evidence.', 'Updated Server evidence.');
  const selectedTarget = attributedNotebookPageBytes(
    'target.md',
    authoredTarget,
    { kind: 'server' },
    'delegated'
  );
  const reference = formatReferenceUri(
    { scopeId: `page/server/${pin.knowledgeBaseId}`, objectId: 'target' },
    `sha256:${createHash('sha256').update(selectedTarget).digest('hex')}`
  );
  const citing = serializeKnowledgePageFixture(
    {
      title: 'Citing',
      content: 'Compare the target.',
      sourceReferences: [reference],
      createdAt: '2026-10-18T00:00:00Z',
      updatedAt: '2026-10-18T00:00:00Z',
    },
    { kind: 'server' }
  );
  f.run.mockImplementationOnce(async (run) => {
    const script = `cat > target.md <<'TARGET'\n${authoredTarget}TARGET\ncat > citing.md <<'PAGE'\n${citing}\nPAGE`;
    for (const [name, args] of [
      ['knowledge.notebook-workspace.update', { script }],
      ['knowledge.notebook.update', { summary: 'Compare admitted Server page bytes.' }],
    ] as const) {
      await run.tools
        .find((tool) => tool.name === name)!
        .execute(args, { callId: randomUUID(), toolOccurrence: 1, signal: run.signal });
    }
    const terminal = { status: 'completed' as const, completedAt: new Date().toISOString() };
    await f.store.completeTurn(run.turn.id, terminal, {
      items: run.terminalItems?.(terminal) ?? [],
    });
    return { turnId: run.turn.id, text: '{"summary":"Finished."}' };
  });

  mainSyncGit.count = 0;
  const result = await runServerKnowledgeMaintenanceCommand(f.dependencies, f.input);
  const count = mainSyncGit.count;

  expect(result.outcome).toBe('published');
  expect(f.run).toHaveBeenCalledTimes(1);
  expect(f.notebook.readRevision(result.notebookRevision!).files['citing.md']).toContain(reference);
  expect(f.notebook.readRevision(result.notebookRevision!).files['target.md']).toBe(selectedTarget);
  const admission = readScopedNotebookPublicationFacts('server', f.dependencies, f.requestActor);
  expect(admission.resolvedReferences.get('citing')?.has(reference)).toBe(true);
  expect(count, 'synchronous git launches on Main during the maintenance command').toBe(0);
}, 60_000);
