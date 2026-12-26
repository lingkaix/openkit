// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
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
import { storedBytes } from '../test-support/vault-values.js';
import { workspaceGenerationPath } from './fs-layout.js';
import { oldSecret } from './test-support/legacy-vault.js';

// A-VLT-7, A-VLT-13, A-VLT-15 and A-VLT-16. Start with committed and disputed legacy entries.
let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
const secrets = { interrupted: '', disputed: '', other: '' };

beforeAll(async () => {
  team = await seedTeam();
  const { dataRoot, workspaceId } = team;
  const key = await readFile(await placeVaultKey(dataRoot));
  const db = new Database(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1),
    { fileMustExist: true }
  );
  try {
    for (const name of ['interrupted', 'disputed', 'other'] as const) {
      const second =
        name === 'interrupted' ? 'prepared' : name === 'disputed' ? 'ahead' : undefined;
      secrets[name] = oldSecret(
        db,
        dataRoot,
        key,
        { ownerScope: 'workspace', workspaceId },
        second ? { second } : {}
      ).input.referenceId;
    }
  } finally {
    db.close();
    key.fill(0);
  }
  core = await startCore({ dataRoot: await copyRoot(dataRoot), mode: 'server', identified: true });
}, 120_000);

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
  const items = async () =>
    ok(await call('vault.reference-list', {})).items as {
      referenceId: string;
      currentVersion: number;
      status: string;
    }[];
  const item = async (id: string) => (await items()).find((r) => r.referenceId === id);
  expect(await item(interrupted)).toMatchObject({ status: 'active', currentVersion: 1 });
  ok(await grant(interrupted));
  ok(await ask(interrupted));
  ok(await call('vault.secret-rotate', { referenceId: interrupted, material: 'second value' }));
  expect(await item(interrupted)).toMatchObject({ status: 'active', currentVersion: 2 });
  ok(await grant(interrupted));

  // Nothing proves which value was meant here, so Core uses neither and keeps both files.
  expect((await grant(disputed)).status).toBe(409);
  expect((await ask(disputed)).status).toBe(409);
  expect(await item(disputed)).toMatchObject({ status: 'unbound' });
  ok(await grant(other));
  ok(await ask(other));

  expect(ok(await call('vault.secret-revoke', { referenceId: disputed }))).toMatchObject({
    storedValueErased: true,
  });
  expect((await grant(disputed)).status).toBeGreaterThanOrEqual(400);
  ok(await grant(other));
});

/** Inspect the retained ciphertext of a synthetic Workspace without asking the running Vault for it. */
function storedWorkspaceValues(dataRoot: string, workspaceId: string, generation = 1) {
  const path = workspaceGenerationPath(
    join(dataRoot, 'workspaces', workspaceId),
    workspaceId,
    generation
  );
  if (!existsSync(path)) return new Map<string, Buffer>();
  const db = new Database(path, { readonly: true });
  try {
    const rows = db.prepare('SELECT reference_id,ciphertext FROM vault_material').all() as {
      reference_id: string;
      ciphertext: Buffer;
    }[];
    return new Map(rows.map((row) => [row.reference_id, row.ciphertext]));
  } finally {
    db.close();
  }
}

/** A long read keeps the previous value in the Workspace log until the reader finishes. */
function holdWorkspaceValues(dataRoot: string, workspaceId: string, generation: number) {
  const db = new Database(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, generation),
    { readonly: true }
  );
  db.exec('BEGIN');
  db.prepare('SELECT ciphertext FROM vault_material').all();
  return () => {
    db.close();
  };
}

