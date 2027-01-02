import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { membershipCopy } from '../auth/membership-copy.js';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import { initializeConfigRevisionInTx } from '../config/config-spine-sql.js';
import { workspaceSettingsKey } from '../config/workspace-config-lookup.js';
import { fixtureMaterial, installWorkspaceMoveCopy } from '../test-support/vault-values.js';
import type { WorkerHolderPlace } from '../vault/program-place.js';
import { vaultCopy } from '../vault/vault-copy.js';
import { makeVaultHistoryInert } from '../vault/vault-portable.js';
import { keepCurrentVault } from '../vault/vault-restore-merge.js';
import {
  createVaultGrantOffMain,
  createVaultReferenceOffMain,
  readVaultItem,
  rebindWorkspaceVaultReferenceOffMain,
  revokeVaultReferenceOffMain,
} from '../vault/vault-storage.js';
import { invalidateVaultValue, writeVaultValue } from '../vault/vault-value-rows.js';
import { workspaceBackupDir } from '../workspace/workspace-backup-bundle.js';
import { copyWorkspaceTree, publishWorkspaceBackup } from '../workspace/workspace-backup-files.js';
import { provesDamage } from '../workspace/workspace-damage.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import { controlStoreFor } from './control-store.js';
import { ControlStoreBusyError } from './control-store-config.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { userDbPath } from './fs-layout.js';
import {
  finishRestoredWorkspaceGeneration,
  readWorkspaceCopyDatabase,
  snapshotSqliteToPortableCopy,
  withReadOnlyTxInWorker,
} from './migrate.js';
import {
  addUserDatabase,
  createStorageFixture,
  type StorageFixture,
} from './test-support/storage-fixture.js';
import { findUnreadableRecords, restoreWorkspaceRecords, WorkspaceCopy } from './workspace-copy.js';

// A-VLT-23, A-VLT-30, A-STO-31. Inspect the private copy after the owner commits it.
const actor = { kind: 'user', id: allocateEntityId('usr') } as const;
const now = '2026-12-26T12:00:00.000Z';
const requestId = randomUUID();
const workerPlace: WorkerHolderPlace = {
  kind: 'worker',
  hostId: 'host-primary',
  receiptStoreId: 'a'.repeat(64),
  physicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000001',
  sandboxIncarnationId: 'sbx_00000000-0000-7000-8000-000000000001',
};
let fixture: StorageFixture;
beforeEach(() => {
  fixture = createStorageFixture([actor.id]);
});
afterEach(async () => {
  await fixture.close();
});

async function item(limits: Partial<Parameters<typeof createVaultReferenceOffMain>[1]> = {}) {
  const { dataRoot, workspaceId } = fixture;
  const referenceId = allocateEntityId('vault');
  const grantId = allocateEntityId('grant');
  const owner = { ownerScope: 'workspace', workspaceId } as const;
  await createVaultReferenceOffMain(dataRoot, {
    ...owner,
    actor,
    referenceId,
    displayName: 'Example',
    secretKind: 'api-key',
    sealed: fixtureMaterial(owner, referenceId, 1),
    ...limits,
  });
  await createVaultGrantOffMain(dataRoot, {
    ...owner,
    grantId,
    vaultReferenceId: referenceId,
    allowedInjectionPaths: ['gateway-only'],
    lifetime: 'workspace',
    subjectSummary: 'Example',
  });
  const bytes = fixture.workspace
    .prepare('SELECT ciphertext FROM vault_material WHERE reference_id=?')
    .pluck()
    .get(referenceId) as Buffer;
  return { referenceId, grantId, owner, bytes };
}
function use(referenceId: string) {
  const id = allocateEntityId('vu');
  fixture.workspace
    .prepare(`INSERT INTO vault_use_records
    (use_id, owner_scope, workspace_id, vault_reference_id, material_version, resolving_path, outcome, used_at, holder_kind, holder_place_json, stop_requested_at)
    VALUES (?, 'workspace', ?, ?, 1, 'grant', 'succeeded', ?, 'worker', ?, ?)`)
    .run(id, fixture.workspaceId, referenceId, now, JSON.stringify(workerPlace), now);
  return id;
}

