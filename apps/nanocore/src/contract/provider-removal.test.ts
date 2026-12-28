// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  neverInReplies,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';

let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
}, 120_000);
afterAll(disposeCores);

async function suppliedProvider(id: string) {
  const dataRoot = await copyRoot(team.dataRoot);
  await placeVaultKey(dataRoot);
  const { session } = team.administrator;
  const start = () => startCore({ dataRoot, mode: 'server' });
  const core = await start();
  const { file, content } = ok(await core.call('runtime.file-read', { id }, session));
  const { id: providerId, secretRef } = parse(content);
  expect(secretRef).toMatch(/^vault:\/\//);
  const remove = (expectedRevision: string) =>
    core.call('runtime.file-delete', { id, kind: 'provider', expectedRevision }, session);
  const save = (running: Core) => {
    const apiKey = randomUUID();
    neverInReplies(apiKey, 'provider removal fixture');
    return running.call(
      'vault.provider-api-key-set',
      { providerId, expectedSecretRef: secretRef, apiKey },
      session
    );
  };
  return { core, start, session, file, content, remove, save, providerId };
}

// runtime.file-delete and A-STO-43. A supplied reference alone does not mean a key was stored.
it.each([
  ['openrouter', 'providers/openrouter-default.provider.jsonc'],
  ['xai', 'providers/xai-grok-default.provider.jsonc'],
])(
  'removes the supplied %s provider before the first key save and keeps it absent after restart',
  async (provider, id) => {
    const { core, start, file, remove, save, providerId } = await suppliedProvider(id);
    expect(providerId).toBe(provider);
    const path = join(core.dataRoot, 'config', id);
    expect(existsSync(path)).toBe(true);
    const deletion = await remove(file.revision);
    expect(deletion.status, deletion.body?.code).toBe(204);
    expect(existsSync(path)).toBe(false);
    await core.stop();

    const restarted = await start();
    expect(existsSync(path)).toBe(false);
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
  const id = 'providers/openrouter-default.provider.jsonc';
  const { core, start, session, file, content, remove, save } = await suppliedProvider(id);
  expect(ok(await save(core)).configured).toBe(true);
  const updated = JSON.stringify({ ...parse(content), displayName: 'Updated provider' });
  const latest = ok(
    await core.call(
      'runtime.file-update',
      {
        id,
        kind: 'provider',
        content: updated,
        expectedRevision: file.revision,
      },
      session
    )
  ).file;
  expect(latest.revision).not.toBe(file.revision);
  const stale = await remove(file.revision);
  expect(stale.status).toBe(409);
  expect(stale.body.code).toBe('config_revision_conflict');
  expect(ok(await core.call('runtime.file-read', { id }, session)).content).toBe(updated);
  const route = expect.objectContaining({ providerProfileId: 'openrouter', available: true });
  expect(ok(await core.call('diagnostics.app', {}, session)).gateway.models).toContainEqual(
    expect.objectContaining({ routes: expect.arrayContaining([route]) })
  );

  expect((await remove(latest.revision)).status).toBe(204);
  await core.stop();
  const restarted = await start();
  ok(
    await restarted.call('runtime.file-create', { id, kind: 'provider', content: updated }, session)
  );
  const reuse = await save(restarted);
  expect(reuse.status).toBe(409);
  expect(reuse.body.code).toBe('provider_api_key_reference_removed');
  await restarted.stop();
}, 120_000);
