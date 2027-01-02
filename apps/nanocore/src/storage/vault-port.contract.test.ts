import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { validatePolicyDocument } from '../policy/statements.js';
import {
  compareVaultReferenceMetadataSnapshots,
  evaluateVaultAccess,
  hasReadableEndingActors,
  keepCurrentVault,
  keepShareHistory,
  projectWholeDeploymentVaultRestoreReset,
  projectWorkspaceGrantEndCount,
  projectWorkspaceSavedSecrets,
  projectWorkspaceVaultRestoreReset,
  readVaultRestoreSideMetadata,
} from '../vault/vault-port.js';
import { controlStoreFor } from './control-store.js';
import { applyNativeScopeMigrations } from './migrate.js';

const open: Database.Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

const adminId = allocateEntityId('usr');
const aliceId = allocateEntityId('usr');
const bobId = allocateEntityId('usr');
const workspaceId = allocateEntityId('ws');
const NOW = '2026-12-27T12:00:00.000Z';
const AT = '2026-12-01T00:00:00.000Z';

function serverProhibition(userId: string, action: 'vault.read' | 'vault.admin'): PolicyDocumentV1 {
  const serverAnchor = { owner: { kind: 'server' as const }, kind: 'server', id: 'server' };
  return validatePolicyDocument({
    schemaVersion: 1,
    statements: [
      {
        id: `prohibit-${action}`,
        kind: 'permission',
        state: 'active',
        effect: 'prohibit',
        grant: { kind: 'ordinary' },
        author: { kind: 'human', id: adminId },
        authority: { kind: 'human', userId: adminId },
        authoredAt: AT,
        lifetime: { anchor: serverAnchor },
        scope: {
          subjects: [{ kind: 'human', id: userId }],
          actions: [action],
          resources: [{ kind: 'container', container: serverAnchor }],
        },
      },
    ],
  });
}

function makeWorkspaceVaultDb() {
  const sqlite = new Database(':memory:');
  open.push(sqlite);
  applyNativeScopeMigrations(sqlite, 'workspace');
  sqlite.pragma('foreign_keys = OFF');
  sqlite
    .prepare(
      `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
       VALUES (?, 1, 1, '{"name":"Workspace"}')`
    )
    .run(workspaceId);
  const tx = {
    get: <T>(sql: string, ...params: unknown[]) => sqlite.prepare(sql).get(...params) as T,
    all: <T>(sql: string, ...params: unknown[]) => sqlite.prepare(sql).all(...params) as T[],
  };
  return { sqlite, tx, store: controlStoreFor(sqlite) };
}

function seedSecret(db: Database.Database, id: string, version: number, content = true) {
  db.prepare(`INSERT INTO vault_references (reference_id,display_name,secret_kind,backend_locator,status,current_version,created_at,updated_at)
    VALUES (?, 'secret', 'api-key', ?, 'active', ?, ?, ?)`).run(id, `loc-${id}`, version, AT, NOW);
  if (content)
    db.prepare(`INSERT INTO vault_material (reference_id,material_version,format_version,nonce,ciphertext,created_at)
    VALUES (?, ?, 1, ?, ?, ?)`).run(id, version, Buffer.alloc(12, 1), Buffer.alloc(16, 2), AT);
}

function makeUserVaultDb() {
  const sqlite = new Database(':memory:');
  open.push(sqlite);
  applyNativeScopeMigrations(sqlite, 'user');
  sqlite.pragma('foreign_keys = OFF');
  const tx = {
    get: <T>(sql: string, ...params: unknown[]) => sqlite.prepare(sql).get(...params) as T,
    all: <T>(sql: string, ...params: unknown[]) => sqlite.prepare(sql).all(...params) as T[],
  };
  return { sqlite, tx, store: controlStoreFor(sqlite) };
}

