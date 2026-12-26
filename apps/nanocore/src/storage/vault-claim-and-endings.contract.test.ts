import { randomBytes } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { OpenAICompatibleProviderError } from '../llm/openai-compatible-client.js';
import { createVaultProviderCredentialResolver } from '../providers/vault-credential-resolver.js';
import { connectorOriginForRegion } from '../runtime/action-http.js';
import {
  type CredentialHoldersInspection,
  reconcileEmergencyHolders,
} from '../vault/credential-holders.js';
import { validateGrantFieldAndDestination } from '../vault/destination.js';
import {
  encodeHolderEndProof,
  isHolderEndProofKnown,
  type ProgramHolderPlace,
  parseHolderEndProof,
  type WorkerHolderPlace,
} from '../vault/program-place.js';
import { VaultBackendError } from '../vault/vault-backend.js';
import {
  claimVaultValue,
  closeProgramHoldersByPlaceOffMain,
  closeWorkerHoldersByLaterEpochOffMain,
  ensureLegacyWorkerHoldersBackfilledOffMain,
  recordVaultHolderEndedOffMain,
  recordVaultUseDeliveredOffMain,
  resetLegacyHolderBackfillCacheForTest,
  VaultClaimError,
} from '../vault/vault-claim.js';
import {
  notifyVaultEnding,
  registerVaultEndingListener,
  setVaultEndingWaitMs,
} from '../vault/vault-endings.js';
import {
  advanceVaultReferenceOffMain,
  carryOverOpenStopWishesInTx,
  clearStopRequestedUsesOffMain,
  createVaultGrantOffMain,
  createVaultReferenceOffMain,
  createVaultUseRecordOffMain,
  editVaultReferenceOffMain,
  getVaultGrantOffMain,
  getVaultReferenceOffMain,
  getVaultUseRecordOffMain,
  hasOpenStopRequestForLaunchOffMain,
  listOpenStopRequestedUsesOffMain,
  listVaultUseRecordsOffMain,
  markUseIdsStopRequestedOffMain,
  revokeVaultReferenceOffMain,
} from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { userTarget, workspaceTarget } from './workspace-target.js';

const ADMIN_ACTOR = {
  kind: 'user' as const,
  id: 'usr_00000000-0000-7000-8000-000000000001',
};

const WORKER_PLACE: WorkerHolderPlace = {
  kind: 'worker',
  hostId: 'host-primary',
  receiptStoreId: 'a'.repeat(64),
  physicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000001',
  sandboxIncarnationId: 'sbx_00000000-0000-7000-8000-000000000001',
};

