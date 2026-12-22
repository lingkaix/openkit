// openkit-test-platform: posix
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { disposeCores, fixtureRoot, ok, startCore } from '../test-support/core-process.js';

afterAll(disposeCores);

it('A-GEN-27/29: Core serves Light App records through JSON after a restart', async () => {
  const dataRoot = join(await fixtureRoot(), 'data');
  const first = await startCore({ dataRoot });
  const { id: workspaceId } = ok(await first.call('workspace.create', { name: 'Log' }));
  const { appId } = ok(
    await first.call('kernel.apps.create', {
      workspaceId,
      format: 'openkit.light-app',
      schemaVersion: 1,
      title: 'Log',
      purpose: 'Keep entries.',
      collections: [
        {
          name: 'entries',
          type: 'base',
          description: 'Entries.',
          fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
          indexes: [],
        },
      ],
    })
  );
  const target = { workspaceId, appId, collection: 'entries', schemaRevision: 1 };
  const { id } = ok(
    await first.call('kernel.records.create', { ...target, data: { note: 'Retained.' } })
  );
  expect(await first.stop()).toBe(0);
  const next = await startCore({ dataRoot });
  const saved = ok(await next.call('kernel.records.get', { ...target, recordId: id }));
  expect(saved).toMatchObject({ id, revision: 1, data: { note: 'Retained.' } });
  const { id: other } = ok(await next.call('workspace.create', { name: 'Another' }));
  const foreign = { ...target, workspaceId: other };
  expect.soft((await next.call('kernel.records.list', foreign)).status).toBe(404);
  expect
    .soft((await next.call('kernel.records.get', { ...foreign, recordId: id })).status)
    .toBe(404);
  expect
    .soft((await next.call('kernel.snapshots.list', { workspaceId: other, appId })).status)
    .toBe(404);
  expect(await next.stop()).toBe(0);
}, 30000);
