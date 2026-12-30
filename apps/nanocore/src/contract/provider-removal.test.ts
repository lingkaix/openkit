// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import type { ConfigProviderKeyBinding } from '@openkit/app-api-schemas';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  applyStandingConfig,
  type Core,
  copyRoot,
  disposeCores,
  neverInReplies,
  ok,
  readStandingConfig,
  reviewStandingRemoval,
  type StandingConfigHead,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';

type ReviewedProviderHead = StandingConfigHead & {
  readonly providerKeyBinding?: ConfigProviderKeyBinding;
};

let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
}, 120_000);
afterAll(disposeCores);

function providerKey(instanceId: string) {
  return {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'provider',
    instanceId,
  };
}

async function suppliedProvider(instanceId: string) {
  const dataRoot = await copyRoot(team.dataRoot);
  await placeVaultKey(dataRoot);
  const { session } = team.administrator;
  const start = () => startCore({ dataRoot, mode: 'server' });
  const core = await start();
  const key = providerKey(instanceId);
  const head = (await readStandingConfig(core, session, key)) as ReviewedProviderHead;
  if (!head.document) throw new Error(`Expected the supplied ${instanceId} provider.`);
  const providerId = head.document.id as string;
  const secretRef = (head.document.credentialSource as { secretRef: string }).secretRef;
  expect(secretRef).toMatch(/^vault:\/\//);
  const reviewRemoval = async (reviewed: ReviewedProviderHead) => {
    const requestId = randomUUID();
    const expectedReadSet = await reviewStandingRemoval(core, session, key, reviewed);
    return () =>
      core.call(
        'config.apply',
        {
          requestId,
          key,
          expectedReadSet,
          text: null,
          remove: true,
          ...(reviewed.providerKeyBinding
            ? { expectedProviderKey: reviewed.providerKeyBinding }
            : {}),
          reason: `Remove the supplied ${instanceId} provider.`,
        },
        session,
        requestId
      );
  };
  const save = (running: Core) => {
    const apiKey = randomUUID();
    neverInReplies(apiKey, 'provider removal fixture');
    return running.call(
      'vault.provider-api-key-set',
      { providerId, expectedSecretRef: secretRef, apiKey },
      session
    );
  };
  return { core, start, session, key, head, reviewRemoval, save, providerId };
}

// A-STO-43. A supplied reference alone does not mean a key was stored.
it.each([
  ['openrouter', 'openrouter'],
  ['xai', 'xai'],
])(
  'removes the supplied %s provider before the first key save and keeps it absent after restart',
  async (provider, instanceId) => {
    const { core, start, session, key, head, reviewRemoval, save, providerId } =
      await suppliedProvider(instanceId);
    expect(providerId).toBe(provider);
    expect(head.document).not.toBeNull();
    const deletion = await (await reviewRemoval(head))();
    expect(deletion.status, deletion.body?.code).toBe(200);
    expect((await readStandingConfig(core, session, key)).document).toBeNull();
    await core.stop();

    const restarted = await start();
    expect((await readStandingConfig(restarted, session, key)).document).toBeNull();
    const late = await save(restarted);
    expect(late.status).toBe(404);
    expect(late.body.code).toBe('provider_not_found');
    await restarted.stop();
  },
  120_000
);

// A-STO-43, A-VLT-7. A stale removal preserves both the settings and the working key.
// Restoring the same settings after successful removal cannot restore use of the old reference.
it('revokes the saved key only when removing the current provider revision', async () => {
  const { core, start, session, key, reviewRemoval, save } = await suppliedProvider('openrouter');
  expect(ok(await save(core)).configured).toBe(true);
  const beforeRename = (await readStandingConfig(core, session, key)) as ReviewedProviderHead;
  if (!beforeRename.document) throw new Error('Expected the supplied openrouter provider.');
  const updated = { ...beforeRename.document, displayName: 'Updated provider' };
  const removeOriginal = await reviewRemoval(beforeRename);
  const latest = (await applyStandingConfig(
    core,
    session,
    key,
    updated,
    beforeRename,
    'Rename the supplied OpenRouter provider.'
  )) as ReviewedProviderHead;
  expect(latest.currentRevisionId).not.toBe(beforeRename.currentRevisionId);
  const stale = await removeOriginal();
  expect(stale.status).toBe(409);
  expect(stale.body.code).toBe('config_revision_conflict');
  expect((await readStandingConfig(core, session, key)).document).toEqual(updated);
  const route = expect.objectContaining({ providerProfileId: 'openrouter', available: true });
  expect(ok(await core.call('diagnostics.app', {}, session)).gateway.models).toContainEqual(
    expect.objectContaining({ routes: expect.arrayContaining([route]) })
  );

  expect((await (await reviewRemoval(latest))()).status).toBe(200);
  await core.stop();
  const restarted = await start();
  const absent = await readStandingConfig(restarted, session, key);
  expect(absent.document).toBeNull();
  const restoreId = randomUUID();
  const restore = await restarted.call(
    'config.apply',
    {
      requestId: restoreId,
      key,
      expectedReadSet: absent.readSet,
      text: JSON.stringify(updated),
      remove: false,
      reason: 'Restore the removed OpenRouter provider settings.',
    },
    session,
    restoreId
  );
  expect(restore.status).toBe(409);
  expect(restore.body.code).toBe('config_dependency_unavailable');
  const afterRestore = await readStandingConfig(restarted, session, key);
  expect(afterRestore.document).toBeNull();
  expect(afterRestore.currentRevisionId).toBe(absent.currentRevisionId);
  const reuse = await save(restarted);
  expect(reuse.status).toBe(404);
  expect(reuse.body.code).toBe('provider_not_found');
  await restarted.stop();
}, 120_000);