function capture() {
  const target = join(fixture.dataRoot, 'restored.sqlite');
  snapshotSqliteToPortableCopy(fixture.workspace.name, `${target}.creating`);
  return target;
}
function restore(target: string, readable = true) {
  withReadOnlyTxInWorker(fixture.workspace.name, (tx) =>
    finishRestoredWorkspaceGeneration(target, (write) =>
      restoreWorkspaceRecords(vaultCopy, write, {
        workspaceId: fixture.workspaceId,
        root: fixture.dataRoot,
        files: new Set(),
        replaced: {
          tx,
          root: fixture.dataRoot,
          isReadable: (name) => readable && name === 'Vault history',
        },
        liveRoot: fixture.dataRoot,
        channelsBlocked: false,
        targetGeneration: '2', // The private target succeeds the fixture's generation 1.
        ownerUserId: actor.id,
        now,
        restoredBy: { userId: actor.id, requestId },
        interruptedTurnIds: [],
      })
    )
  );
  return new Database(target, { readonly: true });
}

// A-VLT-14, A-VLT-23, A-VLT-30. A retained login has no live exchange in these copies.
async function retainedLogin() {
  const owner = { ownerScope: 'workspace', workspaceId: fixture.workspaceId } as const;
  const referenceId = allocateEntityId('vault');
  const sealed = fixtureMaterial(owner, referenceId, 1);
  const started = '2026-12-26T09:00:00.000Z';
  await createVaultReferenceOffMain(fixture.dataRoot, {
    ...owner,
    actor,
    referenceId,
    displayName: 'Saved login',
    secretKind: 'mcp-credential',
    sealed,
    now: () => started,
  });
  const session = {
    verifiedAccount: 'account',
    expiresAt: '2026-12-27T09:00:00.000Z',
    invalidatedAt: null,
    login: {
      loginVersion: 1,
      loginStartedAt: started,
      fields: [{ id: 'value', required: true, expiresAt: '2026-12-26T15:00:00.000Z' }],
    },
  };
  controlStoreFor(fixture.workspace).write((tx) =>
    writeVaultValue(tx, referenceId, 1, sealed, started, session)
  );
  return { owner, referenceId, session };
}

it('clears login fields and material only in the portable copy', async () => {
  const { owner, referenceId, session } = await retainedLogin();
  const { dataRoot, workspace } = fixture;
  expect((await readVaultItem(dataRoot, owner, referenceId))?.session).toEqual(session);
  const file = join(dataRoot, 'portable.sqlite');
  snapshotSqliteToPortableCopy(workspace.name, file, { scrubVault: makeVaultHistoryInert });
  const db = new Database(file, { readonly: true });
  try {
    expect(db.prepare('SELECT 1 FROM vault_session_fields').get()).toBeUndefined();
    expect(db.prepare('SELECT 1 FROM vault_material').get()).toBeUndefined();
  } finally {
    db.close();
  }
  expect((await readVaultItem(dataRoot, owner, referenceId))?.session).toEqual(session);
});

// The full copy check reads the initial settings of the Workspace as well as the Vault.
function initializeCopiedSettings() {
  const { workspaceId, workspace } = fixture;
  const key = workspaceSettingsKey(workspaceId);
  controlStoreFor(workspace).write((tx) =>
    initializeConfigRevisionInTx(tx, workspaceSettingsKindDescriptor, {
      key,
      document: workspaceSettingsKindDescriptor.parseDocument({ schemaVersion: 2 }, key).document,
      origin: 'shipped-defaults',
      publishedAt: now,
      targetGeneration: '1',
      auditEventId: allocateEntityId('aud'),
    })
  );
}

it.each(['missing field', 'different field', 'different version'] as const)(
  'marks Vault history unreadable for a %s in the stored login',
  async (damage) => {
    const { referenceId } = await retainedLogin();
    const { workspace, workspaceId, dataRoot } = fixture;
    initializeCopiedSettings();
    const unreadable = () =>
      readWorkspaceCopyDatabase(workspace.name, (tx) =>
        findUnreadableRecords(
          WORKSPACE_RECORDS,
          new WorkspaceCopy(workspaceId, dataRoot, new Set(), tx)
        )
      );
    expect(await unreadable()).toEqual([]);
    if (damage === 'missing field') {
      workspace.prepare('DELETE FROM vault_session_fields WHERE reference_id=?').run(referenceId); // write-time-exception: damage a retained login by losing its required field
    } else if (damage === 'different field') {
      workspace
        .prepare("UPDATE vault_session_fields SET field_id='other' WHERE reference_id=?")
        .run(referenceId); // write-time-exception: the Vault writer refuses undeclared fields even at the same count
    } else {
      workspace
        .prepare('UPDATE vault_session_fields SET material_version=2 WHERE reference_id=?')
        .run(referenceId); // write-time-exception: the owner cannot attach deadlines from another version
    }
    expect((await unreadable()).map((failure) => failure.records)).toEqual(['Vault history']);
  }
);

