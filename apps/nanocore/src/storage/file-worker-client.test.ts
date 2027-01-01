import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import {
  FileWorkerError,
  fileWorkerExecNotebookGit,
  fileWorkerMeasureDerivedTree,
  fileWorkerWriteAtomic,
  shutdownFileWorker,
} from './file-worker-client.js';

const CHANGE_LOSS_RECOVERY_NOTICE =
  'The file worker ended before it reported the result of a change.';
const READ_LOSS_MESSAGE = 'File worker exited unexpectedly.';

it('reports a file change as not known when its worker ends before the result (A-PRT-106)', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'openkit-file-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const change = fileWorkerWriteAtomic(join(directory, 'note'), 'words');
  await Promise.all([
    expect(change).rejects.toMatchObject({ code: 'recovery_required' }),
    shutdownFileWorker(),
  ]);
});

it.each([
  {
    operation: 'Notebook Git',
    effect: 'possible change' as const,
    post: (directory: string) =>
      fileWorkerExecNotebookGit({
        repositoryPath: join(directory, 'notebook.git'),
        args: ['init', '--bare'],
        author: 'OpenKit <noreply@openkit.local>',
        maxBuffer: 65_536,
        mutating: true,
      }),
  },
  {
    operation: 'Notebook Git',
    effect: 'read-only' as const,
    post: (directory: string) =>
      fileWorkerExecNotebookGit({
        repositoryPath: join(directory, 'notebook.git'),
        args: ['rev-parse', '--git-dir'],
        author: 'OpenKit <noreply@openkit.local>',
        maxBuffer: 65_536,
        mutating: false,
      }),
  },
  {
    operation: 'derived-tree ensure',
    effect: 'possible change' as const,
    post: (directory: string) =>
      fileWorkerMeasureDerivedTree({
        root: join(directory, 'derived'),
        ensure: true,
        stopAfterBytes: 65_536,
      }),
  },
  {
    operation: 'derived-tree ensure',
    effect: 'read-only' as const,
    post: (directory: string) =>
      fileWorkerMeasureDerivedTree({
        root: directory,
        ensure: false,
        stopAfterBytes: 65_536,
      }),
  },
])(
  'distinguishes a lost $effect $operation request when its worker ends before the reply',
  async ({ effect, post }) => {
    await shutdownFileWorker();
    onTestFinished(() => shutdownFileWorker());
    const directory = mkdtempSync(join(tmpdir(), 'openkit-file-'));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const outcome = post(directory).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    );
    const [settled] = await Promise.all([outcome, shutdownFileWorker()]);
    expect(settled.ok).toBe(false);
    if (settled.ok) return;
    expect(settled.error).toBeInstanceOf(FileWorkerError);
    const error = settled.error as FileWorkerError;
    if (effect === 'possible change') {
      // Owner: file-worker-client failOwnPending worker-loss recovery notice under A-PRT-106.
      expect(error.code).toBe('recovery_required');
      expect(error.message).toBe(CHANGE_LOSS_RECOVERY_NOTICE);
    } else {
      // Owner: file-worker-client failOwnPending interrupted-read error without recovery notice.
      expect(error.code).toBe('io_error');
      expect(error.message).toBe(READ_LOSS_MESSAGE);
      expect(error.message).not.toContain('result of a change');
    }
  }
);
