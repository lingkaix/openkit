// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';
import { disposeCores, ok, seedTeam, startCore } from './test-support/core-process.js';

afterAll(disposeCores);

it('W4/W5 and W6 require public request identity and replay only for the current authority', async () => {
  const { dataRoot, workspaceId, owner, member } = await seedTeam();
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  for (const operation of ['workspace.archive', 'workspace.unarchive']) {
    const reply = await core.request(
      `/api/app/operations/${operation}`,
      { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaceId }) },
      owner.session
    );
    expect(reply.status).toBe(400);
    expect(reply.body.code).toBe('invalid_request');
  }
  const archive = randomUUID();
  const unarchive = randomUUID();
  expect(
    ok(await core.call('workspace.archive', { workspaceId }, owner.session, archive))
  ).toMatchObject({ workspaceId, state: 'archived' });
  expect(
    ok(await core.call('workspace.unarchive', { workspaceId }, owner.session, unarchive))
  ).toMatchObject({ workspaceId, state: 'active' });
  await core.kill();
  const next = await startCore({ dataRoot, mode: 'server', identified: true });
  expect(
    (await next.call('workspace.archive', { workspaceId }, member.session, archive)).status
  ).toBe(403);
  expect(
    ok(await next.call('workspace.archive', { workspaceId }, owner.session, archive))
  ).toMatchObject({ workspaceId, state: 'active' });
  expect(
    (
      await next.call(
        'workspace.archive',
        { workspaceId, deleteAfter: true },
        owner.session,
        archive
      )
    ).status
  ).toBe(409);
  expect(ok(await next.call('workspace.archive', { workspaceId }, owner.session)).state).toBe(
    'archived'
  );
  expect(
    ok(await next.call('workspace.unarchive', { workspaceId }, owner.session, unarchive))
  ).toMatchObject({ workspaceId, state: 'archived' });
}, 60000);
