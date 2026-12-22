import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { fileWorkerWriteAtomic, shutdownFileWorker } from './file-worker-client.js';

it('reports a file change as not known when its worker ends before the result (A-PRT-106)', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'openkit-file-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const change = fileWorkerWriteAtomic(join(directory, 'note'), 'words');
  await Promise.all([
    expect(change).rejects.toMatchObject({ code: 'recovery_required' }),
    shutdownFileWorker(),
  ]);
});
