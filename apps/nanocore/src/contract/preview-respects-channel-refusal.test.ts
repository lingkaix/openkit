// openkit-test-platform: posix
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, expect, it } from 'vitest';
import { restorePreview } from '../test-support/confirmed-workspace-restore.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';

afterAll(disposeCores);

it.each(['on', 'off'] as const)(
  'A-STO-124: a Workspace preview explains when Channels can remain allowed, with the current setting %s',
  async (channels) => {
    const { dataRoot, workspaceId, administrator, owner } = await seedTeam();
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    const target = { workspaceId, backupId: allocateEntityId('wsbak') };
    const admin = administrator.session;
    try {
      ok(await core.call('workspace.backup-capture', { ...target, purpose: 'backup' }, admin));
      if (channels === 'off') {
        ok(await core.call('workspace.update', { workspaceId, channels }, owner.session));
      }
      ok(await core.call('workspace.archive', { workspaceId }, owner.session));
      const preview = await restorePreview(core, target, admin);
      expect(preview.resets.channelRefusal.status).toBe('unknown');
      expect(preview.presentation.notKnown).toContain('Channels can remain allowed');
      expect(preview.presentation.notKnown).toContain('unfinished request to refuse Channels');
      expect(preview.presentation.notKnown).toContain(
        'missing or unreadable current settings or history'
      );
      expect(preview.presentation.notKnown).not.toContain('Channels stay blocked');
      ok(
        await core.call(
          'workspace.backup-restore',
          { ...target, confirmedChoice: preview.canonicalChoice },
          admin
        )
      );
      const restored = ok(await core.call('workspace.read', { workspaceId }, owner.session));
      expect(restored.channels ?? 'on').toBe(channels);
    } finally {
      await core.stop();
    }
  }
);