it.each(['missing item', 'different selected version'] as const)(
  'refuses orphaned login fields on whole restore with no predecessor and a %s',
  async (damage) => {
    const { referenceId } = await retainedLogin();
    const { workspace } = fixture;
    if (damage === 'missing item') {
      workspace.prepare('DELETE FROM vault_references WHERE reference_id=?').run(referenceId); // write-time-exception: simulate a lost item while material and field still match
    } else {
      workspace
        .prepare('UPDATE vault_references SET current_version=2 WHERE reference_id=?')
        .run(referenceId); // write-time-exception: the item cannot select a newer version without replacing the material
    }
    const target = capture();
    expect(() =>
      finishRestoredWorkspaceGeneration(target, (write) =>
        write((tx) => keepCurrentVault(tx, null, { now, restoreId: requestId }))
      )
    ).toThrow(/Vault.*(?:material|version)/i);
    expect(existsSync(target)).toBe(false);
  }
);

it('refuses a different deadline for the same selected login during Workspace restore', async () => {
  const { referenceId } = await retainedLogin();
  const target = capture();
  fixture.workspace
    .prepare('UPDATE vault_session_fields SET expires_at=NULL WHERE reference_id=?')
    .run(referenceId); // write-time-exception: the owner cannot remove a proved deadline at the same version
  expect(() => restore(target)).toThrow(/inconsistent vault session/i);
  expect(existsSync(target)).toBe(false);
});

it.each(['backup', 'current'] as const)(
  'preserves the earlier rejection from the %s on equal-version Workspace restore',
  async (earlier) => {
    const { referenceId, session } = await retainedLogin();
    const target = capture();
    const first = '2026-12-26T10:00:00.000Z';
    const later = '2026-12-26T11:00:00.000Z';
    const end = (db: Database.Database, at: string) =>
      controlStoreFor(db).write((tx) => invalidateVaultValue(tx, referenceId, 1, at));
    const backup = new Database(`${target}.creating`, { fileMustExist: true });
    try {
      expect(end(backup, earlier === 'backup' ? first : later)).toBe(true);
    } finally {
      backup.close();
    }
    expect(end(fixture.workspace, earlier === 'current' ? first : later)).toBe(true);
    const db = restore(target);
    try {
      expect(
        db
          .prepare(
            'SELECT session_invalidated_at, login_started_at FROM vault_material WHERE reference_id=?'
          )
          .get(referenceId)
      ).toEqual({ session_invalidated_at: first, login_started_at: session.login.loginStartedAt });
      expect(
        db
          .prepare('SELECT expires_at FROM vault_session_fields WHERE reference_id=?')
          .pluck()
          .get(referenceId)
      ).toBe(session.login.fields[0]!.expiresAt);
    } finally {
      db.close();
    }
  }
);

it('keeps use history outside the Workspace without a holder location or a stop request', async () => {
  const live = await item();
  const ended = await item();
  await revokeVaultReferenceOffMain(fixture.dataRoot, {
    actor,
    now,
    owner: ended.owner,
    referenceId: ended.referenceId,
  });
  const id = use(live.referenceId);
  const file = join(fixture.dataRoot, 'portable.sqlite');
  snapshotSqliteToPortableCopy(fixture.workspace.name, file, { scrubVault: makeVaultHistoryInert });
  expect(readFileSync(file).includes(live.bytes)).toBe(false);
  const db = new Database(file, { readonly: true });
  try {
    expect(
      db
        .prepare(
          'SELECT status,current_version,backend_locator FROM vault_references WHERE reference_id=?'
        )
        .get(live.referenceId)
    ).toEqual({ status: 'unbound', current_version: 0, backend_locator: null });
    expect(
      db
        .prepare('SELECT status FROM vault_references WHERE reference_id=?')
        .pluck()
        .get(ended.referenceId)
    ).toBe('revoked');
    expect(
      db.prepare('SELECT issuance,status FROM vault_grants WHERE grant_id=?').get(live.grantId)
    ).toEqual({ issuance: 'imported-history', status: 'revoked' });
    expect(
      db
        .prepare(
          'SELECT holder_place_json,stop_requested_at,holder_end_proof FROM vault_use_records WHERE use_id=?'
        )
        .get(id)
    ).toEqual({
      holder_place_json: null,
      stop_requested_at: null,
      holder_end_proof: 'not-followed',
    });
  } finally {
    db.close();
  }
});

