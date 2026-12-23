// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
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

/** A deployment that died while it replaced one secret: the new version is there, nothing names it. */
let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
let dataRoot: string;
let disputed: string;
let other: string;

const versionsOf = async (root: string, referenceId: string) =>
  (await readdir(join(root, 'server', 'vault', 'entries', referenceId))).filter((name) =>
    name.endsWith('.enc')
  );

beforeAll(async () => {
  team = await seedTeam();
  await placeVaultKey(team.dataRoot);
  const { workspaceId, administrator } = team;
  const before = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  const create = async (material: string) =>
    ok(
      await before.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'github-token', material },
        administrator.session
      )
    ).referenceId;
  disputed = await create('first value');
  other = await create('value of another secret');
  await before.stop();

  dataRoot = await copyRoot(team.dataRoot);
  const later = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  const rotate = { workspaceId, referenceId: disputed, material: 'second value' };
  ok(await later.call('vault.secret-rotate', rotate, administrator.session));
  await later.stop();
  const version = join('server', 'vault', 'entries', disputed, '2.enc');
  await copyFile(join(team.dataRoot, version), join(dataRoot, version));
  core = await startCore({ dataRoot, mode: 'server', identified: true });
});

afterAll(disposeCores);

it('an interrupted replacement closes its secret and no other, until a person revokes it', async () => {
  // A-VLT-13, A-VLT-16
  const { workspaceId, administrator, owner } = team;
  const call = (operation: string, input: object) =>
    core.call(operation, { workspaceId, ...input }, administrator.session);
  const grant = (referenceId: string) =>
    call('vault.grant-create', { referenceId, injectionPath: 'runtime-env' });

  expect((await grant(disputed)).status).toBeGreaterThanOrEqual(400);
  const replace = { referenceId: disputed, material: 'third value' };
  expect((await call('vault.secret-rotate', replace)).status).toBeGreaterThanOrEqual(400);
  expect((await versionsOf(dataRoot, disputed)).sort()).toEqual(['1.enc', '2.enc']);
  ok(await grant(other));
  const thread = { workspaceId, name: 'Asks for a grant', visibility: 'workspace' };
  const { id: threadId } = ok(await core.call('thread.create', thread, owner.session));
  const terms = { ownerScope: 'workspace', lifetime: 'workspace', injectionPath: 'gateway-only' };
  const ask = (referenceId: string) => {
    const requestId = randomUUID();
    const input = { workspaceId, threadId, requestId, terms: { ...terms, referenceId } };
    return core.call('vault.grant-request', input, owner.session, requestId);
  };
  expect((await ask(disputed)).status).toBeGreaterThanOrEqual(400);
  ok(await ask(other));

  ok(await call('vault.secret-revoke', { referenceId: disputed }));
  expect(await versionsOf(dataRoot, disputed)).toEqual([]);
  expect((await grant(disputed)).status).toBeGreaterThanOrEqual(400);
  ok(await grant(other));
});
