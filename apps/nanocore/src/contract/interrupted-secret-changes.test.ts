// openkit-test-platform: posix
import { copyFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';

/** A deployment that died while it replaced a secret: the new version is there, and nothing names it. */
let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
let dataRoot: string;
let referenceId: string;

const versions = async (root: string) =>
  (await readdir(join(root, 'server', 'vault', 'entries', referenceId))).filter((name) =>
    name.endsWith('.enc')
  );

beforeAll(async () => {
  team = await seedTeam();
  await placeVaultKey(team.dataRoot);
  const { workspaceId, administrator } = team;
  const before = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  const secret = { workspaceId, secretKind: 'github-token', material: 'first value' };
  ({ referenceId } = ok(await before.call('vault.secret-create', secret, administrator.session)));
  await before.stop();

  dataRoot = await copyRoot(team.dataRoot);
  const later = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  const rotate = { workspaceId, referenceId, material: 'second value' };
  ok(await later.call('vault.secret-rotate', rotate, administrator.session));
  await later.stop();
  const version = join('server', 'vault', 'entries', referenceId, '2.enc');
  await copyFile(join(team.dataRoot, version), join(dataRoot, version));
  core = await startCore({ dataRoot, mode: 'server', identified: true });
});

afterAll(disposeCores);

it('an interrupted replacement changes nothing, and the same replacement can follow', async () => {
  // A-VLT-7, A-VLT-13, A-VLT-16
  const { workspaceId, administrator } = team;
  const call = (operation: string, input: object) =>
    core.call(operation, { workspaceId, ...input }, administrator.session);
  const grant = () => call('vault.grant-create', { referenceId, injectionPath: 'runtime-env' });
  const version = async () =>
    ok(await call('vault.reference-list', {})).items.find(
      (item: { readonly referenceId: string }) => item.referenceId === referenceId
    )?.currentVersion;

  // Core did not store the new version, so it discards what was prepared, and the first value works.
  expect(await versions(dataRoot)).toEqual(['1.enc']);
  expect(await version()).toBe(1);
  ok(await grant());
  ok(await call('vault.secret-rotate', { referenceId, material: 'second value' }));
  expect(await versions(dataRoot)).toContain('2.enc');
  expect(await version()).toBe(2);
  ok(await grant());

  ok(await call('vault.secret-revoke', { referenceId }));
  expect(await versions(dataRoot)).toEqual([]);
  expect((await grant()).status).toBeGreaterThanOrEqual(400);
});