it('copies the description and limits into a fresh item and leaves the old grants alone', async () => {
  const { dataRoot, workspace, workspaceId } = fixture;
  const source = await item({
    workersMayHold: false,
    peopleMaySee: true,
    expiresAt: '2099-01-01T00:00:00.000Z',
    destinations: ['https://example.org'],
    fields: [{ id: 'example', type: 'concealed' }],
  });
  const file = workspace.name;
  workspace.close();
  fixture.core.close();
  await shutdownCoreStorageClient(dataRoot);
  installWorkspaceMoveCopy(dataRoot, workspaceId);
  const fresh = allocateEntityId('vault');
  const inspect = () =>
    readWorkspaceCopyDatabase(file, async (tx) => {
      const item = (id: string) =>
        tx.get('SELECT * FROM vault_references WHERE reference_id=?', id);
      return {
        original: item(source.referenceId),
        created: item(fresh),
        grants: tx.all('SELECT * FROM vault_grants'),
      };
    });
  const before = await inspect();
  expect(before.original).toMatchObject({ status: 'unbound', current_version: 0 });
  expect(before.grants).toEqual([
    expect.objectContaining({ status: 'revoked', issuance: 'imported-history' }),
  ]);
  const record = await rebindWorkspaceVaultReferenceOffMain(dataRoot, {
    actor,
    sourceReferenceId: source.referenceId,
    referenceId: fresh,
    workspaceId,
    currentVersion: 1,
    sealed: fixtureMaterial(source.owner, fresh, 1),
  });
  expect(record.referenceId).toBe(fresh);
  const after = await inspect();
  expect(after.original).toEqual(before.original);
  expect(after.grants).toEqual(before.grants);
  expect(after.created).toMatchObject({
    status: 'active',
    display_name: 'Example',
    secret_kind: 'api-key',
    current_version: 1,
    workers_may_hold: 0,
    people_may_see: 1,
    expires_at: '2099-01-01T00:00:00.000Z',
    destinations_json: '["https://example.org"]',
    fields_json: '[{"id":"example","type":"concealed"}]',
  });
});

it('keeps a withdrawal, a later item and each grant ending when only the Vault is readable', async () => {
  const ended = await item();
  const target = capture();
  const live = await item();
  await revokeVaultReferenceOffMain(fixture.dataRoot, {
    actor,
    owner: ended.owner,
    referenceId: ended.referenceId,
    now,
  });
  fixture.workspace.exec("UPDATE workspace_members SET joined_at=''");
  const failures = await readWorkspaceCopyDatabase(fixture.workspace.name, (tx) =>
    findUnreadableRecords(
      [...membershipCopy, ...vaultCopy],
      new WorkspaceCopy(fixture.workspaceId, fixture.dataRoot, new Set(), tx)
    )
  );
  const failed = failures.map((error) => error.records);
  expect(failed).toContain('members and invitations');
  expect(failed).not.toContain('Vault history');
  const db = restore(target, !failed.includes('Vault history'));
  try {
    expect(readFileSync(target).includes(ended.bytes)).toBe(false);
    expect(readFileSync(target).includes(live.bytes)).toBe(true);
    expect(
      db
        .prepare('SELECT status,ended_reason FROM vault_references WHERE reference_id=?')
        .get(ended.referenceId)
    ).toEqual({ status: 'revoked', ended_reason: 'withdrawn' });
    const grants = db.prepare(
      'SELECT status,ended_at,ended_by_json,ended_reason,subject_summary FROM vault_grants WHERE grant_id=?'
    );
    expect(grants.get(ended.grantId)).toMatchObject({
      status: 'revoked',
      ended_at: now,
      ended_by_json: JSON.stringify(actor),
      ended_reason: 'item-withdrawn',
    });
    expect(grants.get(live.grantId)).toMatchObject({
      status: 'revoked',
      ended_at: now,
      ended_reason: 'restore',
      subject_summary: 'Example',
    });
  } finally {
    db.close();
  }
});

