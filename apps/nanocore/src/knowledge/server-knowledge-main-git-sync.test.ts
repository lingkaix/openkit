// openkit-test-platform: posix

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { formatReferenceUri } from '@openkit/protocol';
import { expect, it, vi } from 'vitest';
import { citationFixture } from '../test-support/knowledge-main-git-fixture.js';
import { serializeKnowledgePageFixture } from '../test-support/knowledge-page.js';
import { attributedNotebookPageBytes } from './okf.js';
import { pinScopedNotebook, readScopedNotebookPublicationFacts } from './scoped-notebook-owner.js';
import { runServerKnowledgeMaintenanceCommand } from './server-knowledge-maintenance.js';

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