describe('Vault single-step claim, one-commit endings, holder proofs, and upgrade backfill', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    resetLegacyHolderBackfillCacheForTest();
    while (fixtures.length > 0) {
      await fixtures.pop()!.close();
    }
  });

  async function setupFixture() {
    const fixture = createStorageFixture([ADMIN_ACTOR.id]);
    fixtures.push(fixture);
    fixture.core
      .prepare(
        `INSERT OR IGNORE INTO users (id, display_name, email, status)
         VALUES (?, 'Ada', 'ada@example.com', 'active')`
      )
      .run(ADMIN_ACTOR.id);
    const unlock = createVaultUnlockState({ dataRoot: fixture.dataRoot });
    const backend = await unlock.unlock({ masterKey: randomBytes(32) });
    return { fixture, unlock, backend };
  }

  it('claims a multi-field secret atomically, enforces field and destination rules, and marks failed post-claim decryption when locked', async () => {
    const { fixture, unlock, backend } = await setupFixture();
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };
    const refId = allocateEntityId('vault');
    await backend.storeFields!(
      {
        referenceId: refId,
        declarations: [
          { id: 'username', type: 'text' },
          { id: 'token', type: 'concealed' },
        ],
        fields: [
          { id: 'username', value: 'ci-bot' },
          { id: 'token', value: 'tok-live-secret-1' },
        ],
        metadata: wsOwner,
      },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...wsOwner,
            actor: ADMIN_ACTOR,
            referenceId: refId,
            displayName: 'GitHub Tool Token',
            secretKind: 'mcp-credential',
            fields: [
              { id: 'username', type: 'text' },
              { id: 'token', type: 'concealed' },
            ],
            workersMayHold: false,
            peopleMaySee: false,
            destinations: ['https://api.github.com'],
            sealed,
          })
        ).reference
    );

    const grantId = allocateEntityId('grant');
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId,
      vaultReferenceId: refId,
      allowedInjectionPaths: ['gateway-only', 'runtime-file'],
      lifetime: 'workspace',
      field: 'token',
      destination: 'https://api.github.com',
    });

    // Matching origin and field succeeds in one storage claim.
    const claimed = await claimVaultValue({
      dataRoot: fixture.dataRoot,
      backend: unlock.backend(),
      owner: wsOwner,
      referenceId: refId,
      resolvingPath: 'grant',
      grantId,
      field: 'token',
      injectionPath: 'gateway-only',
      destination: 'HTTPS://API.GITHUB.COM:443',
      actor: ADMIN_ACTOR,
    });
    expect(claimed.value.toString('utf8')).toBe('tok-live-secret-1');
    expect(claimed.field).toEqual({ id: 'token', type: 'concealed' });
    expect(claimed.use.outcome).toBe('succeeded');
    expect(claimed.use.holderKind).toBeNull();
    expect(claimed.use.field).toBe('token');

    // Mismatched origin is refused before any bytes leave (Fact 9).
    await expect(
      claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend: unlock.backend(),
        owner: wsOwner,
        referenceId: refId,
        resolvingPath: 'grant',
        grantId,
        field: 'token',
        injectionPath: 'gateway-only',
        destination: 'https://evil.example.com',
        actor: ADMIN_ACTOR,
      })
    ).rejects.toMatchObject({ refusalCode: 'destination-mismatch' });

    // Item with workersMayHold=false and destination list refuses runtime-file.
    await expect(
      claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend: unlock.backend(),
        owner: wsOwner,
        referenceId: refId,
        resolvingPath: 'grant',
        grantId,
        field: 'token',
        injectionPath: 'runtime-file',
        target: '/run/secrets/token',
        actor: ADMIN_ACTOR,
      })
    ).rejects.toMatchObject({ refusalCode: 'workers-may-not-hold' });

    // Legacy null-destination tool-server grant is refused until re-approved (Fact 9).
    const legacyGrantId = allocateEntityId('grant');
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId: legacyGrantId,
      vaultReferenceId: refId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
      field: 'token',
    });
    await expect(
      claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend: unlock.backend(),
        owner: wsOwner,
        referenceId: refId,
        resolvingPath: 'grant',
        grantId: legacyGrantId,
        field: 'token',
        injectionPath: 'gateway-only',
        destination: 'https://api.github.com',
        actor: ADMIN_ACTOR,
      })
    ).rejects.toMatchObject({ refusalCode: 'grant-destination-missing' });

    // Locking the Vault between storage commit and decryption leaks nothing and marks the use failed.
    let failedUseId = '';
    await expect(
      claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend: unlock.backend(),
        owner: wsOwner,
        referenceId: refId,
        resolvingPath: 'grant',
        grantId,
        field: 'token',
        injectionPath: 'gateway-only',
        destination: 'https://api.github.com',
        actor: ADMIN_ACTOR,
        beforeDecrypt: (useId) => {
          failedUseId = useId;
          unlock.lock();
        },
      })
    ).rejects.toBeInstanceOf(VaultBackendError);

    const markedUse = await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, failedUseId);
    expect(markedUse?.outcome).toBe('failed');
    expect(markedUse?.failureCode).toBe('vault-locked');
    expect(markedUse?.holderKind).toBeNull();
  });

  it('refuses runtime-file, runtime-env, SSH, Kubernetes, and Google paths when an item declares a destination list (Fact 9)', async () => {
    const { fixture, unlock, backend } = await setupFixture();
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };
    const refId = allocateEntityId('vault');
    await backend.store(
      { referenceId: refId, material: '{"username":"u","password":"p"}', metadata: wsOwner },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...wsOwner,
            actor: ADMIN_ACTOR,
            referenceId: refId,
            displayName: 'Host-Restricted Secret',
            secretKind: 'github-token',
            workersMayHold: true,
            destinations: ['https://github.com'],
            sealed,
          })
        ).reference
    );
    const grantId = allocateEntityId('grant');
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId,
      vaultReferenceId: refId,
      allowedInjectionPaths: ['runtime-file', 'runtime-env', 'runtime-token', 'external-handle'],
      lifetime: 'workspace',
    });

    // Git-HTTPS helper succeeds on matching host and fails on non-matching host.
    const okGit = await claimVaultValue({
      dataRoot: fixture.dataRoot,
      backend: unlock.backend(),
      owner: wsOwner,
      referenceId: refId,
      resolvingPath: 'grant',
      grantId,
      injectionPath: 'runtime-token',
      helperProtocol: 'git',
      helperHost: 'github.com',
      actor: ADMIN_ACTOR,
    });
    expect(okGit.value.toString('utf8')).toBe('{"username":"u","password":"p"}');

    await expect(
      claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend: unlock.backend(),
        owner: wsOwner,
        referenceId: refId,
        resolvingPath: 'grant',
        grantId,
        injectionPath: 'runtime-token',
        helperProtocol: 'git',
        helperHost: 'evil.example.com',
        actor: ADMIN_ACTOR,
      })
    ).rejects.toMatchObject({ refusalCode: 'destination-mismatch' });

    // File, env, SSH signing, Kubernetes, and Google refuse any item with a destination list.
    for (const attempt of [
      { injectionPath: 'runtime-file' as const, helperProtocol: null },
      { injectionPath: 'runtime-env' as const, helperProtocol: null },
      { injectionPath: 'external-handle' as const, helperProtocol: 'ssh-agent' as const },
      { injectionPath: 'runtime-token' as const, helperProtocol: 'kubernetes' as const },
      { injectionPath: 'runtime-token' as const, helperProtocol: 'google' as const },
    ]) {
      await expect(
        claimVaultValue({
          dataRoot: fixture.dataRoot,
          backend: unlock.backend(),
          owner: wsOwner,
          referenceId: refId,
          resolvingPath: 'grant',
          grantId,
          injectionPath: attempt.injectionPath,
          helperProtocol: attempt.helperProtocol,
          actor: ADMIN_ACTOR,
        })
      ).rejects.toMatchObject({ refusalCode: 'destination-unsupported-path' });
    }
  });

  it('orders concurrent claims and endings on the single storage thread with no third outcome, including cross-DB User shares (Fact 8)', async () => {
    const { fixture, unlock, backend } = await setupFixture();
    const userOwner = { ownerScope: 'user' as const, userId: ADMIN_ACTOR.id };
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };

    // Create User item and a share bound to the User's real membership_id in the Workspace.
    const refId = allocateEntityId('vault');
    await backend.store(
      { referenceId: refId, material: 'user-shared-secret', metadata: userOwner },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...userOwner,
            actor: ADMIN_ACTOR,
            referenceId: refId,
            displayName: 'Personal Shared Key',
            secretKind: 'custom',
            workersMayHold: true,
            sealed,
          })
        ).reference
    );

    const memberRow = fixture.workspace
      .prepare('SELECT membership_id FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get(fixture.workspaceId, ADMIN_ACTOR.id) as { readonly membership_id: string };
    const shareId = 'shr_00000000-0000-7000-8000-000000000001';
    const uTarget = userTarget(fixture.dataRoot, ADMIN_ACTOR.id);
    // Insert share row in User DB via raw sqlite after flushing open handle, then reopen through worker.
    await getCoreStorageClient(fixture.dataRoot).closeDb(uTarget.dbKey);
    const { default: Database } = await import('better-sqlite3');
    const userDb = new Database(uTarget.dbPath);
    userDb
      .prepare(
        `INSERT INTO vault_shares (share_id, vault_reference_id, workspace_id, audience, workers_may_hold, membership_id, created_at)
         VALUES (?, ?, ?, 'own-work', 1, ?, ?)`
      )
      .run(
        shareId,
        refId,
        fixture.workspaceId,
        memberRow.membership_id,
        '2026-12-26T00:00:00.000Z'
      );
    userDb.close();

    const grantId = allocateEntityId('grant');
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId,
      vaultReferenceId: refId,
      referenceOrigin: { scope: 'user', id: ADMIN_ACTOR.id, generation: 1 },
      allowedInjectionPaths: ['runtime-file'],
      lifetime: 'workspace',
      shareId,
    });

    // Race 6 concurrent claims against a withdrawal of the User item in the User DB.
    const launchBase = 'launch_00000000-0000-7000-8000-00000000000';
    let revokingAt = '';
    const results = await Promise.allSettled([
      claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend: unlock.backend(),
        owner: userOwner,
        consumerWorkspaceId: fixture.workspaceId,
        grantOwnerScope: 'workspace',
        referenceId: refId,
        resolvingPath: 'grant',
        grantId,
        injectionPath: 'runtime-file',
        target: '/run/secrets/s',
        launchId: `${launchBase}1`,
        responsibleUserId: ADMIN_ACTOR.id,
        holderKind: 'worker',
        holderId: `${launchBase}1`,
        holderPlace: WORKER_PLACE,
        now: () => '2026-12-26T00:01:00.000Z',
      }),
      (async () => {
        revokingAt = '2026-12-26T00:01:00.001Z';
        return revokeVaultReferenceOffMain(fixture.dataRoot, {
          owner: userOwner,
          actor: ADMIN_ACTOR,
          referenceId: refId,
          now: revokingAt,
        });
      })(),
      claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend: unlock.backend(),
        owner: userOwner,
        consumerWorkspaceId: fixture.workspaceId,
        grantOwnerScope: 'workspace',
        referenceId: refId,
        resolvingPath: 'grant',
        grantId,
        injectionPath: 'runtime-file',
        target: '/run/secrets/s',
        launchId: `${launchBase}2`,
        responsibleUserId: ADMIN_ACTOR.id,
        holderKind: 'worker',
        holderId: `${launchBase}2`,
        holderPlace: WORKER_PLACE,
        now: () => '2026-12-26T00:01:00.002Z',
      }),
    ]);

    expect(results[1]!.status).toBe('fulfilled');
    const uses = await listVaultUseRecordsOffMain(fixture.dataRoot, userOwner, {
      vaultReferenceId: refId,
    });
    const succeeded = uses.filter((u) => u.outcome === 'succeeded');
    // Every succeeded claim wrote its use record in the User DB BEFORE the revocation; no claim after revocation succeeded.
    for (const use of succeeded) {
      expect(use.ownerScope).toBe('user');
      expect(use.consumerWorkspaceId).toBe(fixture.workspaceId);
      expect(use.shareId).toBe(shareId);
      expect(use.holderKind).toBe('worker');
      expect(use.usedAt <= revokingAt).toBe(true);
    }
    // Any claim queued after the withdrawal was refused.
    expect(results[2]!.status).toBe('rejected');
    if (results[2]!.status === 'rejected') {
      expect(results[2]!.reason).toBeInstanceOf(VaultClaimError);
      expect((results[2]!.reason as VaultClaimError).refusalCode).toBe('reference-revoked');
    }
  });

  it('preserves stop_requested_at when recording holder_ended_at, closes holders by later Epoch (same receiptStoreId only) and by program place (never restored), and refuses unknown proofs', async () => {
    const { fixture, unlock, backend } = await setupFixture();
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };
    const refId = allocateEntityId('vault');
    await backend.store(
      { referenceId: refId, material: 'worker-secret', metadata: wsOwner },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...wsOwner,
            actor: ADMIN_ACTOR,
            referenceId: refId,
            displayName: 'Worker Secret',
            secretKind: 'custom',
            workersMayHold: true,
            sealed,
          })
        ).reference
    );
    const grantId = allocateEntityId('grant');
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId,
      vaultReferenceId: refId,
      allowedInjectionPaths: ['runtime-file'],
      lifetime: 'workspace',
    });

    const launchId = 'launch_00000000-0000-7000-8000-000000000010';
    const claimed = await claimVaultValue({
      dataRoot: fixture.dataRoot,
      backend: unlock.backend(),
      owner: wsOwner,
      referenceId: refId,
      resolvingPath: 'grant',
      grantId,
      injectionPath: 'runtime-file',
      target: '/run/secrets/s',
      launchId,
      holderKind: 'worker',
      holderId: launchId,
      holderPlace: WORKER_PLACE,
      actor: ADMIN_ACTOR,
    });

    // Stamp delivery proof and emergency stop wish.
    await recordVaultUseDeliveredOffMain(fixture.dataRoot, wsOwner, {
      useIds: [claimed.use.useId],
      deliveredAt: '2026-12-26T00:05:00.000Z',
      deliveryProof: { kind: 'host-file', path: '/run/secrets/s' },
    });
    await markUseIdsStopRequestedOffMain(
      fixture.dataRoot,
      wsOwner,
      [claimed.use.useId],
      '2026-12-26T00:06:00.000Z'
    );

    // Open stop wish blocks any new claim on the same launch.
    expect(
      await hasOpenStopRequestForLaunchOffMain(fixture.dataRoot, {
        workspaceId: fixture.workspaceId,
        launchId,
      })
    ).toBe(true);
    await expect(
      claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend: unlock.backend(),
        owner: wsOwner,
        referenceId: refId,
        resolvingPath: 'grant',
        grantId,
        injectionPath: 'runtime-file',
        target: '/run/secrets/s',
        launchId,
        holderKind: 'worker',
        holderId: launchId,
        holderPlace: WORKER_PLACE,
        actor: ADMIN_ACTOR,
      })
    ).rejects.toMatchObject({ refusalCode: 'launch-stop-requested' });

    // A later Epoch on a DIFFERENT receiptStoreId (same Host name on another computer) closes NOTHING (Fact 20).
    const wrongComputer = await closeWorkerHoldersByLaterEpochOffMain(fixture.dataRoot, {
      hostId: WORKER_PLACE.hostId,
      receiptStoreId: 'b'.repeat(64),
      newPhysicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000002',
    });
    expect(wrongComputer.endedCount).toBe(0);

    // A later Epoch on the SAME hostId + receiptStoreId closes the holder AND preserves stop_requested_at!
    const sameComputer = await closeWorkerHoldersByLaterEpochOffMain(fixture.dataRoot, {
      hostId: WORKER_PLACE.hostId,
      receiptStoreId: WORKER_PLACE.receiptStoreId,
      newPhysicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000002',
      endedAt: '2026-12-26T00:07:00.000Z',
    });
    expect(sameComputer.endedCount).toBe(1);

    const afterEnd = await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, claimed.use.useId);
    expect(afterEnd?.stopRequestedAt).toBe('2026-12-26T00:06:00.000Z');
    expect(afterEnd?.holderEndedAt).toBe('2026-12-26T00:07:00.000Z');
    expect(afterEnd?.holderEndProof).toBe('later-epoch');
    expect(afterEnd?.deliveredAt).toBe('2026-12-26T00:05:00.000Z');
    expect(
      await hasOpenStopRequestForLaunchOffMain(fixture.dataRoot, {
        workspaceId: fixture.workspaceId,
        launchId,
      })
    ).toBe(false);
    expect((await listOpenStopRequestedUsesOffMain(fixture.dataRoot)).uses).toHaveLength(0);

    // clearStopRequestedUsesOffMain ALSO preserves stop_requested_at and writes holder_ended_at + proof.
    const launch2 = 'launch_00000000-0000-7000-8000-000000000011';
    const claimed2 = await claimVaultValue({
      dataRoot: fixture.dataRoot,
      backend: unlock.backend(),
      owner: wsOwner,
      referenceId: refId,
      resolvingPath: 'grant',
      grantId,
      injectionPath: 'runtime-file',
      launchId: launch2,
      holderKind: 'worker',
      holderId: launch2,
      holderPlace: WORKER_PLACE,
    });
    await markUseIdsStopRequestedOffMain(
      fixture.dataRoot,
      wsOwner,
      [claimed2.use.useId],
      '2026-12-26T00:08:00.000Z'
    );
    await clearStopRequestedUsesOffMain(fixture.dataRoot, wsOwner, [launch2], {
      endedAt: '2026-12-26T00:09:00.000Z',
      proof: { kind: 'release' },
    });
    const afterClear = await getVaultUseRecordOffMain(
      fixture.dataRoot,
      wsOwner,
      claimed2.use.useId
    );
    expect(afterClear?.stopRequestedAt).toBe('2026-12-26T00:08:00.000Z');
    expect(afterClear?.holderEndedAt).toBe('2026-12-26T00:09:00.000Z');
    expect(afterClear?.holderEndProof).toBe('release');

    // Program place closes ordinary program holders on container restart, never restored ones.
    const oldPlace: ProgramHolderPlace = {
      kind: 'program',
      bootId: 'boot-1',
      pidNamespace: 'pid:[100]',
      initStartTime: '1',
    };
    const restoredPlace: ProgramHolderPlace = { ...oldPlace, restoreId: 'rst_1' };
    const newPlace: ProgramHolderPlace = {
      kind: 'program',
      bootId: 'boot-1',
      pidNamespace: 'pid:[200]',
      initStartTime: '2',
    };
    const progNormal = allocateEntityId('vu');
    const progRestored = allocateEntityId('vu');
    await createVaultUseRecordOffMain(fixture.dataRoot, {
      useId: progNormal,
      ownerScope: 'workspace',
      workspaceId: fixture.workspaceId,
      vaultReferenceId: refId,
      materialVersion: 1,
      resolvingPath: 'grant',
      grantId,
      outcome: 'succeeded',
      usedAt: '2026-12-26T00:10:00.000Z',
      holderKind: 'program',
      holderId: 'sess-1',
      holderPlace: oldPlace,
    });
    await createVaultUseRecordOffMain(fixture.dataRoot, {
      useId: progRestored,
      ownerScope: 'workspace',
      workspaceId: fixture.workspaceId,
      vaultReferenceId: refId,
      materialVersion: 1,
      resolvingPath: 'grant',
      grantId,
      outcome: 'succeeded',
      usedAt: '2026-12-26T00:10:00.000Z',
      holderKind: 'program',
      holderId: 'sess-2',
      holderPlace: restoredPlace,
    });
    const closed = await closeProgramHoldersByPlaceOffMain(
      fixture.dataRoot,
      newPlace,
      '2026-12-26T00:11:00.000Z'
    );
    expect(closed.endedCount).toBe(1);
    expect(
      (await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, progNormal))?.holderEndProof
    ).toBe('place');
    expect(
      (await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, progRestored))?.holderEndedAt
    ).toBeNull();

    // Declared proof encodes actor and parses back; unknown proof stays open.
    const declaredStr = encodeHolderEndProof({ kind: 'declared', by: ADMIN_ACTOR });
    expect(parseHolderEndProof(declaredStr)).toEqual({ kind: 'declared', by: ADMIN_ACTOR });
    expect(isHolderEndProofKnown('2026-12-26T00:12:00.000Z', declaredStr)).toBe(true);
    expect(isHolderEndProofKnown('2026-12-26T00:12:00.000Z', 'future-unknown-proof')).toBe(false);
    await recordVaultHolderEndedOffMain(fixture.dataRoot, wsOwner, {
      mode: 'use-ids',
      useIds: [progRestored],
      endedAt: '2026-12-26T00:12:00.000Z',
      proof: { kind: 'declared', by: ADMIN_ACTOR },
    });
    expect(
      parseHolderEndProof(
        (await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, progRestored))?.holderEndProof
      )
    ).toEqual({ kind: 'declared', by: ADMIN_ACTOR });
  });

  it('narrows item limits without a new value, refuses widening without full replacement, and ends grants when replacing an expired item (Fact 7)', async () => {
    const { fixture, backend } = await setupFixture();
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };
    const refId = allocateEntityId('vault');
    const created = await backend.store(
      { referenceId: refId, material: 'initial-v1', metadata: wsOwner },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...wsOwner,
            actor: ADMIN_ACTOR,
            referenceId: refId,
            displayName: 'Editable Key',
            secretKind: 'custom',
            workersMayHold: true,
            peopleMaySee: true,
            destinations: ['https://a.example.com', 'https://b.example.com'],
            expiresAt: '2026-12-26T01:00:00.000Z',
            sealed,
          })
        ).reference
    );

    // Narrowing works without a new value.
    const narrowed = await editVaultReferenceOffMain(fixture.dataRoot, {
      owner: wsOwner,
      actor: ADMIN_ACTOR,
      referenceId: refId,
      workersMayHold: false,
      peopleMaySee: false,
      destinations: ['https://a.example.com'],
      expiresAt: '2026-12-26T00:30:00.000Z',
    });
    expect(narrowed.workersMayHold).toBe(false);
    expect(narrowed.peopleMaySee).toBe(false);
    expect(narrowed.destinations).toEqual(['https://a.example.com']);
    expect(narrowed.expiresAt).toBe('2026-12-26T00:30:00.000Z');

    // Every widening attempt without full replacement is refused.
    await expect(
      editVaultReferenceOffMain(fixture.dataRoot, {
        owner: wsOwner,
        actor: ADMIN_ACTOR,
        referenceId: refId,
        workersMayHold: true,
      })
    ).rejects.toThrow();
    await expect(
      editVaultReferenceOffMain(fixture.dataRoot, {
        owner: wsOwner,
        actor: ADMIN_ACTOR,
        referenceId: refId,
        peopleMaySee: true,
      })
    ).rejects.toThrow();
    await expect(
      editVaultReferenceOffMain(fixture.dataRoot, {
        owner: wsOwner,
        actor: ADMIN_ACTOR,
        referenceId: refId,
        destinations: ['https://a.example.com', 'https://b.example.com'],
      })
    ).rejects.toThrow();
    await expect(
      editVaultReferenceOffMain(fixture.dataRoot, {
        owner: wsOwner,
        actor: ADMIN_ACTOR,
        referenceId: refId,
        expiresAt: '2026-12-26T02:00:00.000Z',
      })
    ).rejects.toThrow();

    // Create a grant before expiry, then replace the item AFTER expiry with wider limits.
    const grantId = allocateEntityId('grant');
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId,
      vaultReferenceId: refId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
      destination: 'https://a.example.com',
    });

    const replaced = await backend.rotate(
      { reference: { ...created, currentVersion: 1 }, material: 'fresh-v2' },
      async (version, sealed) =>
        advanceVaultReferenceOffMain(fixture.dataRoot, {
          owner: wsOwner,
          actor: ADMIN_ACTOR,
          referenceId: refId,
          currentVersion: version,
          expectedWriterGeneration: 0,
          sealed,
          workersMayHold: true,
          peopleMaySee: true,
          destinations: null,
          expiresAt: '2026-12-27T00:00:00.000Z',
          now: () => '2026-12-26T01:30:00.000Z',
        })
    );
    expect(replaced.currentVersion).toBe(2);
    expect(replaced.workersMayHold).toBe(true);
    expect(replaced.destinations).toBeNull();
    // Grant from before expiry was ended in the SAME transaction as replacement!
    const grantAfter = await getVaultGrantOffMain(fixture.dataRoot, wsOwner, grantId);
    expect(grantAfter?.status).toBe('revoked');
    expect(grantAfter?.endedReason).toBe('replaced-after-expiry');
  });

  it('backfills pre-upgrade non-tool Worker uses as holder_kind=unknown while keeping tool calls non-holders (Fact 21)', async () => {
    const { fixture, backend } = await setupFixture();
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };
    const refId = allocateEntityId('vault');
    await backend.store(
      { referenceId: refId, material: 'legacy-secret', metadata: wsOwner },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...wsOwner,
            actor: ADMIN_ACTOR,
            referenceId: refId,
            displayName: 'Legacy Secret',
            secretKind: 'custom',
            sealed,
          })
        ).reference
    );
    const grantId = allocateEntityId('grant');
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId,
      vaultReferenceId: refId,
      allowedInjectionPaths: ['runtime-file', 'gateway-only'],
      lifetime: 'workspace',
    });

    // Simulate two pre-upgrade rows: one Worker file use (no capability_call_id), one tool call (with capability_call_id).
    const workerUseId = allocateEntityId('vu');
    const toolUseId = allocateEntityId('vu');
    const legacyLaunchId = 'launch_00000000-0000-7000-8000-000000000099';
    await createVaultUseRecordOffMain(fixture.dataRoot, {
      useId: workerUseId,
      ownerScope: 'workspace',
      workspaceId: fixture.workspaceId,
      vaultReferenceId: refId,
      materialVersion: 1,
      resolvingPath: 'grant',
      grantId,
      launchId: legacyLaunchId,
      outcome: 'succeeded',
      usedAt: '2026-12-25T10:00:00.000Z',
    });
    await createVaultUseRecordOffMain(fixture.dataRoot, {
      useId: toolUseId,
      ownerScope: 'workspace',
      workspaceId: fixture.workspaceId,
      vaultReferenceId: refId,
      materialVersion: 1,
      resolvingPath: 'grant',
      grantId,
      launchId: legacyLaunchId,
      capabilityCallId: 'cap_00000000-0000-7000-8000-000000000099',
      outcome: 'succeeded',
      usedAt: '2026-12-25T10:01:00.000Z',
    });

    const res = await ensureLegacyWorkerHoldersBackfilledOffMain(fixture.dataRoot, wsOwner);
    expect(res.markedUnknown).toBe(1);

    const workerUse = await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, workerUseId);
    const toolUse = await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, toolUseId);
    expect(workerUse?.holderKind).toBe('unknown');
    expect(toolUse?.holderKind).toBeNull();
  });

  it('refuses provider key claims until an open whole-deployment restore is confirmed (Fact 18)', async () => {
    const { fixture, unlock, backend } = await setupFixture();
    const serverOwner = { ownerScope: 'server' as const };
    const refId = allocateEntityId('vault');
    await backend.store(
      { referenceId: refId, material: 'provider-key-example-1', metadata: serverOwner },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...serverOwner,
            actor: ADMIN_ACTOR,
            referenceId: refId,
            displayName: 'OpenAI Key',
            secretKind: 'provider-api-key',
            sealed,
          })
        ).reference
    );

    // Insert an unconfirmed whole restore row in Core DB.
    fixture.core
      .prepare(
        `INSERT INTO vault_restores (restore_id, kind, workspace_id, backup_id, backup_started_at, restored_at, unreadable_owners_json)
         VALUES ('rst_whole_1', 'whole', NULL, 'bkp_1', '2026-12-26T00:00:00.000Z', '2026-12-26T00:05:00.000Z', '[]')`
      )
      .run();

    // Provider claim is refused until administrator confirms the whole restore.
    await expect(
      claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend: unlock.backend(),
        owner: serverOwner,
        referenceId: refId,
        resolvingPath: 'provider',
        destination: 'https://api.openai.com',
      })
    ).rejects.toMatchObject({ refusalCode: 'restore-confirmation-required' });

    // Confirm the restore -> provider claim succeeds!
    fixture.core
      .prepare(
        `UPDATE vault_restores SET confirmed_by_json = ?, confirmed_at = '2026-12-26T00:06:00.000Z'
         WHERE restore_id = 'rst_whole_1'`
      )
      .run(JSON.stringify(ADMIN_ACTOR));

    const claimed = await claimVaultValue({
      dataRoot: fixture.dataRoot,
      backend: unlock.backend(),
      owner: serverOwner,
      referenceId: refId,
      resolvingPath: 'provider',
      destination: 'https://api.openai.com',
    });
    expect(claimed.value.toString('utf8')).toBe('provider-key-example-1');
    expect(claimed.use.resolvingPath).toBe('provider');
    expect(await getVaultReferenceOffMain(fixture.dataRoot, serverOwner, refId)).not.toBeNull();
    // Silence unused import helper check for workspaceTarget when needed by other tests.
    expect((await workspaceTarget(fixture.dataRoot, fixture.workspaceId)).scope).toBe('workspace');
  });

  it('refuses a provider API key retry immediately after withdrawal and enforces destination limits (Fact 8, A-VLT-33)', async () => {
    const { fixture, unlock, backend } = await setupFixture();
    const serverOwner = { ownerScope: 'server' as const };
    const refId = allocateEntityId('vault');
    await backend.store(
      { referenceId: refId, material: 'provider-retry-secret-value', metadata: serverOwner },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...serverOwner,
            actor: ADMIN_ACTOR,
            referenceId: refId,
            displayName: 'Anthropic Key',
            secretKind: 'provider-api-key',
            destinations: ['https://api.anthropic.com'],
            sealed,
          })
        ).reference
    );

    const resolver = createVaultProviderCredentialResolver({
      coreDb: { dataRoot: fixture.dataRoot },
      vaultBackend: () => unlock.backend(),
    });

    // Wrong destination is refused before decrypting or sending the key.
    await expect(
      resolver(`vault://${refId}`, {
        actor: ADMIN_ACTOR,
        destination: 'https://evil.example.com',
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof OpenAICompatibleProviderError && err.code === 'destination-mismatch'
    );

    // Matching origin succeeds on the first call.
    const firstValue = await resolver(`vault://${refId}`, {
      actor: ADMIN_ACTOR,
      destination: 'https://api.anthropic.com',
    });
    expect(firstValue).toBe('provider-retry-secret-value');

    // Withdraw the provider API key, then simulate a Gateway retry using the same secretRef.
    await revokeVaultReferenceOffMain(fixture.dataRoot, {
      owner: serverOwner,
      referenceId: refId,
      actor: ADMIN_ACTOR,
    });
    await expect(
      resolver(`vault://${refId}`, {
        actor: ADMIN_ACTOR,
        destination: 'https://api.anthropic.com',
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof OpenAICompatibleProviderError && err.code === 'reference-revoked'
    );
  });

  it('bounds onEnding listener wait, keeps stored end intact, and marks program holders unproved on listener timeout or failure (A-VLT-10)', async () => {
    const { fixture } = await setupFixture();
    setVaultEndingWaitMs(fixture.dataRoot, 30);
    const unsubSlow = registerVaultEndingListener(fixture.dataRoot, async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    const unsubThrow = registerVaultEndingListener(fixture.dataRoot, () => {
      throw new Error('listener boom');
    });
    try {
      const dispatch = await notifyVaultEnding(fixture.dataRoot, {
        kind: 'reference-ended',
        owner: { ownerScope: 'workspace', workspaceId: fixture.workspaceId },
        referenceId: allocateEntityId('vault'),
        outcome: 'stored',
      });
      expect(dispatch).toEqual({ allConfirmed: false, failedOrTimedOut: true });
    } finally {
      unsubSlow();
      unsubThrow();
      setVaultEndingWaitMs(fixture.dataRoot, null);
    }

    const program = { connectionId: 'conn_1', sessionId: 'sess_1' };
    const before = {
      grantIds: new Set<string>(),
      withValueLaunchIds: new Set<string>(),
      openWithValueLaunchIds: new Set<string>(),
      openSandboxesReadable: true,
      openSandboxWorkspaceIds: new Set<string>(),
      mediatedLaunchIds: new Set<string>(),
      withValuePrograms: new Map([['conn_1\0sess_1', program]]),
      withValue: { turns: [], hiddenCount: 0, complete: true, programs: [program] },
      mediated: { turns: [], hiddenCount: 0, complete: true },
      withValueTurnLaunches: new Map(),
      hiddenWithValueLaunches: new Map(),
      hiddenWithValueKeys: new Set<string>(),
      gatewayExposure: false,
      missingSession: false,
      unread: [],
    } satisfies CredentialHoldersInspection;
    const after = {
      ...before,
      withValuePrograms: new Map(),
      withValue: { turns: [], hiddenCount: 0, complete: true },
    } satisfies CredentialHoldersInspection;

    const reconciled = reconcileEmergencyHolders(before, after, new Map(), {
      stopUnavailable: false,
      stopWishMarkIncomplete: false,
      endingDispatchUnproved: true,
    });
    expect(reconciled.stoppedTurns.programs ?? []).toEqual([]);
    expect(reconciled.stoppedTurns.complete).toBe(false);
    expect(reconciled.stillMayHave.programs).toEqual([program]);
    expect(reconciled.stillMayHave.complete).toBe(false);
  });

  it('carryOverOpenStopWishesInTx preserves proved holder ends and carries open stop requests without falsely ending open wishes (A-VLT-5)', async () => {
    const { fixture } = await setupFixture();
    const { default: Database } = await import('better-sqlite3');
    const copy = new Database(':memory:');
    const replaced = new Database(':memory:');
    try {
      const ddl = fixture.workspace
        .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='vault_use_records'")
        .get() as { readonly sql: string };
      copy.exec(ddl.sql);
      replaced.exec(ddl.sql);

      const refId = allocateEntityId('vault');
      const useOpenThenEnded = allocateEntityId('vu');
      const useStillOpenStop = allocateEntityId('vu');
      const launch1 = allocateEntityId('launch');
      const launch2 = allocateEntityId('launch');
      const insertSql = `INSERT INTO vault_use_records (
        use_id, owner_scope, workspace_id, vault_reference_id, material_version,
        resolving_path, launch_id, outcome, audit_event_id, used_at, stop_requested_at,
        holder_kind, holder_id, holder_ended_at, holder_end_proof
      ) VALUES (?, 'workspace', ?, ?, 1, 'grant', ?, 'succeeded', ?, ?, ?, 'worker', ?, ?, ?)`;

      // Backup has useOpenThenEnded still open (no holder_ended_at).
      copy
        .prepare(insertSql)
        .run(
          useOpenThenEnded,
          fixture.workspaceId,
          refId,
          launch1,
          allocateEntityId('aud'),
          '2026-12-26T00:00:00.000Z',
          '2026-12-26T00:01:00.000Z',
          launch1,
          null,
          null
        );
      // Replaced live DB proved useOpenThenEnded ended, and added an open stop wish on useStillOpenStop.
      replaced
        .prepare(insertSql)
        .run(
          useOpenThenEnded,
          fixture.workspaceId,
          refId,
          launch1,
          allocateEntityId('aud'),
          '2026-12-26T00:00:00.000Z',
          '2026-12-26T00:01:00.000Z',
          launch1,
          '2026-12-26T00:02:00.000Z',
          'release'
        );
      replaced
        .prepare(insertSql)
        .run(
          useStillOpenStop,
          fixture.workspaceId,
          refId,
          launch2,
          allocateEntityId('aud'),
          '2026-12-26T00:03:00.000Z',
          '2026-12-26T00:04:00.000Z',
          launch2,
          null,
          null
        );

      const copyTx = {
        run: (sql: string, ...params: unknown[]) => copy.prepare(sql).run(...params),
        all: <T>(sql: string, ...params: unknown[]) => copy.prepare(sql).all(...params) as T[],
        get: <T>(sql: string, ...params: unknown[]) =>
          copy.prepare(sql).get(...params) as T | undefined,
      };
      const replacedTx = {
        all: <T>(sql: string, ...params: unknown[]) => replaced.prepare(sql).all(...params) as T[],
        get: <T>(sql: string, ...params: unknown[]) =>
          replaced.prepare(sql).get(...params) as T | undefined,
      };
      carryOverOpenStopWishesInTx(copyTx as never, replacedTx as never);

      const endedRow = copy
        .prepare(
          'SELECT stop_requested_at, holder_ended_at, holder_end_proof FROM vault_use_records WHERE use_id = ?'
        )
        .get(useOpenThenEnded) as {
        readonly stop_requested_at: string | null;
        readonly holder_ended_at: string | null;
        readonly holder_end_proof: string | null;
      };
      expect(endedRow).toEqual({
        stop_requested_at: '2026-12-26T00:01:00.000Z',
        holder_ended_at: '2026-12-26T00:02:00.000Z',
        holder_end_proof: 'release',
      });

      const openRow = copy
        .prepare(
          'SELECT stop_requested_at, holder_ended_at, holder_end_proof FROM vault_use_records WHERE use_id = ?'
        )
        .get(useStillOpenStop) as {
        readonly stop_requested_at: string | null;
        readonly holder_ended_at: string | null;
        readonly holder_end_proof: string | null;
      };
      expect(openRow).toEqual({
        stop_requested_at: '2026-12-26T00:04:00.000Z',
        holder_ended_at: null,
        holder_end_proof: null,
      });
    } finally {
      copy.close();
      replaced.close();
    }
  });

  it('enforces item destination list on digest-verified connector grants while still forbidding a separate grant destination (A-VLT-33)', async () => {
    const { fixture, backend } = await setupFixture();
    const serverOwner = { ownerScope: 'server' as const };
    const refId = allocateEntityId('vault');
    const created = await backend.store(
      { referenceId: refId, material: 'connector-secret-val', metadata: serverOwner },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...serverOwner,
            actor: ADMIN_ACTOR,
            referenceId: refId,
            displayName: 'EU Connector Key',
            secretKind: 'mcp-credential',
            destinations: [connectorOriginForRegion('EU')],
            sealed,
          })
        ).reference
    );

    // Matching connector region passes without requiring a separate grant destination.
    expect(
      validateGrantFieldAndDestination({
        reference: created,
        injectionPath: 'gateway-only',
        connectorDigestVerified: true,
        resolvedConnectorEndpoint: connectorOriginForRegion('EU'),
      })
    ).toEqual({ field: null, destination: null });

    // Mismatched connector region is refused by the item's destination list.
    expect(() =>
      validateGrantFieldAndDestination({
        reference: created,
        injectionPath: 'gateway-only',
        connectorDigestVerified: true,
        resolvedConnectorEndpoint: connectorOriginForRegion('US'),
      })
    ).toThrow(/allowed destinations/i);

    // Separate destination input stays refused for digest-verified connectors.
    expect(() =>
      validateGrantFieldAndDestination({
        reference: created,
        injectionPath: 'gateway-only',
        destination: connectorOriginForRegion('EU'),
        connectorDigestVerified: true,
        resolvedConnectorEndpoint: connectorOriginForRegion('EU'),
      })
    ).toThrow(/separate destination/i);
  });
});
