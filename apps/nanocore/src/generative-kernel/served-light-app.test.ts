// openkit-test-platform: posix
import { join } from 'node:path';
import { afterAll, afterEach, expect, it } from 'vitest';
import {
  disposeCores,
  fixtureRoot,
  ok,
  seedTeam,
  startCore,
  stopCaseCores,
} from '../test-support/core-process.js';
import { openOperator } from '../test-support/stored-credentials.js';

afterEach(stopCaseCores);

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

it('A-GEN-22: delegated supply publishes a template and its Workspace owner creates an independent app', async () => {
  const { dataRoot, administrator, workspaceId, owner } = await seedTeam();
  const next = await startCore({ dataRoot, mode: 'server' });
  const operator = await openOperator(next, administrator);
  const { revision } = ok(
    await next.call('catalog.light-app-list', { workspaceId }, owner.session)
  );
  const key = { workspaceId, entryId: 'log' };
  const proposal = {
    ...key,
    expectedRevision: revision,
    selectDefault: true,
    displayName: 'Log',
    definition: {
      format: 'openkit.light-app',
      schemaVersion: 1,
      title: 'Log',
      purpose: 'Track entries.',
      collections: [
        {
          name: 'entries',
          type: 'base',
          description: 'Entries.',
          fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
          indexes: [],
        },
      ],
    },
  };
  expect((await next.call('catalog.light-app-import', proposal, owner.session)).status).toBe(403);
  const published = ok(await next.call('catalog.light-app-import', proposal, operator));
  const instance = ok(await next.call('kernel.apps.instantiate', key, owner.session));
  expect(instance.definitionSource).toEqual({
    entryId: key.entryId,
    digest: published.version.digest,
  });
  const second = ok(await next.call('kernel.apps.instantiate', key, owner.session));
  expect(instance.appId).not.toBe(second.appId);
  expect(await next.stop()).toBe(0);
}, 30000);
