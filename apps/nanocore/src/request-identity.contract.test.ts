// openkit-test-platform: posix
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { fileWorkerWriteAtomic, shutdownFileWorker } from './storage/file-worker-client.js';
import { disposeCores, ok, seedTeam, startCore } from './test-support/core-process.js';

afterAll(disposeCores);

it('A-PRT-101: refuses a request identity that is no UUID before any owner sees it', async () => {
  const { dataRoot, workspaceId, owner } = await seedTeam();
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const read = async () => ok(await core.call('workspace.list', {}, owner.session));
  const before = await read();
  for (const [operation, input] of [
    ['thread.create', { workspaceId, title: 'Never made' }],
    ['workspace.archive', { workspaceId }],
  ] as const) {
    const refused = await core.call(operation, input, owner.session, 'not-a-uuid');
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ code: 'invalid_request' });
  }
  expect(await read()).toEqual(before);
});

it('A-PRT-106: reports a file change as not known when its worker ends before the result', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'openkit-file-')), 'note');
  const change = fileWorkerWriteAtomic(path, 'words');
  await Promise.all([
    expect(change).rejects.toMatchObject({ code: 'recovery_required' }),
    shutdownFileWorker(),
  ]);
});
