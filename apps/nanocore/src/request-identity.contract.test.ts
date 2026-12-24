// openkit-test-platform: posix
import { afterAll, afterEach, expect, it } from 'vitest';
import {
  disposeCores,
  ok,
  seedTeam,
  startCore,
  stopCaseCores,
} from './test-support/core-process.js';

afterEach(stopCaseCores);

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