describe('Vault port: P9 access projection and M1 restore reset projection (A-POL-74/128, A-VLT-3/30/34)', () => {
  it('enforces ENG-VAULT-READ-INCLUDES-REVEAL-1226, vault.admin cascading, personal custody, and human-session reveal rules', () => {
    const aliceSession = { kind: 'session' as const, userId: aliceId, sessionId: 'sess-a' };
    const baseInput = {
      actor: aliceSession,
      activeUser: true,
      administrator: false,
      credentialCurrent: true,
      workspaceBound: true,
      readOnly: false,
      target: {
        scope: 'workspace' as const,
        workspaceId,
        active: true,
        membership: 'member' as const,
        vaultCreatorId: aliceId,
        peopleMaySee: true,
        itemActive: true,
      },
    };

    // Baseline active member who created the item: can read, write, reveal, withdraw; not admin.
    const normal = evaluateVaultAccess(baseInput);
    expect(normal).toMatchObject({
      canRead: true,
      canWrite: true,
      canReveal: true,
      canWithdraw: true,
      canAdmin: false,
      canShare: false,
      revealBlockedReason: null,
    });

    // Restricting vault.read ALSO forbids vault.reveal while keeping vault.write (ENG-VAULT-READ-INCLUDES-REVEAL-1226).
    const readRestricted = evaluateVaultAccess({
      ...baseInput,
      serverPolicy: { document: serverProhibition(aliceId, 'vault.read'), now: Date.parse(NOW) },
    });
    expect(readRestricted.canRead).toBe(false);
    expect(readRestricted.canReveal).toBe(false);
    expect(readRestricted.revealBlockedReason).toBe('policy_denied');
    expect(readRestricted.canWrite).toBe(true);

    // Restricting vault.admin forbids read, write, reveal, and withdraw (A-POL-128).
    const adminRestricted = evaluateVaultAccess({
      ...baseInput,
      serverPolicy: { document: serverProhibition(aliceId, 'vault.admin'), now: Date.parse(NOW) },
    });
    expect(adminRestricted.canRead).toBe(false);
    expect(adminRestricted.canWrite).toBe(false);
    expect(adminRestricted.canReveal).toBe(false);
    expect(adminRestricted.canWithdraw).toBe(false);

    // Access Token (even server-admin) and Worker can never reveal (A-VLT-3).
    const adminTokenReveal = evaluateVaultAccess({
      ...baseInput,
      administrator: true,
      actor: {
        kind: 'token',
        userId: adminId,
        tokenId: allocateEntityId('tok'),
        tokenScope: 'server-admin',
      },
    });
    expect(adminTokenReveal.canReveal).toBe(false);
    expect(adminTokenReveal.revealBlockedReason).toBe('human_session_required');

    const workerReveal = evaluateVaultAccess({
      ...baseInput,
      modelRole: 'worker',
    });
    expect(workerReveal.canReveal).toBe(false);
    expect(workerReveal.revealBlockedReason).toBe('human_session_required');

    // Server item can never be revealed (A-VLT-3).
    const serverReveal = evaluateVaultAccess({
      ...baseInput,
      administrator: true,
      target: { scope: 'server' },
    });
    expect(serverReveal.canReveal).toBe(false);
    expect(serverReveal.revealBlockedReason).toBe('server_item_never_revealed');

    // Personal Vault: owner gets write/reveal/share; administrator inspecting another User gets ONLY read + withdraw (A-POL-74).
    const ownerPersonal = evaluateVaultAccess({
      ...baseInput,
      target: {
        scope: 'user',
        ownerUserId: aliceId,
        ownerActive: true,
        peopleMaySee: true,
        itemActive: true,
      },
    });
    expect(ownerPersonal).toMatchObject({
      canRead: true,
      canWrite: true,
      canReveal: true,
      canWithdraw: true,
      canShare: true,
    });
    const adminOtherPersonal = evaluateVaultAccess({
      ...baseInput,
      actor: { kind: 'session', userId: adminId, sessionId: 'sess-adm' },
      administrator: true,
      target: {
        scope: 'user',
        ownerUserId: bobId,
        ownerActive: true,
        peopleMaySee: true,
        itemActive: true,
      },
    });
    expect(adminOtherPersonal).toMatchObject({
      canRead: true,
      canWrite: false,
      canReveal: false,
      canWithdraw: true,
      canShare: false,
    });
  });

  it('projects Workspace and whole-deployment Vault restore resets, preserves withdrawals, ends shares, and reports unreadable owners', () => {
    const copyWs = makeWorkspaceVaultDb();
    const liveWs = makeWorkspaceVaultDb();
    const refKept = allocateEntityId('vault');
    const refWithdrawn = allocateEntityId('vault');
    const grantBackup = allocateEntityId('grant');
    const grantLive = allocateEntityId('grant');
    const useOpen = allocateEntityId('vu');
    const actorJson = JSON.stringify({ kind: 'user', id: adminId });

    const seedRef = (
      db: Database.Database,
      refId: string,
      status: string,
      endedAt: string | null
    ) => {
      db.prepare(
        `INSERT INTO vault_references (
           reference_id, display_name, secret_kind, backend_locator,
           status, current_version, created_at, updated_at,
           ended_at, ended_reason, ended_by_json
         ) VALUES (?, 'k', 'api-key', ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        refId,
        endedAt ? null : `loc-${refId}`,
        status,
        endedAt ? 0 : 1,
        AT,
        NOW,
        endedAt,
        endedAt ? 'withdrawn' : null,
        endedAt ? actorJson : null
      );
    };
    const seedMat = (db: Database.Database, refId: string) => {
      db.prepare(
        `INSERT INTO vault_material (reference_id, material_version, format_version, nonce, ciphertext, created_at)
         VALUES (?, 1, 1, ?, ?, ?)`
      ).run(refId, Buffer.alloc(12, 1), Buffer.alloc(16, 2), AT);
    };
    const seedGrant = (db: Database.Database, grantId: string, refId: string) => {
      db.prepare(
        `INSERT INTO vault_grants (
           grant_id, issuance, vault_reference_id, reference_scope, reference_owner_id, reference_generation,
           subject_summary, allowed_injection_paths, lifetime, status, created_at, schema_version
         ) VALUES (?, 'target', ?, 'workspace', ?, 1, 's', '["gateway-only"]', 'workspace', 'active', ?, 1)`
      ).run(grantId, refId, workspaceId, AT);
    };

    seedRef(copyWs.sqlite, refKept, 'active', null);
    seedMat(copyWs.sqlite, refKept);
    seedRef(copyWs.sqlite, refWithdrawn, 'active', null);
    seedMat(copyWs.sqlite, refWithdrawn);
    seedGrant(copyWs.sqlite, grantBackup, refKept);

    seedRef(liveWs.sqlite, refKept, 'active', null);
    seedMat(liveWs.sqlite, refKept);
    seedRef(liveWs.sqlite, refWithdrawn, 'revoked', NOW);
    seedGrant(liveWs.sqlite, grantLive, refKept);
    liveWs.sqlite
      .prepare(
        `INSERT INTO vault_use_records (
           use_id, owner_scope, workspace_id, vault_reference_id, material_version,
           resolving_path, injection_path, grant_id, outcome, used_at,
           holder_kind, holder_place_json
         ) VALUES (?, 'workspace', ?, ?, 1, 'grant', 'runtime-file', ?, 'succeeded', ?, 'worker', ?)`
      )
      .run(
        useOpen,
        workspaceId,
        refKept,
        grantLive,
        NOW,
        JSON.stringify({ kind: 'worker', hostId: 'host-1', physicalEpoch: 'ep-7' })
      );

    expect(hasReadableEndingActors(liveWs.tx)).toBe(true);
    const wsProj = projectWorkspaceVaultRestoreReset({
      copy: copyWs.tx,
      replaced: liveWs.tx,
      backupStartedAt: AT,
    });
    expect(wsProj.status).toBe('ready');
    expect(wsProj.endedGrantIds).toEqual([grantBackup, grantLive].sort());
    expect(wsProj.preservedWithdrawalReferenceIds).toEqual([refWithdrawn]);
    expect(wsProj.openHolderUseIds).toEqual([useOpen]);
    expect(wsProj.excludedHostEpochs).toEqual([{ hostId: 'host-1', physicalEpoch: 'ep-7' }]);
    expect(wsProj.confirmationRequired).toBe(false);

    // Unreadable replaced Vault requires confirmation with unknownSince = backupStartedAt.
    const unreadableProj = projectWorkspaceVaultRestoreReset({
      copy: copyWs.tx,
      replaced: null,
      backupStartedAt: AT,
    });
    expect(unreadableProj.status).toBe('confirmation_required');
    expect(unreadableProj.confirmationRequired).toBe(true);
    expect(unreadableProj.unknownSince).toBe(AT);

    // Whole-deployment projection ends User shares too, and keepShareHistory enforces it.
    const copyUser = makeUserVaultDb();
    const shareId = 'share_00000000-0000-7000-8000-000000000001';
    copyUser.sqlite
      .prepare(
        `INSERT INTO vault_shares (share_id, vault_reference_id, workspace_id, audience, workers_may_hold, membership_id, created_at)
         VALUES (?, ?, ?, 'own-work', 0, 'mem-1', ?)`
      )
      .run(shareId, refKept, workspaceId, AT);
    // A share that was made after the backup exists only in the replaced store.
    const liveUser = makeUserVaultDb();
    const laterShareId = 'share_00000000-0000-7000-8000-000000000002';
    liveUser.sqlite
      .prepare(
        `INSERT INTO vault_shares (share_id, vault_reference_id, workspace_id, audience, workers_may_hold, membership_id, created_at)
         VALUES (?, ?, ?, 'own-work', 0, 'mem-1', ?)`
      )
      .run(laterShareId, refKept, workspaceId, NOW); // write-time-exception: this database holds only the Vault tables, and the writer of shares needs the membership too

    const depProj = projectWholeDeploymentVaultRestoreReset({
      backupStartedAt: AT,
      stores: [
        {
          owner: `workspace:${workspaceId}`,
          kind: 'workspace',
          copy: copyWs.tx,
          replaced: liveWs.tx,
        },
        { owner: `user:${aliceId}`, kind: 'user', copy: copyUser.tx, replaced: liveUser.tx },
      ],
    });
    expect(depProj.status).toBe('ready');
    expect(depProj.endedShareIds).toEqual([shareId, laterShareId]);
    expect(depProj.endedGrantIds).toEqual([grantBackup, grantLive].sort());

    copyUser.store.write((tx) => keepShareHistory(tx, null, { restoreId: 'rest-1', now: NOW }));
    expect(
      copyUser.sqlite
        .prepare('SELECT ended_reason, ended_at FROM vault_shares WHERE share_id=?')
        .get(shareId)
    ).toEqual({ ended_reason: 'restore', ended_at: NOW });

    // keepCurrentVault endItem revokes active items when Workspace is deleted on whole restore.
    copyWs.store.write((tx) =>
      keepCurrentVault(tx, liveWs.tx, { restoreId: 'rest-1', now: NOW, endItem: () => true })
    );
    expect(
      copyWs.sqlite
        .prepare('SELECT status, ended_reason FROM vault_references WHERE reference_id=?')
        .get(refKept)
    ).toEqual({ status: 'revoked', ended_reason: 'restore' });
  });

  it.each(['both', 'copy-ended', 'current-ended', 'copy-only', 'current-only'] as const)(
    'matches real restore grant endings for %s (A-VLT-30)',
    (scenario) => {
      const copy = makeWorkspaceVaultDb();
      const current = makeWorkspaceVaultDb();
      const id = allocateEntityId('grant');
      const ref = allocateEntityId('vault');
      const seed = (db: Database.Database) => {
        db.prepare(
          `INSERT INTO vault_grants (grant_id,issuance,vault_reference_id,reference_scope,reference_owner_id,reference_generation,subject_summary,allowed_injection_paths,lifetime,status,created_at,schema_version) VALUES (?,'target',?,'workspace',?,1,'s','["gateway-only"]','workspace','active',?,1)`
        ).run(id, ref, workspaceId, AT);
      };
      if (scenario !== 'current-only') seed(copy.sqlite);
      if (scenario !== 'copy-only') seed(current.sqlite);
      const previous =
        scenario === 'copy-ended' ? copy : scenario === 'current-ended' ? current : null;
      if (previous)
        previous.sqlite
          .prepare(
            `UPDATE vault_grants SET status='revoked',ended_reason='withdrawn',ended_at=?,ended_by_json=?`
          )
          .run(AT, JSON.stringify({ kind: 'user', id: adminId }));
      const selection = projectWorkspaceGrantEndCount({ copy: copy.tx, current: current.tx });
      const predicted = projectWorkspaceVaultRestoreReset({
        copy: copy.tx,
        replaced: current.tx,
        backupStartedAt: AT,
      }).endedGrantIds.length;
      copy.store.write((tx) =>
        keepCurrentVault(tx, current.tx, { restoreId: 'check-ending', now: NOW })
      );
      const actual = copy.tx.all(
        "SELECT grant_id FROM vault_grants WHERE ended_reason='restore' AND ended_at=?",
        NOW
      );
      expect(actual).toEqual(previous ? [] : [{ grant_id: id }]);
      expect(predicted).toBe(actual.length);
      expect(selection).toEqual({
        activeGrantCountToEnd: actual.length,
        grantDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    }
  );

  it('keeps a current-only expired grant inactive without a restore ending (A-VLT-30)', () => {
    const copy = makeWorkspaceVaultDb();
    const current = makeWorkspaceVaultDb();
    const id = allocateEntityId('grant');
    current.sqlite
      .prepare(
        `INSERT INTO vault_grants (grant_id,issuance,vault_reference_id,reference_scope,reference_owner_id,reference_generation,subject_summary,allowed_injection_paths,lifetime,status,created_at,expires_at,schema_version) VALUES (?,'target',?,'workspace',?,1,'s','["gateway-only"]','workspace','expired',?,'2026-12-14T00:00:00.000Z',1)`
      )
      .run(id, allocateEntityId('vault'), workspaceId, AT);
    const selection = projectWorkspaceGrantEndCount({ copy: copy.tx, current: current.tx });
    copy.store.write((tx) =>
      keepCurrentVault(tx, current.tx, { restoreId: 'check-expiry', now: NOW })
    );
    expect(
      copy.tx.get(
        'SELECT status,ended_at,ended_by_json,ended_reason FROM vault_grants WHERE grant_id=?',
        id
      )
    ).toEqual({ status: 'expired', ended_at: null, ended_by_json: null, ended_reason: null });
    expect(selection?.activeGrantCountToEnd).toBe(0);
  });

  it('binds both grant histories even at equal counts and rejects insufficient evidence (A-VLT-30)', () => {
    const copy = makeWorkspaceVaultDb();
    const current = makeWorkspaceVaultDb();
    const select = () => projectWorkspaceGrantEndCount({ copy: copy.tx, current: current.tx });
    const empty = select();
    expect(empty?.activeGrantCountToEnd).toBe(0);
    for (const unavailable of [null, undefined])
      expect(projectWorkspaceGrantEndCount({ copy: copy.tx, current: unavailable })).toBeNull();
    const id = allocateEntityId('grant');
    current.sqlite
      .prepare(
        `INSERT INTO vault_grants (grant_id,issuance,vault_reference_id,reference_scope,reference_owner_id,reference_generation,subject_summary,allowed_injection_paths,lifetime,status,created_at,schema_version,ended_at,ended_reason,ended_by_json) VALUES (?,'target',?,'workspace',?,1,'s','["gateway-only"]','workspace','revoked',?,1,?,'withdrawn',?)`
      )
      .run(
        id,
        allocateEntityId('vault'),
        workspaceId,
        AT,
        NOW,
        JSON.stringify({ kind: 'user', id: adminId })
      );
    const prior = select();
    expect(prior?.activeGrantCountToEnd).toBe(0);
    const digest = expect.stringMatching(/^[a-f0-9]{64}$/);
    expect([empty?.grantDigest, prior?.grantDigest]).toEqual([digest, digest]);
    expect(prior?.grantDigest).not.toBe(empty?.grantDigest);
    const swapped = projectWorkspaceGrantEndCount({ copy: current.tx, current: copy.tx });
    expect(swapped?.grantDigest).toEqual(digest);
    expect(swapped?.grantDigest).not.toBe(prior?.grantDigest);
    current.sqlite.prepare('UPDATE vault_grants SET grant_id=?').run(allocateEntityId('grant'));
    const renamed = select();
    expect(renamed?.grantDigest).toEqual(digest);
    expect(renamed?.grantDigest).not.toBe(prior?.grantDigest);
    current.sqlite.prepare("UPDATE vault_grants SET ended_by_json='{}'").run();
    expect(select()).toBeNull();
    expect(projectWorkspaceGrantEndCount({ copy: current.tx, current: copy.tx })).toBeNull();
    current.sqlite
      .prepare("UPDATE vault_grants SET ended_by_json=?,status='active'")
      .run(JSON.stringify({ kind: 'user', id: adminId }));
    expect(select()).toBeNull();
    current.sqlite.exec('ALTER TABLE vault_grants RENAME TO unavailable_grants');
    expect(select()).toBeNull();
  });

  it('distinguishes present Vault, accepted damage and missing proof without exposing values (A-VLT-30)', () => {
    const copy = makeWorkspaceVaultDb();
    const live = makeWorkspaceVaultDb();
    const copyOnly = allocateEntityId('vault');
    const missing = allocateEntityId('vault');
    const withdrawn = allocateEntityId('vault');
    const unbound = allocateEntityId('vault');
    seedSecret(copy.sqlite, copyOnly, 1);
    seedSecret(copy.sqlite, missing, 1, false);
    seedSecret(copy.sqlite, unbound, 1, false);
    copy.sqlite
      .prepare(
        "UPDATE vault_references SET status='unbound',current_version=0,backend_locator=NULL WHERE reference_id=?"
      )
      .run(unbound);
    seedSecret(copy.sqlite, withdrawn, 1);
    seedSecret(live.sqlite, withdrawn, 1, false);
    live.sqlite
      .prepare(
        "UPDATE vault_references SET status='revoked',ended_at=?,ended_by_json=?,ended_reason='withdrawn' WHERE reference_id=?"
      )
      .run(NOW, JSON.stringify({ kind: 'user', id: adminId }), withdrawn);
    const queries: string[] = [];
    const observed = (tx: typeof copy.tx) => ({
      get<T>(sql: string, ...args: unknown[]) {
        queries.push(sql);
        return tx.get<T>(sql, ...args);
      },
      all<T>(sql: string, ...args: unknown[]) {
        queries.push(sql);
        return tx.all<T>(sql, ...args);
      },
    });
    const inspect = (current: typeof live.tx | null | undefined) =>
      projectWorkspaceSavedSecrets({
        copy: observed(copy.tx),
        current: current && observed(current),
      });
    const unknown = {
      savedSecrets: 'unknown',
      hasCopiedSecretContent: null,
      regainedSecretContentCount: null,
      replacedByCopySecretCount: null,
      withdrawnByCopySecretCount: null,
      missingCurrentSecretContentCount: null,
      usableCopyOnlySecretCount: null,
      missingCopySecretContentCount: null,
    };
    expect(inspect(undefined)).toEqual(unknown);
    expect(inspect(null)).toEqual({
      ...unknown,
      savedSecrets: 'copy',
      hasCopiedSecretContent: true,
      missingCopySecretContentCount: 2,
    });
    expect(inspect(live.tx)).toEqual({
      savedSecrets: 'current',
      hasCopiedSecretContent: null,
      regainedSecretContentCount: 0,
      replacedByCopySecretCount: 0,
      withdrawnByCopySecretCount: 0,
      missingCurrentSecretContentCount: 0,
      usableCopyOnlySecretCount: 1,
      missingCopySecretContentCount: 2,
    });
    expect(queries.join(' ')).not.toMatch(/nonce|ciphertext|display_name|SELECT \*/i);
    copy.sqlite
      .prepare('UPDATE vault_material SET material_version=2 WHERE reference_id=?')
      .run(copyOnly);
    expect(inspect(live.tx)).toEqual(unknown);
    expect(inspect(null)).toEqual(unknown);
    copy.sqlite
      .prepare('UPDATE vault_material SET material_version=1 WHERE reference_id=?')
      .run(copyOnly);
    const unboundIds = copy.store.write((tx) =>
      keepCurrentVault(tx, live.tx, { restoreId: 'rest-content', now: NOW })
    );
    expect(unboundIds.sort()).toEqual([unbound, missing].sort());
    expect(copy.tx.all('SELECT reference_id FROM vault_material')).toEqual([
      { reference_id: copyOnly },
    ]);
    expect(
      copy.tx.get('SELECT status FROM vault_references WHERE reference_id=?', withdrawn)
    ).toEqual({ status: 'revoked' });
    live.sqlite.exec('DROP TABLE vault_material');
    expect(inspect(live.tx)).toEqual(unknown);
    copy.sqlite.exec('DROP TABLE vault_material');
    expect(inspect(null)).toEqual(unknown);
  });

  it.each(['empty', 'missing', 'unbound', 'withdrawn'] as const)(
    'proves no returning content from a copy with only %s evidence (A-VLT-30)',
    (state) => {
      const copy = makeWorkspaceVaultDb();
      const id = allocateEntityId('vault');
      if (state !== 'empty') seedSecret(copy.sqlite, id, 1, state === 'withdrawn');
      if (state === 'unbound')
        copy.sqlite
          .prepare(
            "UPDATE vault_references SET status='unbound',current_version=0,backend_locator=NULL WHERE reference_id=?"
          )
          .run(id);
      if (state === 'withdrawn')
        copy.sqlite
          .prepare(
            "UPDATE vault_references SET status='revoked',ended_at=?,ended_by_json=?,ended_reason='withdrawn' WHERE reference_id=?"
          )
          .run(NOW, JSON.stringify({ kind: 'user', id: adminId }), id);
      expect(projectWorkspaceSavedSecrets({ copy: copy.tx, current: null })).toEqual({
        savedSecrets: 'copy',
        hasCopiedSecretContent: false,
        missingCopySecretContentCount: state === 'missing' || state === 'unbound' ? 1 : 0,
        usableCopyOnlySecretCount: null,
        regainedSecretContentCount: null,
        withdrawnByCopySecretCount: null,
        replacedByCopySecretCount: null,
        missingCurrentSecretContentCount: null,
      });
    }
  );

  it.each([
    [
      'unbound after a restore without content',
      1,
      'unbound',
      'active',
      1,
      { regainedSecretContentCount: 1 },
    ],
    [
      'older after recovery from a previous copy',
      2,
      1,
      'active',
      2,
      { replacedByCopySecretCount: 1 },
    ],
    ['withdrawn now', 1, 'revoked', 'revoked', null, {}],
    ['withdrawn in the copy', 'revoked', 1, 'revoked', null, { withdrawnByCopySecretCount: 1 }],
    ['current version is newer', 1, 2, 'active', 2, {}],
    ['same version', 1, 1, 'active', 1, {}],
    [
      'same version without current material',
      1,
      'missing',
      'unbound',
      null,
      { missingCurrentSecretContentCount: 1 },
    ],
    ['both unbound', 'unbound', 'unbound', 'unbound', null, {}],
    [
      'older current version without material',
      2,
      'missing',
      'active',
      2,
      { regainedSecretContentCount: 1 },
    ],
    [
      'higher copied version without material',
      'missing-newer',
      1,
      'unbound',
      null,
      { missingCopySecretContentCount: 1 },
    ],
  ] as const)(
    'reports a same-reference change separately from a copy-only return: %s (A-VLT-30)',
    (_case, savedVersion, liveVersion, status, materialVersion, changes) => {
      const id = allocateEntityId('vault');
      const side = (version: number | 'unbound' | 'revoked' | 'missing' | 'missing-newer') => {
        const db = makeWorkspaceVaultDb();
        seedSecret(
          db.sqlite,
          id,
          typeof version === 'number' ? version : version === 'missing-newer' ? 2 : 1,
          typeof version === 'number'
        );
        if (version === 'revoked')
          db.sqlite
            .prepare(
              "UPDATE vault_references SET status='revoked',ended_at=?,ended_by_json=?,ended_reason='withdrawn' WHERE reference_id=?"
            )
            .run(NOW, JSON.stringify({ kind: 'user', id: adminId }), id);
        // A previous restore can produce an unbound reference. A missing active value is a different input.
        if (version === 'unbound' || typeof version === 'number') {
          const first = db.store.write((tx) =>
            keepCurrentVault(tx, null, { restoreId: 'rest-first', now: AT })
          );
          expect(first).toEqual(version === 'unbound' ? [id] : []);
        }
        return db;
      };
      const copy = side(savedVersion);
      const live = side(liveVersion);
      const projected = projectWorkspaceSavedSecrets({ copy: copy.tx, current: live.tx });
      const unbound = copy.store.write((tx) =>
        keepCurrentVault(tx, live.tx, { restoreId: 'rest-second', now: NOW })
      );
      expect(unbound).toEqual(status === 'unbound' ? [id] : []);
      expect(
        copy.tx.get(
          `SELECT r.status, m.material_version AS materialVersion FROM vault_references r LEFT JOIN vault_material m USING(reference_id) WHERE r.reference_id=?`,
          id
        )
      ).toEqual({ status, materialVersion });
      expect(projected).toEqual({
        savedSecrets: 'current',
        hasCopiedSecretContent: null,
        usableCopyOnlySecretCount: 0,
        missingCopySecretContentCount: 0,
        regainedSecretContentCount: 0,
        replacedByCopySecretCount: 0,
        withdrawnByCopySecretCount: 0,
        missingCurrentSecretContentCount: 0,
        ...changes,
      });
    }
  );

  it('can regain content only on a later restore after a tie left the item unbound (A-VLT-30)', () => {
    const id = allocateEntityId('vault');
    const original = makeWorkspaceVaultDb();
    const first = makeWorkspaceVaultDb();
    const second = makeWorkspaceVaultDb();
    seedSecret(original.sqlite, id, 1, false);
    seedSecret(first.sqlite, id, 1);
    seedSecret(second.sqlite, id, 1);
    expect(projectWorkspaceSavedSecrets({ copy: first.tx, current: original.tx })).toMatchObject({
      missingCurrentSecretContentCount: 1,
      regainedSecretContentCount: 0,
    });
    expect(
      first.store.write((tx) =>
        keepCurrentVault(tx, original.tx, { restoreId: 'rest-tie', now: AT })
      )
    ).toEqual([id]);
    expect(first.tx.get('SELECT status,current_version FROM vault_references')).toEqual({
      status: 'unbound',
      current_version: 0,
    });
    expect(first.tx.get('SELECT material_version FROM vault_material')).toBeUndefined();
    expect(projectWorkspaceSavedSecrets({ copy: second.tx, current: first.tx })).toEqual({
      savedSecrets: 'current',
      hasCopiedSecretContent: null,
      usableCopyOnlySecretCount: 0,
      missingCopySecretContentCount: 0,
      regainedSecretContentCount: 1,
      withdrawnByCopySecretCount: 0,
      replacedByCopySecretCount: 0,
      missingCurrentSecretContentCount: 0,
    });
    expect(
      second.store.write((tx) =>
        keepCurrentVault(tx, first.tx, { restoreId: 'rest-regain', now: NOW })
      )
    ).toEqual([]);
    expect(second.tx.get('SELECT status,current_version FROM vault_references')).toEqual({
      status: 'active',
      current_version: 1,
    });
    expect(second.tx.get('SELECT material_version FROM vault_material')).toEqual({
      material_version: 1,
    });
  });

  it('projects the same live-only item and live rotation as the actual Workspace merge (A-VLT-30)', () => {
    const copy = makeWorkspaceVaultDb();
    const live = makeWorkspaceVaultDb();
    const added = allocateEntityId('vault');
    const rotated = allocateEntityId('vault');
    seedSecret(live.sqlite, added, 1);
    seedSecret(copy.sqlite, rotated, 1);
    seedSecret(live.sqlite, rotated, 2);
    const projection = projectWorkspaceVaultRestoreReset({
      copy: copy.tx,
      replaced: live.tx,
      backupStartedAt: AT,
    });
    const unbound = copy.store.write((tx) =>
      keepCurrentVault(tx, live.tx, { restoreId: 'rest-live', now: NOW })
    );
    expect(unbound).toEqual([]);
    for (const [id, version] of [
      [added, 1],
      [rotated, 2],
    ] as const) {
      expect(
        copy.tx.get('SELECT material_version FROM vault_material WHERE reference_id=?', id)
      ).toEqual({ material_version: version });
    }
    expect(projection.status).toBe('ready');
    expect(projection.unboundReferenceIds).toEqual(unbound);
  });

  it('supplies one shared non-secret Vault side metadata reader and pure record-level comparator without reading vault_material or issuing a second live read', () => {
    const copyWs = makeWorkspaceVaultDb();
    const liveWs = makeWorkspaceVaultDb();
    const refRotated = allocateEntityId('vault');
    const refWithdrawn = allocateEntityId('vault');
    const refAdded = allocateEntityId('vault');
    const grantActive = allocateEntityId('grant');
    const actorJson = JSON.stringify({ kind: 'user', id: adminId });

    const insertRef = (
      db: Database.Database,
      refId: string,
      versionNum: number,
      status: string,
      endedAt: string | null
    ) => {
      db.prepare(
        `INSERT INTO vault_references (
           reference_id, display_name, secret_kind, backend_locator,
           status, current_version, created_at, updated_at,
           ended_at, ended_reason, ended_by_json
         ) VALUES (?, 'DO_NOT_LEAK_LABEL', 'api-key', ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        refId,
        endedAt ? null : `loc-${refId}`,
        status,
        endedAt ? 0 : versionNum,
        AT,
        NOW,
        endedAt,
        endedAt ? 'withdrawn' : null,
        endedAt ? actorJson : null
      );
      if (!endedAt) {
        db.prepare(
          `INSERT INTO vault_material (reference_id, material_version, format_version, nonce, ciphertext, created_at)
           VALUES (?, ?, 1, ?, ?, ?)`
        ).run(refId, versionNum, Buffer.alloc(12, 7), Buffer.from('TOP_SECRET_CIPHERTEXT'), AT);
      }
    };

    insertRef(copyWs.sqlite, refRotated, 1, 'active', null);
    insertRef(copyWs.sqlite, refWithdrawn, 1, 'active', null);

    insertRef(liveWs.sqlite, refRotated, 2, 'active', null);
    insertRef(liveWs.sqlite, refWithdrawn, 1, 'revoked', NOW);
    insertRef(liveWs.sqlite, refAdded, 1, 'active', null);
    liveWs.sqlite
      .prepare(
        `INSERT INTO vault_grants (
           grant_id, issuance, vault_reference_id, reference_scope, reference_owner_id, reference_generation,
           subject_summary, allowed_injection_paths, lifetime, status, created_at, schema_version
         ) VALUES (?, 'target', ?, 'workspace', ?, 1, 's', '["gateway-only"]', 'workspace', 'active', ?, 1)`
      )
      .run(grantActive, refRotated, workspaceId, AT);

    // Extract each side ONCE inside its own read transaction (never reads vault_material).
    const backupSide = readVaultRestoreSideMetadata(copyWs.tx);
    const liveSide = readVaultRestoreSideMetadata(liveWs.tx);
    expect(backupSide.references).toHaveLength(2);
    expect(liveSide.activeGrantIds).toEqual([grantActive]);
    const serialized = JSON.stringify({ backupSide, liveSide });
    expect(serialized).not.toContain('DO_NOT_LEAK_LABEL');
    expect(serialized).not.toContain('TOP_SECRET_CIPHERTEXT');
    expect(serialized).not.toContain('nonce');
    expect(serialized).not.toContain('ciphertext');

    // Pure record-level comparison works from extracted snapshots (zero live SQLite handles required).
    const compared = compareVaultReferenceMetadataSnapshots({
      backup: backupSide.references,
      live: liveSide.references,
    });
    expect(compared.readable).toBe(true);
    expect(compared.addedAfterCaptureReferenceIds).toEqual([refAdded]);
    expect(compared.rotatedAfterCaptureReferenceIds).toEqual([refRotated]);
    expect(compared.withdrawnAfterCaptureReferenceIds).toEqual([refWithdrawn]);

    const unreadable = compareVaultReferenceMetadataSnapshots({
      backup: backupSide.references,
      live: null,
    });
    expect(unreadable.readable).toBe(false);
    expect(unreadable.liveReferences).toBeNull();
    expect(unreadable.addedAfterCaptureReferenceIds).toBeNull();
  });
});