// A-VLT-2 and A-VLT-7. A live reader keeps the previous snapshot through a withdrawal.
// Acceptance #16 & #17: withdrawing an unbound secret after Workspace restore, and locked-Vault erasure.
it('withdraws restored and locked values and waits for a reader before confirming erasure', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  let core = await startCore({ dataRoot, mode: 'server', identified: true });
  const { administrator, owner } = team;
  const createdWs = ok(
    await core.call('workspace.create', { name: 'Restore + lock check' }, owner.session)
  );
  const workspaceId = (createdWs.workspaceId ?? createdWs.id) as string;

  // A Workspace backup omits encrypted values, including the bytes in free pages.
  const restoreSecret = ok(
    await core.call(
      'vault.secret-create',
      { workspaceId, secretKind: 'api-key', material: `unbound-${randomUUID()}` },
      administrator.session
    )
  ) as { referenceId: string };
  const original = storedWorkspaceValues(dataRoot, workspaceId).get(restoreSecret.referenceId)!;
  expect(original).toBeDefined();
  const backupId = allocateEntityId('wsbak');
  ok(
    await core.call(
      'workspace.backup-capture',
      { workspaceId, backupId, purpose: 'backup' },
      administrator.session
    )
  );
  const { exportId } = ok(
    await core.call('workspace.export', { workspaceId }, administrator.session)
  );
  for (const copyId of [backupId, exportId]) {
    const copy = await storedBytes(core, copyId);
    expect(copy.includes(restoreSecret.referenceId)).toBe(true);
    expect(copy.includes(original)).toBe(false);
    expect(copy.includes(original.toString('base64'))).toBe(false);
  }
  ok(await core.call('workspace.archive', { workspaceId }, administrator.session));
  ok(
    await core.call(
      'workspace.backup-restore',
      { workspaceId, backupId, acknowledgeLostSafety: true },
      administrator.session
    )
  );
  const refsAfterRestore = ok(
    await core.call('vault.reference-list', { workspaceId }, owner.session)
  ).items as { referenceId: string; status: string }[];
  expect(
    refsAfterRestore.find((item) => item.referenceId === restoreSecret.referenceId)?.status
  ).toBe('unbound');
  const revokedUnbound = ok(
    await core.call(
      'vault.secret-revoke',
      { workspaceId, referenceId: restoreSecret.referenceId },
      owner.session
    )
  );
  expect(revokedUnbound).toMatchObject({
    status: 'revoked',
    storedValueErased: true,
  });
  expect((await storedBytes(core)).includes(original)).toBe(false);

  // A locked Vault can remove an encrypted value without opening it.
  const lockedSecret = ok(
    await core.call(
      'vault.secret-create',
      { workspaceId, secretKind: 'api-key', material: `locked-${randomUUID()}` },
      administrator.session
    )
  ) as { referenceId: string };
  const bytes = storedWorkspaceValues(dataRoot, workspaceId, 2).get(lockedSecret.referenceId)!;
  expect(bytes).toBeDefined();
  ok(await core.call('vault.lock', {}, administrator.session));
  const revokedLocked = ok(
    await core.call(
      'vault.secret-revoke',
      { workspaceId, referenceId: lockedSecret.referenceId },
      administrator.session
    )
  );
  expect(revokedLocked).toMatchObject({
    status: 'revoked',
    storedValueErased: true,
  });
  expect((await storedBytes(core)).includes(bytes)).toBe(false);
  ok(await core.call('vault.unlock', {}, administrator.session));

  // Another reader may still have the old snapshot even when new reads cannot see it.
  const protectedSecret = ok(
    await core.call(
      'vault.secret-create',
      { workspaceId, secretKind: 'api-key', material: `unremovable-${randomUUID()}` },
      administrator.session
    )
  ) as { referenceId: string };
  const previous = storedWorkspaceValues(dataRoot, workspaceId, 2).get(
    protectedSecret.referenceId
  )!;
  expect(previous).toBeDefined();
  const release = holdWorkspaceValues(dataRoot, workspaceId, 2);
  const withdraw = async () =>
    ok(
      await core.call(
        'vault.secret-revoke',
        { workspaceId, referenceId: protectedSecret.referenceId },
        administrator.session
      )
    );
  try {
    expect(await withdraw()).toMatchObject({ status: 'revoked', storedValueErased: false });
    expect((await storedBytes(core)).includes(previous)).toBe(true);
    await core.kill();
  } finally {
    release();
  }
  core = await startCore({ dataRoot, mode: 'server', identified: true });
  expect(await withdraw()).toMatchObject({ status: 'revoked', storedValueErased: true });
  expect((await storedBytes(core)).includes(previous)).toBe(false);
}, 120_000);
