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

/*
 * A deployment whose files and metadata disagree about two secrets. `interrupted` died while it was
 * replaced: the new version is there, and nothing names it. `disputed` is as v0.2.0-rc.4 could leave
 * it: its files name a version that Core never stored. The anchors are A-VLT-7, A-VLT-13, A-VLT-15 and
 * A-VLT-16 in docs/core/vault.md. Which of the two decides, and what settles them, is in
 * docs/decisions/20261224-vault_commit_decides.md.
 */
let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
let dataRoot: string;
const secrets = { interrupted: '', disputed: '', other: '' };

const place = (referenceId: string) => join('server', 'vault', 'entries', referenceId);
const versions = async (referenceId: string) =>
  (await readdir(join(dataRoot, place(referenceId))))
    .filter((name) => name.endsWith('.enc'))
    .sort();

beforeAll(async () => {
  team = await seedTeam();
  await placeVaultKey(team.dataRoot);
  const { workspaceId, administrator } = team;
  const before = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  for (const name of ['interrupted', 'disputed', 'other'] as const) {
    const secret = { workspaceId, secretKind: 'github-token', material: `first of ${name}` };
    const created = ok(await before.call('vault.secret-create', secret, administrator.session));
    secrets[name] = created.referenceId;
  }
  await before.stop();

  dataRoot = await copyRoot(team.dataRoot);
  const later = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  const files = { interrupted: ['2.enc'], disputed: ['2.enc', 'state.json'] };
  for (const name of ['interrupted', 'disputed'] as const) {
    const rotate = { workspaceId, referenceId: secrets[name], material: `second of ${name}` };
    ok(await later.call('vault.secret-rotate', rotate, administrator.session));
  }
  await later.stop();
  for (const name of ['interrupted', 'disputed'] as const)
    for (const file of files[name]) {
      const path = join(place(secrets[name]), file);
      await copyFile(join(team.dataRoot, path), join(dataRoot, path));
    }
  core = await startCore({ dataRoot, mode: 'server', identified: true });
});

afterAll(disposeCores);

it('an interrupted replacement changes nothing, and files ahead of Core close only their own secret', async () => {
  const { workspaceId, administrator, owner } = team;
  const { interrupted, disputed, other } = secrets;
  const call = (operation: string, input: object) =>
    core.call(operation, { workspaceId, ...input }, administrator.session);
  const grant = (referenceId: string) =>
    call('vault.grant-create', { referenceId, injectionPath: 'runtime-env' });
  const thread = { workspaceId, name: 'Asks for a grant', visibility: 'workspace' };
  const { id: threadId } = ok(await core.call('thread.create', thread, owner.session));
  const terms = { ownerScope: 'workspace', lifetime: 'workspace', injectionPath: 'gateway-only' };
  const ask = (referenceId: string) => {
    const requestId = randomUUID();
    const input = { workspaceId, threadId, requestId, terms: { ...terms, referenceId } };
    return core.call('vault.grant-request', input, owner.session, requestId);
  };

  // Core never stored version 2, so it discards what was prepared, and the first value works.
  expect(await versions(interrupted)).toEqual(['1.enc']);
  ok(await grant(interrupted));
  ok(await ask(interrupted));
  ok(await call('vault.secret-rotate', { referenceId: interrupted, material: 'second value' }));
  expect(await versions(interrupted)).toContain('2.enc');
  ok(await grant(interrupted));

  // Nothing proves which value was meant here, so Core uses neither and keeps both files.
  expect((await grant(disputed)).status).toBe(409);
  expect((await ask(disputed)).status).toBe(409);
  expect(await versions(disputed)).toContain('2.enc');
  ok(await grant(other));
  ok(await ask(other));

  ok(await call('vault.secret-revoke', { referenceId: disputed }));
  expect(await versions(disputed)).toEqual([]);
  expect((await grant(disputed)).status).toBeGreaterThanOrEqual(400);
  ok(await grant(other));
});