it('combines arrivals, stop requests and proved endings from both histories', async () => {
  const live = await item();
  const id = use(live.referenceId);
  const target = capture();
  fixture.workspace
    .prepare(
      "UPDATE vault_use_records SET stop_requested_at=NULL,delivered_at=?,holder_ended_at=?,holder_end_proof='release' WHERE use_id=?"
    )
    .run(now, now, id);
  const later = use(live.referenceId);
  const db = restore(target);
  try {
    const select = db.prepare(
      'SELECT stop_requested_at,delivered_at,holder_ended_at,holder_end_proof,holder_place_json FROM vault_use_records WHERE use_id=?'
    );
    expect(select.get(id)).toMatchObject({
      stop_requested_at: now,
      delivered_at: now,
      holder_ended_at: now,
      holder_end_proof: 'release',
    });
    expect(select.get(later)).toMatchObject({
      stop_requested_at: now,
      holder_place_json: JSON.stringify(workerPlace),
    });
  } finally {
    db.close();
  }
});

it('ends every backed-up grant even when the replaced Vault is unreadable', async () => {
  const live = await item();
  const target = capture();
  // The replaced Vault says something else, and nothing of it may be used.
  await revokeVaultReferenceOffMain(fixture.dataRoot, {
    actor,
    owner: live.owner,
    referenceId: live.referenceId,
    now,
  });
  const db = restore(target, false);
  try {
    expect(readFileSync(target).includes(live.bytes)).toBe(true);
    expect(db.prepare('SELECT status FROM vault_references').get()).toEqual({ status: 'active' });
    expect(db.prepare('SELECT status,ended_reason FROM vault_grants').get()).toEqual({
      status: 'revoked',
      ended_reason: 'restore',
    });
  } finally {
    db.close();
  }
});

it.each([
  { backup: 1, current: 1, expected: 1, narrow: true },
  { backup: 2, current: 1, expected: 2, narrow: true },
  { backup: 1, current: 2, expected: 2, narrow: false },
])(
  'chooses the value and limits together at versions $backup and $current',
  async ({ backup, current, expected, narrow }) => {
    const { referenceId, owner } = await item();
    const { workspace } = fixture;
    const change = (version: number, live: boolean) => {
      const sealed = fixtureMaterial(owner, referenceId, version);
      workspace
        .prepare(
          `UPDATE vault_references SET current_version=?,workers_may_hold=?,people_may_see=?,expires_at=?,destinations_json=? WHERE reference_id=?`
        )
        .run(
          version,
          live ? 1 : 0,
          live ? 0 : 1,
          live ? '2099-01-01T00:00:00.000Z' : now,
          JSON.stringify(live ? ['b', 'c'] : ['a', 'b']),
          referenceId
        ); // write-time-exception: an older copy holds the version and limits of its own time
      workspace
        .prepare(
          'UPDATE vault_material SET material_version=?,nonce=?,ciphertext=? WHERE reference_id=?'
        )
        .run(version, sealed.nonce, sealed.ciphertext, referenceId);
      return Buffer.from(sealed.ciphertext);
    };
    const saved = change(backup, false);
    const target = capture();
    const latest = change(current, true);
    const db = restore(target);
    try {
      const file = readFileSync(target);
      expect(file.includes(saved)).toBe(backup > current);
      expect(file.includes(latest)).toBe(backup <= current);
      expect(
        db
          .prepare(
            'SELECT current_version,workers_may_hold,people_may_see,expires_at,destinations_json FROM vault_references'
          )
          .get()
      ).toEqual({
        current_version: expected,
        workers_may_hold: narrow ? 0 : 1,
        people_may_see: 0,
        expires_at: narrow ? now : '2099-01-01T00:00:00.000Z',
        destinations_json: JSON.stringify(narrow ? ['b'] : ['b', 'c']),
      });
    } finally {
      db.close();
    }
  }
);

it.each([true, false])(
  'keeps a User Login quarantined when quarantine in the backup is %s',
  async (inBackup) => {
    const { dataRoot } = fixture;
    const owner = { ownerScope: 'user', userId: actor.id } as const;
    addUserDatabase(fixture, actor.id);
    const referenceId = allocateEntityId('vault');
    await createVaultReferenceOffMain(dataRoot, {
      ...owner,
      actor,
      referenceId,
      displayName: 'Login',
      secretKind: 'codex-auth-json',
      login: { provider: 'codex', accountId: 'example', quarantined: inBackup },
      sealed: fixtureMaterial(owner, referenceId, 1),
    });
    const source = userDbPath(dataRoot, actor.id);
    const target = join(dataRoot, 'user-copy.sqlite');
    snapshotSqliteToPortableCopy(source, target);
    const live = new Database(source);
    const copy = new Database(target);
    try {
      live
        .prepare('UPDATE vault_references SET login_quarantined=? WHERE reference_id=?')
        .run(Number(!inBackup), referenceId);
      withReadOnlyTxInWorker(source, (read) =>
        controlStoreFor(copy).write((tx) =>
          keepCurrentVault(tx, read, { now, restoreId: requestId })
        )
      );
      expect(
        copy
          .prepare('SELECT login_quarantined FROM vault_references WHERE reference_id=?')
          .pluck()
          .get(referenceId)
      ).toBe(1);
    } finally {
      copy.close();
      live.close();
    }
  }
);

