// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { chmod, stat, writeFile } from 'node:fs/promises';
import { ActorRefSchema, allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { restorePreview, reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { coreDbPath, workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';

// A-VLT-23, A-VLT-30 and A-STO-31. Observe the restore result and the retained Core receipt.
afterEach(async () => {
  await disposeCores();
});

it('confirms only the named restore and keeps the first confirmation across a restart', async () => {
  const { dataRoot, workspaceId, owner, administrator, member, setup } = await seedTeam();
  await placeVaultKey(dataRoot);
  const start = () => startCore({ dataRoot, mode: 'server', identified: true });
  let core = await start();
  const call = (id: string, body: object = {}) =>
    core.call(id, { workspaceId, ...body }, administrator.session);
  const { referenceId } = ok(
    await call('vault.secret-create', { secretKind: 'github-token', material: randomUUID() })
  );
  const grant = () => call('vault.grant-create', { referenceId, injectionPath: 'runtime-env' });
  const { grantId } = ok(await grant());
  const backupId = allocateEntityId('wsbak');
  ok(await call('workspace.backup-capture', { backupId, purpose: 'backup' }));
  const restore = async (generation: number) => {
    await expect
      .poll(
        async () =>
          (await core.call('workspace.archive', { workspaceId }, owner.session)).body?.state,
        { timeout: 30_000 }
      )
      .toBe('archived');
    await core.stop();
    const file = workspaceGenerationPath(
      workspaceLiveDir(dataRoot, workspaceId),
      workspaceId,
      generation
    );
    const { mode } = await stat(file);
    await chmod(file, 0o600);
    await writeFile(file, 'damaged');
    await chmod(file, mode);
    core = await start();
    const selected = await restorePreview(core, { workspaceId, backupId }, administrator.session);
    expect(selected.canRestore).toBe(false);
    expect(selected.kept.damageDigest).toMatch(/^sha256:/);
    const request = await reviewedRestore(
      core,
      workspaceId,
      backupId,
      administrator.session,
      selected.kept.damageDigest
    );
    const id = randomUUID();
    const again = () => core.call('workspace.backup-restore', request, administrator.session, id);
    const report = ok(await again()).outcome.vault;
    expect(report).toBeDefined();
    expect(report.confirmation.warning).toBe(
      `Credential changes after ${report.confirmation.backupStartedAt} are unknown. Check each credential before you give it a permission again.`
    );
    expect(report.confirmation.restoreId).toBeTruthy();
    await core.stop();
    const restored = new Database(
      workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, generation + 1),
      { readonly: true }
    );
    try {
      const ending = restored
        .prepare('SELECT ended_reason,ended_by_json FROM vault_grants WHERE grant_id=?')
        .get(grantId) as { ended_reason: string; ended_by_json: string };
      expect(ending.ended_reason).toBe('restore');
      expect(ActorRefSchema.parse(JSON.parse(ending.ended_by_json))).toEqual({
        kind: 'system',
        id: report.confirmation.restoreId,
        responsibleUserId: null,
      });
    } finally {
      restored.close();
    }
    core = await start();
    expect(ok(await again()).outcome.vault).toEqual(report);
    return report.confirmation.restoreId as string;
  };
  function receipt(id: string) {
    const db = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      return db
        .prepare(
          "SELECT confirmed_at,confirmed_by_json FROM vault_restores WHERE restore_id=? AND workspace_id=? AND kind='workspace'"
        )
        .get(id, workspaceId);
    } finally {
      db.close();
    }
  }
  const confirm = (restoreId: string, caller: typeof owner.session) =>
    core.call('workspace.restore-confirm', { workspaceId, restoreId }, caller);
  const first = await restore(1);
  expect(receipt(first)).toEqual({ confirmed_at: null, confirmed_by_json: null });
  expect((await confirm(first, member.session)).status).toBe(403);
  expect(
    (
      await core.call(
        'workspace.restore-confirm',
        { workspaceId, restoreId: first },
        { authorization: `Bearer ${setup.token}` }
      )
    ).status
  ).toBe(403);
  const confirmed = ok(await confirm(first, owner.session));
  const record = receipt(first);
  expect(record).toMatchObject({
    confirmed_at: confirmed.confirmedAt,
    confirmed_by_json: expect.stringContaining(owner.userId),
  });
  expect(ok(await confirm(first, administrator.session))).toEqual(confirmed);
  expect(ok(await confirm(first, await openOperator(core, administrator)))).toEqual(confirmed);
  expect(receipt(first)).toEqual(record);
  const second = await restore(2);
  expect(second).not.toBe(first);
  ok(await confirm(first, owner.session));
  expect(receipt(second)).toEqual({ confirmed_at: null, confirmed_by_json: null });
  ok(await confirm(second, administrator.session));
  const { items } = ok(await call('vault.grant-list'));
  expect(items).toContainEqual(expect.objectContaining({ grantId, status: 'revoked' }));
  ok(await grant());
  const withdrawn = ok(await call('vault.secret-revoke', { referenceId }));
  expect(withdrawn.backups).toContainEqual(expect.objectContaining({ backupId, kind: 'backup' }));
  expect(
    withdrawn.backups.filter((item: { kind: string }) => item.kind === 'asFound')
  ).toHaveLength(2);
}, 120_000);
