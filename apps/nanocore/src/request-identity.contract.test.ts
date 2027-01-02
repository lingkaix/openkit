// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';
import { disposeCores, ok, seedTeam, startCore } from './test-support/core-process.js';

afterAll(disposeCores);

it('A-PRT-101: refuses a request identity that is no UUID before any owner sees it', async () => {
  const { dataRoot, workspaceId, owner } = await seedTeam();
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const read = async () => ({
    workspaces: ok(await core.call('workspace.list', {}, owner.session)),
    threads: ok(await core.call('thread.list', { workspaceId }, owner.session)),
  });
  const before = await read();
  for (const [operation, input] of [
    [
      'thread.create',
      { workspaceId, name: 'Never made', visibility: 'workspace', requestId: randomUUID() },
    ],
    ['workspace.archive', { workspaceId }],
  ] as const) {
    const refused = await core.call(operation, input, owner.session, 'not-a-uuid');
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ code: 'invalid_request' });
  }
  expect(await read()).toEqual(before);
});