it('keeps a prepared copy private when the restore stops', async () => {
  const { referenceId } = await item();
  const target = capture();
  expect(() =>
    finishRestoredWorkspaceGeneration(target, (write) =>
      write((tx) => {
        expect(
          tx.get('SELECT 1 FROM vault_material WHERE reference_id=?', referenceId)
        ).toBeDefined();
        throw new Error('Preparation stopped');
      })
    )
  ).toThrow('Preparation stopped');
  expect(existsSync(target)).toBe(false);
  expect(existsSync(`${target}.creating`)).toBe(false);
});

it('reports a missing value without borrowing the backup value at the same version', async () => {
  const present = await item();
  const missing = await item();
  const { workspace } = fixture;
  const target = capture();
  workspace.prepare('DELETE FROM vault_material WHERE reference_id=?').run(missing.referenceId);
  let unbound: string[] = [];
  withReadOnlyTxInWorker(workspace.name, (read) =>
    finishRestoredWorkspaceGeneration(target, (write) =>
      write((tx) => {
        unbound = keepCurrentVault(tx, read, { now, restoreId: requestId });
      })
    )
  );
  expect(unbound).toEqual([missing.referenceId]);
  const file = readFileSync(target);
  expect(file.includes(missing.bytes)).toBe(false);
  expect(file.includes(present.bytes)).toBe(true);
  const db = new Database(target, { readonly: true });
  try {
    const row = db.prepare(
      'SELECT status,current_version,backend_locator FROM vault_references WHERE reference_id=?'
    );
    expect(row.get(missing.referenceId)).toEqual({
      status: 'unbound',
      current_version: 0,
      backend_locator: null,
    });
    expect(row.get(present.referenceId)).toMatchObject({ status: 'active', current_version: 1 });
  } finally {
    db.close();
  }
});

it('publishes nothing when the Vault check cannot finish', async () => {
  await item();
  const busy = Object.assign(new Error('Storage busy'), { code: 'SQLITE_BUSY' });
  expect(provesDamage(busy)).toBe(false);
  const target = capture();
  expect(() =>
    finishRestoredWorkspaceGeneration(target, (write) =>
      write((tx) => {
        keepCurrentVault(tx, null, { now, restoreId: requestId });
        throw busy;
      })
    )
  ).toThrow(ControlStoreBusyError);
  expect(existsSync(target)).toBe(false);
  expect(existsSync(`${target}.creating`)).toBe(false);
});

it.each(['move', 'final', 'preservation', 'backup'] as const)(
  'stages a %s copy with its own coverage and publishes nothing on interruption',
  async (purpose) => {
    const { bytes } = await item();
    const { dataRoot, workspaceId, workspace } = fixture;
    const backupId = allocateEntityId('wsbak');
    const destination = workspaceBackupDir(dataRoot, workspaceId, backupId);
    let staged = '';
    let retained: boolean | undefined;
    await expect(
      publishWorkspaceBackup(
        {
          dataRoot,
          workspaceId,
          backupId,
          sourceGeneration: 1,
          capturedRevision: 1,
          purpose,
          request: null,
          createdAt: now,
        },
        async (dir) => {
          staged = dir;
          const { files } = await copyWorkspaceTree(
            {
              workspaceRoot: dataRoot,
              selectedWorkspaceDbPath: workspace.name,
              selectedWorkspaceDbBytes: 0,
              liveLightAppDbs: [],
              regularFiles: [],
              directories: [],
              omissions: [],
              totalBytes: 0,
              maxFileBytes: 0,
            },
            dir,
            undefined,
            purpose
          );
          retained = readFileSync(join(dir, files[0]!.path)).includes(bytes);
          throw new Error('Interrupted before sealing');
        },
        async () => {
          throw new Error('Unexpected publication');
        }
      )
    ).rejects.toThrow('Interrupted before sealing');
    expect(retained).toBe(purpose === 'backup' || purpose === 'preservation');
    expect(existsSync(staged)).toBe(false);
    expect(existsSync(destination)).toBe(false);
  }
);
