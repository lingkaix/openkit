// openkit-test-platform: posix
import { afterAll, afterEach, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  seedTeam,
  startCore,
  stopCaseCores,
} from '../test-support/core-process.js';
import { writeLightApp } from '../test-support/workspace-content.js';

afterEach(stopCaseCores);

afterAll(disposeCores);

it('A-STO-57: restoring a Workspace returns the captured Light App rows, not later changes', async () => {
  const { owner, administrator, workspaceId, dataRoot } = await seedTeam();
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  async function call(...args: Parameters<Core['call']>) {
    const until = Date.now() + 30000;
    for (;;) {
      const reply = await core.call(...args);
      if (
        !['capacity-exceeded', 'workspace_frozen'].includes(reply.body?.code) ||
        Date.now() >= until
      )
        return reply;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  const { operation, input } = await writeLightApp({ ...core, call }, workspaceId, owner);
  const before = ok(await call(operation, input, owner.session));
  expect(before.items).toHaveLength(1);
  const backup = { workspaceId, backupId: 'wsbak_01a29bf6-0000-7000-8000-000000000009' };
  expect(
    ok(
      await call(
        'workspace.backup-capture',
        { ...backup, purpose: 'backup' },
        administrator.session
      )
    ).disposition
  ).toBe('sealed');
  ok(
    await call(
      'kernel.records.create',
      { ...input, data: { note: 'After capture' } },
      owner.session
    )
  );
  expect(ok(await call(operation, input, owner.session)).items).toHaveLength(2);
  ok(await call('workspace.archive', { workspaceId }, owner.session));
  expect(
    ok(
      await call(
        'workspace.backup-restore',
        { ...backup, acknowledgeLostSafety: true },
        administrator.session
      )
    ).disposition
  ).toBe('restored');
  expect(ok(await call(operation, input, owner.session))).toEqual(before);
});
