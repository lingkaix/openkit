import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { WORKER_CREDENTIAL_FILE_REQUIREMENT } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { OpenAICompatibleProviderError } from '../llm/openai-compatible-client.js';
import {
  createProviderCredentialAuthorityChecker,
  createVaultProviderCredentialResolver,
} from '../providers/vault-credential-resolver.js';
import { readWorkerHolderEndProofsOffMain } from '../runtime/execution-turn-storage-ops.js';
import { openWorkerSecrets, readWorkerSecretSupply } from '../runtime/worker-secrets.js';
import { reviewedStorageRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  createLocalWorkspaceFixture,
  createWorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import {
  type CredentialHoldersInspection,
  reconcileEmergencyHolders,
} from '../vault/credential-holders.js';
import { validateGrantFieldAndDestination } from '../vault/destination.js';
import { materialRefusal } from '../vault/grant-use.js';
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
  recordVaultHolderEndedOffMain,
  recordVaultUseDeliveredOffMain,
  VaultClaimError,
} from '../vault/vault-claim.js';
import {
  notifyVaultEnding,
  registerVaultEndingListener,
  setVaultEndingWaitMs,
} from '../vault/vault-endings.js';
import { settleProvedStopWishesOffMain } from '../vault/vault-stop-wishes.js';
import {
  advanceVaultReferenceOffMain,
  checkServerProviderVaultEligibilityOffMain,
  clearStopRequestedUsesOffMain,
  createVaultGrantCommandOffMain,
  createVaultGrantOffMain,
  createVaultReferenceOffMain,
  createVaultUseRecordOffMain,
  editVaultReferenceOffMain,
  getVaultGrantOffMain,
  getVaultReferenceOffMain,
  getVaultUseRecordOffMain,
  hasOpenStopRequestForLaunchOffMain,
  inspectSession,
  invalidateSession,
  listOpenStopRequestedUsesOffMain,
  listVaultGrantsOffMain,
  listVaultUseRecordsOffMain,
  markUseIdsStopRequestedOffMain,
  readVaultItem,
  revokeVaultReferenceOffMain,
} from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { writeVaultValue } from '../vault/vault-value-rows.js';
import { archiveWorkspaceOffMain } from '../workspace/workspace-lifecycle-service.js';
import { restoreWorkspaceWithChoice } from '../workspace/workspace-restore-evidence.js';
import { captureWorkspaceBackupOffMain } from '../workspace/workspace-snapshot-service.js';
import { controlStoreFor } from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from './core-write-entry.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { serverStoragePath } from './fs-layout.js';
import { applyServerOwnerJournal } from './migrate.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
} from './test-support/storage-fixture.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';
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

describe('Vault single-step claim, one-commit endings and holder proofs', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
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
    initializeFixturePolicy(fixture);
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

    // Mismatched origin is refused before any bytes leave (`A-VLT-33`).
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

    // Legacy null-destination tool-server grant is refused until re-approved (`A-VLT-33`).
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

  it('refuses runtime-file, runtime-env, SSH, Kubernetes, and Google paths when an item declares a destination list', async () => {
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
      holderKind: 'worker',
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

  it('orders concurrent claims and endings on the single storage thread with no third outcome, including cross-DB User shares', async () => {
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
    const claim = {
      dataRoot: fixture.dataRoot,
      backend: unlock.backend(),
      owner: wsOwner,
      referenceId: refId,
      resolvingPath: 'grant',
      grantId,
      injectionPath: 'runtime-file',
      target: '/run/secrets/s',
      launchId,
      holderId: launchId,
      holderPlace: WORKER_PLACE,
      actor: ADMIN_ACTOR,
    } as const;
    for (const holder of [{}, { holderKind: 'program' }] as const) {
      await expect(claimVaultValue({ ...claim, ...holder })).rejects.toMatchObject({
        refusalCode: 'holder-mismatch',
      });
    }
    const claimed = await claimVaultValue({ ...claim, holderKind: 'worker' });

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

    // A later Epoch on a DIFFERENT receiptStoreId (same Host name on another computer) closes NOTHING (`A-VLT-10`).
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
    await clearStopRequestedUsesOffMain(fixture.dataRoot, wsOwner, [claimed2.use.useId], {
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

  it('narrows item limits without a new value, refuses widening without full replacement, and ends grants when replacing an expired item', async () => {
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

  it('refuses provider key claims until an open whole-deployment restore is confirmed', async () => {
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

  it('refuses a provider API key retry immediately after withdrawal and enforces destination limits', async () => {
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

  it('restores a proved holder end and a still-open stop request made after the Workspace backup (A-VLT-5, A-VLT-30)', async () => {
    const fixture = await createWorkspaceFixture([ADMIN_ACTOR.id]);
    const { dataRoot, workspaceId } = fixture;
    const caller = {
      kind: 'user' as const,
      userId: ADMIN_ACTOR.id,
      isDeploymentAdministrator: true,
    };
    const owner = { ownerScope: 'workspace' as const, workspaceId };
    const referenceId = allocateEntityId('vault');
    const grantId = allocateEntityId('grant');
    const backupId = allocateEntityId('wsbak');
    try {
      const backend = await createVaultUnlockState({ dataRoot }).unlock({
        masterKey: randomBytes(32),
      });
      await backend.store(
        { referenceId, material: 'worker-secret', metadata: owner },
        async (_version, sealed) =>
          (
            await createVaultReferenceOffMain(dataRoot, {
              ...owner,
              actor: ADMIN_ACTOR,
              referenceId,
              displayName: 'Worker Secret',
              secretKind: 'custom',
              workersMayHold: true,
              sealed,
            })
          ).reference
      );
      await createVaultGrantOffMain(dataRoot, {
        ...owner,
        grantId,
        vaultReferenceId: referenceId,
        allowedInjectionPaths: ['runtime-file'],
        lifetime: 'workspace',
      });
      async function claimAndRequestStop(usedAt: string, requestedAt: string) {
        const launchId = allocateEntityId('launch');
        const { use } = await claimVaultValue({
          dataRoot,
          backend,
          owner,
          referenceId,
          resolvingPath: 'grant',
          grantId,
          injectionPath: 'runtime-file',
          target: '/run/secrets/s',
          launchId,
          holderKind: 'worker',
          holderId: launchId,
          holderPlace: WORKER_PLACE,
          actor: ADMIN_ACTOR,
          now: () => usedAt,
        });
        const deliveryProof = { kind: 'host-file', path: '/run/secrets/s' };
        await recordVaultUseDeliveredOffMain(dataRoot, owner, {
          useIds: [use.useId],
          deliveredAt: usedAt,
          deliveryProof,
        });
        await markUseIdsStopRequestedOffMain(dataRoot, owner, [use.useId], requestedAt);
        return {
          useId: use.useId,
          launchId,
          holderPlace: WORKER_PLACE,
          deliveredAt: usedAt,
          deliveryProof,
          stopRequestedAt: requestedAt,
        };
      }

      const first = await claimAndRequestStop(
        '2026-12-26T00:00:00.000Z',
        '2026-12-26T00:01:00.000Z'
      );
      await captureWorkspaceBackupOffMain(dataRoot, {
        caller,
        workspaceId,
        backupId,
        purpose: 'backup',
        requestId: randomUUID(),
      });
      const endedAt = '2026-12-26T00:02:00.000Z';
      await clearStopRequestedUsesOffMain(dataRoot, owner, [first.useId], {
        endedAt,
        proof: { kind: 'release' },
      });
      const later = await claimAndRequestStop(
        '2026-12-26T00:03:00.000Z',
        '2026-12-26T00:04:00.000Z'
      );
      await archiveWorkspaceOffMain(dataRoot, {
        caller,
        workspaceId,
        requestId: randomUUID(),
        modelRole: null,
      });
      const { report: restored } = await restoreWorkspaceWithChoice(dataRoot, {
        ...(await reviewedStorageRestore(dataRoot, {
          caller,
          actor: seedRestoreActor(dataRoot, caller),
          recheck: async () => {},
          workspaceId,
          backupId,
        })),
        requestId: randomUUID(),
      });
      expect(restored.disposition).toBe('restored');
      expect(await getVaultUseRecordOffMain(dataRoot, owner, first.useId)).toMatchObject({
        ...first,
        holderEndedAt: endedAt,
        holderEndProof: 'release',
      });
      expect(await getVaultUseRecordOffMain(dataRoot, owner, later.useId)).toMatchObject({
        ...later,
        holderEndedAt: null,
        holderEndProof: null,
      });
    } finally {
      await shutdownFileWorker();
      await fixture.close();
    }
  });

  it('enforces item destination list on connector grants while still forbidding a separate grant destination (A-VLT-33)', async () => {
    const { fixture, backend } = await setupFixture();
    const serverOwner = { ownerScope: 'server' as const };
    const refId = allocateEntityId('vault');
    const allowedOrigin = 'https://eu-api.example.invalid';
    const otherOrigin = 'https://us-api.example.invalid';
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
            destinations: [allowedOrigin],
            sealed,
          })
        ).reference
    );

    // Matching connector endpoint passes and derives the canonical destination origin.
    expect(
      validateGrantFieldAndDestination({
        reference: created,
        injectionPath: 'gateway-only',
        connectorEndpoint: `${allowedOrigin}/v1`,
      })
    ).toEqual({ field: null, destination: allowedOrigin });

    // Mismatched connector endpoint is refused by the item's destination list.
    expect(() =>
      validateGrantFieldAndDestination({
        reference: created,
        injectionPath: 'gateway-only',
        connectorEndpoint: `${otherOrigin}/v1`,
      })
    ).toThrow(/allowed destinations/i);

    // Separate destination input stays refused for connector grants.
    expect(() =>
      validateGrantFieldAndDestination({
        reference: created,
        injectionPath: 'gateway-only',
        destination: allowedOrigin,
        connectorEndpoint: `${allowedOrigin}/v1`,
      })
    ).toThrow(/separate destination/i);
  });

  it('non-opening provider credential authority checker enforces restore confirmation, expiry, and destination rules identically to claim', async () => {
    const { fixture, backend, unlock } = await setupFixture();
    const serverOwner = { ownerScope: 'server' as const };
    const nowIso = '2026-12-26T12:00:00.000Z';
    const checker = createProviderCredentialAuthorityChecker({
      coreDb: { dataRoot: fixture.dataRoot },
      vaultBackend: () => unlock.backend(),
      now: () => nowIso,
    });

    const storeServerItem = async (opts: {
      readonly destinations?: readonly string[] | null;
      readonly expiresAt?: string | null;
    }) => {
      const refId = allocateEntityId('vault');
      await backend.store(
        { referenceId: refId, material: `provider-key-${refId}`, metadata: serverOwner },
        async (_v, sealed) =>
          (
            await createVaultReferenceOffMain(fixture.dataRoot, {
              ...serverOwner,
              actor: ADMIN_ACTOR,
              referenceId: refId,
              displayName: 'Provider Key',
              secretKind: 'api-key',
              ...(opts.destinations !== undefined ? { destinations: opts.destinations } : {}),
              ...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
              sealed,
            })
          ).reference
      );
      return `vault://${refId}`;
    };

    const validRef = await storeServerItem({
      destinations: ['https://api.allowed.example'],
      expiresAt: '2026-12-27T00:00:00.000Z',
    });
    const expiredRef = await storeServerItem({
      expiresAt: '2026-12-26T11:59:59.000Z',
    });
    const emptyDestRef = await storeServerItem({
      destinations: [],
    });

    // 1. Matching destination on active non-expired item passes.
    expect(await checker(validRef, { destination: 'https://api.allowed.example' })).toEqual({
      authorized: true,
    });

    // 2. Omitted or mismatched destination refuses with destination-mismatch.
    expect(await checker(validRef)).toEqual({
      authorized: false,
      code: 'destination-mismatch',
    });
    expect(await checker(validRef, { destination: 'https://api.other.example' })).toEqual({
      authorized: false,
      code: 'destination-mismatch',
    });

    // 3. Empty destination list refuses even when a destination is supplied.
    expect(await checker(emptyDestRef, { destination: 'https://api.allowed.example' })).toEqual({
      authorized: false,
      code: 'destination-mismatch',
    });

    // 4. Expired item refuses with reference-expired.
    expect(await checker(expiredRef)).toEqual({
      authorized: false,
      code: 'reference-expired',
    });

    // 5. Unconfirmed whole-deployment restore refuses with restore-confirmation-required until confirmed.
    fixture.core
      .prepare(
        `INSERT INTO vault_restores (restore_id, kind, workspace_id, backup_id, backup_started_at, restored_at, unreadable_owners_json)
         VALUES ('vrest_provider_meta_1', 'whole', NULL, 'bak_meta_1', '2026-12-26T00:00:00.000Z', '2026-12-26T00:05:00.000Z', '[]')`
      )
      .run();
    expect(await checker(validRef, { destination: 'https://api.allowed.example' })).toEqual({
      authorized: false,
      code: 'restore-confirmation-required',
    });

    fixture.core
      .prepare(
        `UPDATE vault_restores SET confirmed_by_json = ?, confirmed_at = '2026-12-26T00:06:00.000Z'
         WHERE restore_id = 'vrest_provider_meta_1'`
      )
      .run(JSON.stringify(ADMIN_ACTOR));
    expect(await checker(validRef, { destination: 'https://api.allowed.example' })).toEqual({
      authorized: true,
    });
  });

  it('requires positive release or later-epoch proof to settle stop wishes and reconciles missed proved Worker ends on read while keeping unproved uses open (A-VLT-10, A-VLT-22)', async () => {
    const { fixture, backend } = await setupFixture();
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };

    // Initialize nanohost.sqlite with retained release coverage and physical epoch fencing records.
    const nhPath = serverStoragePath(fixture.dataRoot, 'nanohost');
    mkdirSync(dirname(nhPath), { recursive: true });
    const nh = new Database(nhPath);
    try {
      applyServerOwnerJournal(nh, 'nanohost', () => new Database(':memory:'));
      nh.pragma('foreign_keys = OFF');

      const refId = allocateEntityId('vault');
      const grantId = allocateEntityId('grant');
      await backend.store(
        { referenceId: refId, material: 'worker-proof-secret', metadata: wsOwner },
        async (_v, sealed) =>
          (
            await createVaultReferenceOffMain(fixture.dataRoot, {
              ...wsOwner,
              actor: ADMIN_ACTOR,
              referenceId: refId,
              displayName: 'Worker Proof Secret',
              secretKind: 'api-key',
              workersMayHold: true,
              sealed,
            })
          ).reference
      );
      await createVaultGrantOffMain(fixture.dataRoot, {
        ...wsOwner,
        grantId,
        vaultReferenceId: refId,
        allowedInjectionPaths: ['runtime-file'],
        lifetime: 'workspace',
      });

      const receiptStoreA = 'a'.repeat(64);
      const receiptStoreB = 'b'.repeat(64);
      const epoch1 = 'hepoch_00000000-0000-7000-8000-000000000101';
      const epoch2 = 'hepoch_00000000-0000-7000-8000-000000000102';
      const epochUnfenced = 'hepoch_00000000-0000-7000-8000-000000000103';

      nh.prepare(
        `INSERT INTO nanohost_runtime_targets (
           target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
           ready, fresh_empty, physical_epoch, receipt_store_id, observed_at, slot_count,
           last_fresh_ready_at, lifecycle_state, reattach_pending
         ) VALUES (?, 'id-1', 'dep-1', 2, 1, 1, 1, ?, ?, '2026-12-26T00:10:00.000Z', 4, '2026-12-26T00:10:00.000Z', 'Online', 0)`
      ).run('host-1', epoch2, receiptStoreA);
      nh.prepare(
        `INSERT INTO nanohost_physical_epochs (
           deployment_id, runtime_target_id, physical_epoch, closed_up_to_generation, fenced_by_epoch, fence_proof_ref
         ) VALUES ('dep-1', 'host-1', ?, 1, ?, 'fence-ref-1')`
      ).run(epoch1, epoch2);
      nh.prepare(
        `INSERT INTO nanohost_physical_epochs (
           deployment_id, runtime_target_id, physical_epoch, closed_up_to_generation, fenced_by_epoch, fence_proof_ref
         ) VALUES ('dep-1', 'host-2', ?, 1, NULL, NULL)`
      ).run(epochUnfenced);

      const sbxReleased = 'sbxi_00000000-0000-7000-8000-000000000201';
      const sbxFenced = 'sbxi_00000000-0000-7000-8000-000000000202';
      const launchUnprovedWish = allocateEntityId('launch');
      const launchReleasedNormal = allocateEntityId('launch');
      const launchLaterEpochNormal = allocateEntityId('launch');
      const launchOtherStore = allocateEntityId('launch');
      const launchHostFenced = allocateEntityId('launch');
      const launchAlreadyRecorded = allocateEntityId('launch');

      // Stopped Sandbox with exact-stop positive release proof (simulating interruption between
      // complete-stop and recordVaultHolderEndedOffMain on a normal use without a stop wish).
      nh.prepare(
        `INSERT INTO sandbox_runtime_records (
           sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
           sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest,
           environment_class, max_open_sessions, max_harnesses, max_active_turns,
           lifecycle_state, health_state, drain_state, cleanup_state, created_at, updated_at
         ) VALUES (?, 'host-2', ?, 'bind-rel', 'ibind-rel', 'compat', 'sha256:${'1'.repeat(64)}',
           'default', 2, 2, 1, 'stopped', 'ready', 'accepting', 'clean', '2026-12-26T00:00:00.000Z', '2026-12-26T00:05:00.000Z')`
      ).run(sbxReleased, epochUnfenced);
      nh.prepare(
        `INSERT INTO worker_retirement_coverage (retirement_ref, member_key, physical_key, record_json, schema_version)
         VALUES (?, 'original', ?, ?, 1)`
      ).run(
        `sbx-release:${sbxReleased}`,
        sbxReleased,
        JSON.stringify({
          schemaVersion: 1,
          sandboxRuntimeId: sbxReleased,
          originPhysicalEpoch: epochUnfenced,
          stopProofKind: 'exact-stop',
          committedAt: '2026-12-26T00:05:00.000Z',
        })
      );
      nh.prepare(
        `INSERT INTO worker_retirement_coverage (retirement_ref, member_key, physical_key, record_json, schema_version)
         VALUES (?, 'member:att-rel:pkg-rel', ?, ?, 1)`
      ).run(
        `sbx-release:${sbxReleased}`,
        sbxReleased,
        JSON.stringify({ launchId: launchReleasedNormal })
      );

      // Stopped Sandbox with host-fenced only: NOT positive proof of Worker end (A-VLT-22).
      nh.prepare(
        `INSERT INTO sandbox_runtime_records (
           sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
           sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest,
           environment_class, max_open_sessions, max_harnesses, max_active_turns,
           lifecycle_state, health_state, drain_state, cleanup_state, created_at, updated_at
         ) VALUES (?, 'host-2', ?, 'bind-fen', 'ibind-fen', 'compat', 'sha256:${'2'.repeat(64)}',
           'default', 2, 2, 1, 'stopped', 'unknown', 'draining', 'clean', '2026-12-26T00:00:00.000Z', '2026-12-26T00:06:00.000Z')`
      ).run(sbxFenced, epochUnfenced);
      nh.prepare(
        `INSERT INTO worker_retirement_coverage (retirement_ref, member_key, physical_key, record_json, schema_version)
         VALUES (?, 'original', ?, ?, 1)`
      ).run(
        `sbx-release:${sbxFenced}`,
        sbxFenced,
        JSON.stringify({
          schemaVersion: 1,
          sandboxRuntimeId: sbxFenced,
          originPhysicalEpoch: epochUnfenced,
          stopProofKind: 'host-fenced',
          committedAt: '2026-12-26T00:06:00.000Z',
        })
      );
      nh.prepare(
        `INSERT INTO worker_retirement_coverage (retirement_ref, member_key, physical_key, record_json, schema_version)
         VALUES (?, 'member:att-fen:pkg-fen', ?, ?, 1)`
      ).run(`sbx-release:${sbxFenced}`, sbxFenced, JSON.stringify({ launchId: launchHostFenced }));
      nh.pragma('wal_checkpoint(TRUNCATE)');

      const useUnprovedWish = allocateEntityId('vu');
      const useReleasedNormal = allocateEntityId('vu');
      const useLaterEpochNormal = allocateEntityId('vu');
      const useOtherStore = allocateEntityId('vu');
      const useHostFenced = allocateEntityId('vu');
      const useAlreadyRecorded = allocateEntityId('vu');

      await createVaultUseRecordOffMain(fixture.dataRoot, {
        useId: useUnprovedWish,
        ...wsOwner,
        vaultReferenceId: refId,
        materialVersion: 1,
        resolvingPath: 'grant',
        grantId,
        launchId: launchUnprovedWish,
        outcome: 'succeeded',
        usedAt: '2026-12-26T00:01:00.000Z',
        stopRequestedAt: '2026-12-26T00:02:00.000Z',
        holderKind: 'worker',
        holderId: launchUnprovedWish,
        holderPlace: {
          kind: 'worker',
          hostId: 'host-2',
          receiptStoreId: receiptStoreA,
          physicalEpoch: epochUnfenced,
          sandboxIncarnationId: 'sbxi_00000000-0000-7000-8000-000000000299',
        },
      });
      await createVaultUseRecordOffMain(fixture.dataRoot, {
        useId: useReleasedNormal,
        ...wsOwner,
        vaultReferenceId: refId,
        materialVersion: 1,
        resolvingPath: 'grant',
        grantId,
        launchId: launchReleasedNormal,
        outcome: 'succeeded',
        usedAt: '2026-12-26T00:01:00.000Z',
        holderKind: 'worker',
        holderId: launchReleasedNormal,
        holderPlace: {
          kind: 'worker',
          hostId: 'host-2',
          receiptStoreId: receiptStoreA,
          physicalEpoch: epochUnfenced,
          sandboxIncarnationId: sbxReleased,
        },
      });
      await createVaultUseRecordOffMain(fixture.dataRoot, {
        useId: useLaterEpochNormal,
        ...wsOwner,
        vaultReferenceId: refId,
        materialVersion: 1,
        resolvingPath: 'grant',
        grantId,
        launchId: launchLaterEpochNormal,
        outcome: 'succeeded',
        usedAt: '2026-12-26T00:01:00.000Z',
        holderKind: 'worker',
        holderId: launchLaterEpochNormal,
        holderPlace: {
          kind: 'worker',
          hostId: 'host-1',
          receiptStoreId: receiptStoreA,
          physicalEpoch: epoch1,
          sandboxIncarnationId: 'sbxi_00000000-0000-7000-8000-000000000203',
        },
      });
      await createVaultUseRecordOffMain(fixture.dataRoot, {
        useId: useOtherStore,
        ...wsOwner,
        vaultReferenceId: refId,
        materialVersion: 1,
        resolvingPath: 'grant',
        grantId,
        launchId: launchOtherStore,
        outcome: 'succeeded',
        usedAt: '2026-12-26T00:01:00.000Z',
        holderKind: 'worker',
        holderId: launchOtherStore,
        holderPlace: {
          kind: 'worker',
          hostId: 'host-1',
          receiptStoreId: receiptStoreB,
          physicalEpoch: epoch1,
          sandboxIncarnationId: 'sbxi_00000000-0000-7000-8000-000000000204',
        },
      });
      await createVaultUseRecordOffMain(fixture.dataRoot, {
        useId: useHostFenced,
        ...wsOwner,
        vaultReferenceId: refId,
        materialVersion: 1,
        resolvingPath: 'grant',
        grantId,
        launchId: launchHostFenced,
        outcome: 'succeeded',
        usedAt: '2026-12-26T00:01:00.000Z',
        holderKind: 'worker',
        holderId: launchHostFenced,
        holderPlace: {
          kind: 'worker',
          hostId: 'host-2',
          receiptStoreId: receiptStoreA,
          physicalEpoch: epochUnfenced,
          sandboxIncarnationId: sbxFenced,
        },
      });
      const declaredProof = encodeHolderEndProof({ kind: 'declared', by: ADMIN_ACTOR });
      await createVaultUseRecordOffMain(fixture.dataRoot, {
        useId: useAlreadyRecorded,
        ...wsOwner,
        vaultReferenceId: refId,
        materialVersion: 1,
        resolvingPath: 'grant',
        grantId,
        launchId: launchAlreadyRecorded,
        outcome: 'succeeded',
        usedAt: '2026-12-26T00:01:00.000Z',
        holderKind: 'worker',
        holderId: launchAlreadyRecorded,
        holderPlace: {
          kind: 'worker',
          hostId: 'host-2',
          receiptStoreId: receiptStoreA,
          physicalEpoch: epochUnfenced,
          sandboxIncarnationId: sbxReleased,
        },
        holderEndedAt: '2026-12-26T00:04:00.000Z',
        holderEndProof: declaredProof,
      });

      // (a) Absence from an earlier open-Sandbox snapshot without positive proof MUST NOT settle a stop wish.
      const openWishes = await listOpenStopRequestedUsesOffMain(fixture.dataRoot);
      const settledWithoutProof = await settleProvedStopWishesOffMain(fixture.dataRoot, {
        openUses: openWishes.uses,
        openSandboxLaunches: new Set(),
        activeStopWaits: new Set(),
        provedEnds: new Map(),
        emitDelayedAudit: false,
      });
      expect(settledWithoutProof.settledLaunchIds).toEqual([]);
      expect(
        (await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, useUnprovedWish))?.holderEndedAt
      ).toBeNull();

      // (b)-(d) Reading uses reconciles proved release and later-epoch ends on normal uses,
      // preserves already-recorded proof, and keeps unproved / host-fenced / different-receipt-store uses open.
      const listed = await listVaultUseRecordsOffMain(fixture.dataRoot, wsOwner, {
        vaultReferenceId: refId,
      });
      const byId = new Map(listed.map((row) => [row.useId, row]));

      expect(byId.get(useReleasedNormal)).toMatchObject({
        holderEndedAt: '2026-12-26T00:05:00.000Z',
        holderEndProof: 'release',
      });
      expect(byId.get(useLaterEpochNormal)).toMatchObject({
        holderEndedAt: '2026-12-26T00:10:00.000Z',
        holderEndProof: 'later-epoch',
      });
      expect(byId.get(useAlreadyRecorded)).toMatchObject({
        holderEndedAt: '2026-12-26T00:04:00.000Z',
        holderEndProof: declaredProof,
      });
      expect(byId.get(useUnprovedWish)?.holderEndedAt).toBeNull();
      expect(byId.get(useOtherStore)?.holderEndedAt).toBeNull();
      expect(byId.get(useHostFenced)?.holderEndedAt).toBeNull();
    } finally {
      nh.close();
    }
  });

  it('revoking a reference revokes active grants and refuses subsequent grant creation on the withdrawn item', async () => {
    const { fixture, backend } = await setupFixture();
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };
    const refId = allocateEntityId('vault');
    const grantId = allocateEntityId('grant');

    await backend.store(
      { referenceId: refId, material: 'revoked-ref-grant-check', metadata: wsOwner },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...wsOwner,
            actor: ADMIN_ACTOR,
            referenceId: refId,
            displayName: 'Withdrawable Key',
            secretKind: 'api-key',
            sealed,
          })
        ).reference
    );
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId,
      vaultReferenceId: refId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
    });

    await revokeVaultReferenceOffMain(fixture.dataRoot, {
      actor: ADMIN_ACTOR,
      referenceId: refId,
      owner: wsOwner,
    });

    expect((await getVaultGrantOffMain(fixture.dataRoot, wsOwner, grantId))?.status).toBe(
      'revoked'
    );
    expect((await getVaultReferenceOffMain(fixture.dataRoot, wsOwner, refId))?.status).toBe(
      'revoked'
    );
    await expect(
      createVaultGrantOffMain(fixture.dataRoot, {
        ...wsOwner,
        grantId: allocateEntityId('grant'),
        vaultReferenceId: refId,
        allowedInjectionPaths: ['gateway-only'],
        lifetime: 'workspace',
      })
    ).rejects.toMatchObject({ code: 'vault_reference_inactive' });
  });

  it('preserves arbitrary binary file bytes byte-for-byte across initial Worker file delivery and file replacement', async () => {
    const { fixture, backend, unlock } = await setupFixture();
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };
    const refId = allocateEntityId('vault');
    const grantId = allocateEntityId('grant');
    const binaryV1 = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x7f, 0xc3, 0x28]);
    const binaryV2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00]);

    const createdRef = await backend.storeFields!(
      {
        referenceId: refId,
        declarations: [{ id: 'file', type: 'file' }],
        fields: [{ id: 'file', value: binaryV1 }],
        metadata: wsOwner,
      },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...wsOwner,
            actor: ADMIN_ACTOR,
            referenceId: refId,
            displayName: 'Binary Certificate',
            secretKind: 'custom',
            workersMayHold: true,
            fields: [{ id: 'file', type: 'file' }],
            sealed,
          })
        ).reference
    );
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId,
      vaultReferenceId: refId,
      field: 'file',
      allowedInjectionPaths: ['runtime-file'],
      lifetime: 'workspace',
    });

    const launchId = allocateEntityId('launch');
    const packageSnapshotId = 'aep_bin_roundtrip_1';
    const agentId = 'worker-bin';
    const declarations = [
      {
        id: 'bin_cert',
        vaultGrantId: grantId,
        visibility: 'runtime-file' as const,
        targetPath: '/sandbox/secrets/cert.der',
      },
    ];
    const supply = await readWorkerSecretSupply(
      fixture.dataRoot,
      { workspaceId: fixture.workspaceId, launchId, packageSnapshotId },
      {
        id: agentId,
        sandbox: {
          credentialDeclarations: declarations,
        },
      } as unknown as Parameters<typeof readWorkerSecretSupply>[2],
      true
    );

    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    const attemptId = 'att_bin_roundtrip_1';
    const opened = await openWorkerSecrets(
      {
        dataRoot: fixture.dataRoot,
        runtimeConfig: {
          current: () => ({
            openKitConfig: { schemaVersion: 1 },
            workspaceConfigs: [],
            agentManifests: [{ id: agentId }],
          }),
        } as never,
        vault: unlock as never,
      },
      {
        snapshotId: packageSnapshotId,
        scope: {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          launchId,
          triggerActor: ADMIN_ACTOR,
        },
        agent: { agentId },
        runtime: { session: { reuse: 'never' } },
        credentials: supply.credentials,
      } as never,
      {
        workspaceId: fixture.workspaceId,
        triggerActor: ADMIN_ACTOR,
        serverAdminTokenId: null,
        credentialRef: null,
      },
      attemptId,
      supply.files,
      WORKER_PLACE
    );

    const deliveredBodies: Buffer[] = [];
    await opened.deliverFiles(async (file) => {
      deliveredBodies.push(Buffer.from(file.body));
      return { ...WORKER_CREDENTIAL_FILE_REQUIREMENT.requiredProtection };
    });
    expect(deliveredBodies).toHaveLength(1);
    expect(deliveredBodies[0]!.length).toBe(binaryV1.length);
    expect(deliveredBodies[0]!.equals(binaryV1)).toBe(true);

    // Rotate the file field to a second binary payload and replace it in the live Worker.
    await backend.rotateFields!(
      {
        reference: createdRef,
        fields: [{ id: 'file', value: binaryV2 }],
      },
      async (currentVersion, sealed) =>
        advanceVaultReferenceOffMain(fixture.dataRoot, {
          owner: wsOwner,
          actor: ADMIN_ACTOR,
          referenceId: refId,
          currentVersion,
          expectedWriterGeneration: 0,
          sealed,
        })
    );
    const uses = await listVaultUseRecordsOffMain(fixture.dataRoot, wsOwner, {
      vaultReferenceId: refId,
      launchId,
      outcome: 'succeeded',
    });
    expect(uses).toHaveLength(1);

    const replacedBodies: Buffer[] = [];
    await opened.replaceFile(
      { useId: uses[0]!.useId, materialVersion: 2, requestId: 'req_bin_replace_1' },
      async (file) => {
        replacedBodies.push(Buffer.from(file.body));
        return { ...WORKER_CREDENTIAL_FILE_REQUIREMENT.requiredProtection };
      },
      async () => {},
      () => {}
    );
    expect(replacedBodies).toHaveLength(1);
    expect(replacedBodies[0]!.length).toBe(binaryV2.length);
    expect(replacedBodies[0]!.equals(binaryV2)).toBe(true);
  });

  it('evaluates live claim expiry at the serialized storage decision time rather than pre-queue timestamp (A-VLT-14)', async () => {
    const { fixture, backend } = await setupFixture();
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };

    const expiringRefId = allocateEntityId('vault');
    const expiringGrantId = allocateEntityId('grant');
    const controlRefId = allocateEntityId('vault');
    const controlGrantId = allocateEntityId('grant');

    // Expiring item expires 150ms from now; control item expires 30s from now.
    const soonExpiry = new Date(Date.now() + 150).toISOString();
    const laterExpiry = new Date(Date.now() + 30_000).toISOString();

    await backend.store(
      { referenceId: expiringRefId, material: 'soon-expiring-val', metadata: wsOwner },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...wsOwner,
            actor: ADMIN_ACTOR,
            referenceId: expiringRefId,
            displayName: 'Soon Expiring Key',
            secretKind: 'api-key',
            expiresAt: soonExpiry,
            sealed,
          })
        ).reference
    );
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId: expiringGrantId,
      vaultReferenceId: expiringRefId,
      allowedInjectionPaths: ['gateway-only'],
      destination: 'https://tool.example.org',
      lifetime: 'workspace',
    });

    await backend.store(
      { referenceId: controlRefId, material: 'still-valid-val', metadata: wsOwner },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...wsOwner,
            actor: ADMIN_ACTOR,
            referenceId: controlRefId,
            displayName: 'Still Valid Key',
            secretKind: 'api-key',
            expiresAt: laterExpiry,
            sealed,
          })
        ).reference
    );
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId: controlGrantId,
      vaultReferenceId: controlRefId,
      allowedInjectionPaths: ['gateway-only'],
      destination: 'https://tool.example.org',
      lifetime: 'workspace',
    });

    // Delay the serialized storage write by 300ms after claimVaultValue begins, crossing soonExpiry.
    const client = getCoreStorageClient(fixture.dataRoot);
    const origWrite = client.write.bind(client);
    client.write = (async (target, op, payload, options) => {
      if (op.op === 'vault.claim') {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      return origWrite(target, op, payload, options);
    }) as typeof client.write;
    try {
      // Live clock (no `now` override): storage step executes AFTER soonExpiry and MUST refuse.
      await expect(
        claimVaultValue({
          dataRoot: fixture.dataRoot,
          backend,
          owner: wsOwner,
          referenceId: expiringRefId,
          resolvingPath: 'grant',
          grantId: expiringGrantId,
          injectionPath: 'gateway-only',
          destination: 'https://tool.example.org',
        })
      ).rejects.toMatchObject({ refusalCode: 'reference-expired' });

      // Control item with later expiry succeeds under the exact same queue delay.
      const controlClaimed = await claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend,
        owner: wsOwner,
        referenceId: controlRefId,
        resolvingPath: 'grant',
        grantId: controlGrantId,
        injectionPath: 'gateway-only',
        destination: 'https://tool.example.org',
      });
      expect(controlClaimed.value.toString('utf8')).toBe('still-valid-val');
      controlClaimed.value.fill(0);

      // Explicit deterministic fixture clock still evaluates at the explicitly supplied timestamp.
      const beforeExpiryIso = new Date(Date.parse(soonExpiry) - 10_000).toISOString();
      const deterministicClaimed = await claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend,
        owner: wsOwner,
        referenceId: expiringRefId,
        resolvingPath: 'grant',
        grantId: expiringGrantId,
        injectionPath: 'gateway-only',
        destination: 'https://tool.example.org',
        now: () => beforeExpiryIso,
      });
      expect(deterministicClaimed.value.toString('utf8')).toBe('soon-expiring-val');
      deterministicClaimed.value.fill(0);
    } finally {
      client.write = origWrite;
    }
  });

  it('enforces field selection and serialized decision time in checkServerProviderVaultEligibilityOffMain identically to claim (A-VLT-14)', async () => {
    const { fixture, backend } = await setupFixture();
    const serverOwner = { ownerScope: 'server' as const };

    // 1. Multi-field server item without explicit field selection refuses identically to claim.
    const multiRefId = allocateEntityId('vault');
    await backend.storeFields!(
      {
        referenceId: multiRefId,
        declarations: [
          { id: 'token', type: 'concealed' },
          { id: 'secret', type: 'concealed' },
        ],
        fields: [
          { id: 'token', value: 'tok-1' },
          { id: 'secret', value: 'sec-2' },
        ],
        metadata: serverOwner,
      },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...serverOwner,
            actor: ADMIN_ACTOR,
            referenceId: multiRefId,
            displayName: 'Multi Field Server Key',
            secretKind: 'api-key',
            fields: [
              { id: 'token', type: 'concealed' },
              { id: 'secret', type: 'concealed' },
            ],
            sealed,
          })
        ).reference
    );
    await expect(
      claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend,
        owner: serverOwner,
        referenceId: multiRefId,
        resolvingPath: 'provider',
      })
    ).rejects.toMatchObject({ refusalCode: 'field-invalid' });
    expect(
      await checkServerProviderVaultEligibilityOffMain(fixture.dataRoot, {
        referenceId: multiRefId,
      })
    ).toEqual({ authorized: false, code: 'field-invalid' });

    // 2. Unknown field type (retained row from a future release) refuses identically to claim.
    const unknownTypeRefId = allocateEntityId('vault');
    await backend.store(
      {
        referenceId: unknownTypeRefId,
        material: 'val-1',
        metadata: serverOwner,
      },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...serverOwner,
            actor: ADMIN_ACTOR,
            referenceId: unknownTypeRefId,
            displayName: 'Future Field Type Key',
            secretKind: 'api-key',
            sealed,
          })
        ).reference
    );
    fixture.core
      .prepare('UPDATE vault_references SET fields_json = ? WHERE reference_id = ?')
      .run(JSON.stringify([{ id: 'value', type: 'future-opaque-type' }]), unknownTypeRefId);
    await expect(
      claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend,
        owner: serverOwner,
        referenceId: unknownTypeRefId,
        resolvingPath: 'provider',
      })
    ).rejects.toMatchObject({ refusalCode: 'field-type-unsupported' });
    expect(
      await checkServerProviderVaultEligibilityOffMain(fixture.dataRoot, {
        referenceId: unknownTypeRefId,
      })
    ).toEqual({ authorized: false, code: 'field-type-unsupported' });

    // 3. Delayed live metadata check crossing expiresAt evaluates inside the storage handler.
    const expiringRefId = allocateEntityId('vault');
    const soonExpiry = new Date(Date.now() + 120).toISOString();
    await backend.store(
      { referenceId: expiringRefId, material: 'expiring-provider-key', metadata: serverOwner },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...serverOwner,
            actor: ADMIN_ACTOR,
            referenceId: expiringRefId,
            displayName: 'Expiring Server Key',
            secretKind: 'api-key',
            expiresAt: soonExpiry,
            sealed,
          })
        ).reference
    );

    const client = getCoreStorageClient(fixture.dataRoot);
    const origRead = client.read.bind(client);
    client.read = (async (target, op, payload, options) => {
      if (op.op === 'vault.provider.metadata-check') {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      return origRead(target, op, payload, options);
    }) as typeof client.read;
    try {
      expect(
        await checkServerProviderVaultEligibilityOffMain(fixture.dataRoot, {
          referenceId: expiringRefId,
        })
      ).toEqual({ authorized: false, code: 'reference-expired' });

      const beforeExpiryIso = new Date(Date.parse(soonExpiry) - 10_000).toISOString();
      expect(
        await checkServerProviderVaultEligibilityOffMain(fixture.dataRoot, {
          referenceId: expiringRefId,
          now: beforeExpiryIso,
        })
      ).toEqual({ authorized: true });
    } finally {
      client.read = origRead;
    }
  });

  it('rejects contradictory receiptStoreId in worker_retirement_coverage epoch-replacement proof and requires useId match for placed stop wishes (A-VLT-10, A-VLT-22)', async () => {
    const { fixture, backend } = await setupFixture();
    const nhPath = serverStoragePath(fixture.dataRoot, 'nanohost');
    mkdirSync(dirname(nhPath), { recursive: true });
    const nh = new Database(nhPath);
    const hostId = 'host-cov-store-1';
    const epoch1 = 'hepoch_00000000-0000-7000-8000-000000000901';
    const epoch2 = 'hepoch_00000000-0000-7000-8000-000000000902';
    const matchingStore = 'c'.repeat(64);
    const contradictoryStore = 'd'.repeat(64);
    const holderOriginalStore = 'e'.repeat(64);
    const sbxMatch = 'sbxi_00000000-0000-7000-8000-000000000901';
    const sbxContra = 'sbxi_00000000-0000-7000-8000-000000000902';
    const ts = '2026-12-26T00:10:00.000Z';
    try {
      applyServerOwnerJournal(nh, 'nanohost', () => new Database(':memory:'));
      nh.pragma('foreign_keys = OFF');
      nh.prepare(
        `INSERT INTO nanohost_runtime_targets (
           target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
           ready, fresh_empty, physical_epoch, receipt_store_id, observed_at, slot_count,
           last_fresh_ready_at, lifecycle_state, reattach_pending
         ) VALUES (?, 'id-cov', 'dep-cov', 2, 1, 1, 1, ?, ?, ?, 4, ?, 'Online', 0)`
      ).run(hostId, epoch2, matchingStore, ts, ts);
      for (const [sbxId, covStore] of [
        [sbxMatch, matchingStore],
        [sbxContra, contradictoryStore],
      ] as const) {
        nh.prepare(
          `INSERT INTO sandbox_runtime_records (
             sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
             sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest,
             environment_class, max_open_sessions, max_harnesses, max_active_turns,
             lifecycle_state, health_state, drain_state, cleanup_state, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'compat', 'sha256:${'1'.repeat(64)}',
             'default', 2, 2, 1, 'stopped', 'ready', 'accepting', 'clean', ?, ?)`
        ).run(sbxId, hostId, epoch1, `bind-${sbxId}`, `ibind-${sbxId}`, ts, ts);
        nh.prepare(
          `INSERT INTO worker_retirement_coverage (retirement_ref, member_key, physical_key, record_json, schema_version)
           VALUES (?, 'original', ?, ?, 1)`
        ).run(
          `sbx-ret:${sbxId}`,
          sbxId,
          JSON.stringify({
            schemaVersion: 1,
            sandboxRuntimeId: sbxId,
            originPhysicalEpoch: epoch1,
            observingPhysicalEpoch: epoch2,
            receiptStoreId: covStore,
            stopProofKind: 'epoch-replacement',
            committedAt: ts,
          })
        );
      }
    } finally {
      nh.close();
    }

    const proofs = await readWorkerHolderEndProofsOffMain(fixture.dataRoot, [
      {
        key: 'same-store-coverage',
        launchId: allocateEntityId('launch'),
        sandboxIncarnationId: sbxMatch,
        hostId,
        receiptStoreId: matchingStore,
        physicalEpoch: epoch1,
      },
      {
        key: 'contradictory-store-open',
        launchId: allocateEntityId('launch'),
        sandboxIncarnationId: sbxContra,
        hostId,
        receiptStoreId: holderOriginalStore,
        physicalEpoch: epoch1,
      },
    ]);
    expect(proofs.get('same-store-coverage')).toEqual({ proof: 'later-epoch', endedAt: ts });
    expect(proofs.has('contradictory-store-open')).toBe(false);

    // Place-less launch-only proof entry must never settle a stop wish that carries a Worker holderPlace.
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };
    const refId = allocateEntityId('vault');
    const grantId = allocateEntityId('grant');
    const launchId = allocateEntityId('launch');
    await backend.store(
      { referenceId: refId, material: 'placed-wish-secret', metadata: wsOwner },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...wsOwner,
            actor: ADMIN_ACTOR,
            referenceId: refId,
            displayName: 'Placed Wish Secret',
            secretKind: 'api-key',
            workersMayHold: true,
            sealed,
          })
        ).reference
    );
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId,
      vaultReferenceId: refId,
      allowedInjectionPaths: ['runtime-file'],
      lifetime: 'workspace',
    });
    const claimed = await claimVaultValue({
      dataRoot: fixture.dataRoot,
      backend,
      owner: wsOwner,
      referenceId: refId,
      resolvingPath: 'grant',
      grantId,
      injectionPath: 'runtime-file',
      launchId,
      holderKind: 'worker',
      holderId: 'att_placed_wish',
      holderPlace: {
        kind: 'worker',
        hostId,
        receiptStoreId: holderOriginalStore,
        physicalEpoch: epoch1,
        sandboxIncarnationId: sbxContra,
      },
    });
    claimed.value.fill(0);
    await markUseIdsStopRequestedOffMain(fixture.dataRoot, wsOwner, [claimed.use.useId], ts);
    const openUses = await listVaultUseRecordsOffMain(fixture.dataRoot, wsOwner, {
      openStopWishOnly: true,
    });
    expect(openUses).toHaveLength(1);
    const settled = await settleProvedStopWishesOffMain(fixture.dataRoot, {
      openUses,
      openSandboxLaunches: new Set(),
      activeStopWaits: new Set(),
      provedEnds: new Map([[launchId, { proof: 'later-epoch', endedAt: ts }]]),
      emitDelayedAudit: false,
    });
    expect(settled.settledLaunchIds).toEqual([]);

    // Two open uses sharing one owner and launch (one matching receiptStoreId, one contradictory)
    // on their own reference: only the matching use_id ends durably and the reference remains open
    // (no premature holders-stopped Audit).
    const refMixed = allocateEntityId('vault');
    const grantMixed = allocateEntityId('grant');
    await backend.store(
      { referenceId: refMixed, material: 'mixed-launch-secret', metadata: wsOwner },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...wsOwner,
            actor: ADMIN_ACTOR,
            referenceId: refMixed,
            displayName: 'Mixed Launch Secret',
            secretKind: 'api-key',
            workersMayHold: true,
            sealed,
          })
        ).reference
    );
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId: grantMixed,
      vaultReferenceId: refMixed,
      allowedInjectionPaths: ['runtime-file'],
      lifetime: 'workspace',
    });
    const launchMixed = allocateEntityId('launch');
    const claimedContraMixed = await claimVaultValue({
      dataRoot: fixture.dataRoot,
      backend,
      owner: wsOwner,
      referenceId: refMixed,
      resolvingPath: 'grant',
      grantId: grantMixed,
      injectionPath: 'runtime-file',
      launchId: launchMixed,
      holderKind: 'worker',
      holderId: 'att_placed_wish_contra_mixed',
      holderPlace: {
        kind: 'worker',
        hostId,
        receiptStoreId: holderOriginalStore,
        physicalEpoch: epoch1,
        sandboxIncarnationId: sbxContra,
      },
    });
    claimedContraMixed.value.fill(0);
    const claimedMatch = await claimVaultValue({
      dataRoot: fixture.dataRoot,
      backend,
      owner: wsOwner,
      referenceId: refMixed,
      resolvingPath: 'grant',
      grantId: grantMixed,
      injectionPath: 'runtime-file',
      launchId: launchMixed,
      holderKind: 'worker',
      holderId: 'att_placed_wish_match',
      holderPlace: {
        kind: 'worker',
        hostId,
        receiptStoreId: matchingStore,
        physicalEpoch: epoch1,
        sandboxIncarnationId: sbxMatch,
      },
    });
    claimedMatch.value.fill(0);
    await markUseIdsStopRequestedOffMain(
      fixture.dataRoot,
      wsOwner,
      [claimedContraMixed.use.useId, claimedMatch.use.useId],
      ts
    );

    const twoOpenUses = (
      await listVaultUseRecordsOffMain(fixture.dataRoot, wsOwner, {
        openStopWishOnly: true,
      })
    ).filter((use) => use.launchId === launchMixed);
    expect(twoOpenUses).toHaveLength(2);

    const perUseProofs = await readWorkerHolderEndProofsOffMain(
      fixture.dataRoot,
      twoOpenUses.map((use) => {
        const place = use.holderPlace?.kind === 'worker' ? use.holderPlace : null;
        return {
          key: use.useId,
          launchId: use.launchId,
          sandboxIncarnationId: place?.sandboxIncarnationId ?? null,
          hostId: place?.hostId ?? null,
          receiptStoreId: place?.receiptStoreId ?? null,
          physicalEpoch: place?.physicalEpoch ?? null,
        };
      })
    );
    expect(perUseProofs.size).toBe(1);
    expect(perUseProofs.get(claimedMatch.use.useId)).toEqual({
      proof: 'later-epoch',
      endedAt: ts,
    });

    const partialSettled = await settleProvedStopWishesOffMain(fixture.dataRoot, {
      openUses: twoOpenUses,
      openSandboxLaunches: new Set(),
      activeStopWaits: new Set(),
      provedEnds: perUseProofs,
      emitDelayedAudit: true,
    });
    expect(partialSettled.settledLaunchIds).toEqual([]);

    const rereadMatch = await getVaultUseRecordOffMain(
      fixture.dataRoot,
      wsOwner,
      claimedMatch.use.useId
    );
    const rereadContra = await getVaultUseRecordOffMain(
      fixture.dataRoot,
      wsOwner,
      claimedContraMixed.use.useId
    );
    expect(rereadMatch?.stopRequestedAt).toBe(ts);
    expect(rereadMatch?.holderEndedAt).toBe(ts);
    expect(rereadMatch?.holderEndProof).toBe('later-epoch');
    expect(rereadContra?.stopRequestedAt).toBe(ts);
    expect(rereadContra?.holderEndedAt).toBeNull();
    expect(rereadContra?.holderEndProof).toBeNull();

    const holdersStoppedAudits = fixture.workspace
      .prepare("SELECT 1 FROM audit_events WHERE action = 'vault.holders-stopped'")
      .all();
    expect(holdersStoppedAudits).toHaveLength(0);

    // Distinct proof kinds and timestamps on two uses of one launch persist individually per use_id.
    const launchPair = allocateEntityId('launch');
    const pairUseA = await claimVaultValue({
      dataRoot: fixture.dataRoot,
      backend,
      owner: wsOwner,
      referenceId: refId,
      resolvingPath: 'grant',
      grantId,
      injectionPath: 'runtime-file',
      launchId: launchPair,
      holderKind: 'worker',
      holderId: 'att_pair_a',
      holderPlace: {
        kind: 'worker',
        hostId,
        receiptStoreId: matchingStore,
        physicalEpoch: epoch1,
        sandboxIncarnationId: sbxMatch,
      },
    });
    pairUseA.value.fill(0);
    const pairUseB = await claimVaultValue({
      dataRoot: fixture.dataRoot,
      backend,
      owner: wsOwner,
      referenceId: refId,
      resolvingPath: 'grant',
      grantId,
      injectionPath: 'runtime-file',
      launchId: launchPair,
      holderKind: 'worker',
      holderId: 'att_pair_b',
      holderPlace: {
        kind: 'worker',
        hostId,
        receiptStoreId: matchingStore,
        physicalEpoch: epoch1,
        sandboxIncarnationId: sbxMatch,
      },
    });
    pairUseB.value.fill(0);
    const reqTs = '2026-12-26T00:11:00.000Z';
    const tsA = '2026-12-26T00:12:00.000Z';
    const tsB = '2026-12-26T00:13:00.000Z';
    await markUseIdsStopRequestedOffMain(
      fixture.dataRoot,
      wsOwner,
      [pairUseA.use.useId, pairUseB.use.useId],
      reqTs
    );
    const pairOpen = (
      await listVaultUseRecordsOffMain(fixture.dataRoot, wsOwner, { openStopWishOnly: true })
    ).filter((use) => use.launchId === launchPair);
    expect(pairOpen).toHaveLength(2);
    const pairSettled = await settleProvedStopWishesOffMain(fixture.dataRoot, {
      openUses: pairOpen,
      openSandboxLaunches: new Set(),
      activeStopWaits: new Set(),
      provedEnds: new Map([
        [pairUseA.use.useId, { proof: 'release', endedAt: tsA }],
        [pairUseB.use.useId, { proof: 'later-epoch', endedAt: tsB }],
      ]),
      emitDelayedAudit: false,
    });
    expect(pairSettled.settledLaunchIds).toEqual([launchPair]);
    const rereadA = await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, pairUseA.use.useId);
    const rereadB = await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, pairUseB.use.useId);
    expect(rereadA?.stopRequestedAt).toBe(reqTs);
    expect(rereadA?.holderEndedAt).toBe(tsA);
    expect(rereadA?.holderEndProof).toBe('release');
    expect(rereadB?.stopRequestedAt).toBe(reqTs);
    expect(rereadB?.holderEndedAt).toBe(tsB);
    expect(rereadB?.holderEndProof).toBe('later-epoch');
  });

  async function workspaceSession() {
    const fixture = await createLocalWorkspaceFixture();
    onTestFinished(() => fixture.close());
    const actor = { kind: 'user', id: fixture.memberIds[0]! } as const;
    const unlock = createVaultUnlockState({ dataRoot: fixture.dataRoot });
    onTestFinished(() => {
      unlock.lock();
    });
    const backend = await unlock.unlock({ masterKey: randomBytes(32) });
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };
    const refId = allocateEntityId('vault');
    const created = await backend.storeFields!(
      {
        referenceId: refId,
        declarations: [
          { id: 'token', type: 'concealed' },
          { id: 'session', type: 'concealed' },
        ],
        fields: [
          { id: 'token', value: randomUUID() },
          { id: 'session', value: randomUUID() },
        ],
        metadata: wsOwner,
      },
      async (_version, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...wsOwner,
            actor: { kind: 'user', id: fixture.memberIds[0]! },
            referenceId: refId,
            displayName: 'Workspace MCP session',
            secretKind: 'mcp-credential',
            fields: [
              { id: 'token', type: 'concealed' },
              { id: 'session', type: 'concealed' },
            ],
            workersMayHold: false,
            peopleMaySee: false,
            destinations: ['https://mcp.example.invalid'],
            sealed,
          })
        ).reference
    );
    const grantId = allocateEntityId('grant');
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId,
      vaultReferenceId: created.referenceId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
      field: 'token',
      destination: 'https://mcp.example.invalid',
    });
    const claim = (capabilityCallId = allocateEntityId('cap')) =>
      claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend: unlock.backend(),
        owner: wsOwner,
        referenceId: created.referenceId,
        resolvingPath: 'grant',
        grantId,
        field: 'token',
        injectionPath: 'gateway-only',
        destination: 'https://mcp.example.invalid',
        capabilityCallId,
        actor,
      });
    const rotate = () =>
      backend.rotateFields!(
        {
          reference: { ...created, currentVersion: 1 },
          fields: [
            { id: 'token', value: 'rotated-token' },
            { id: 'session', value: 'rotated-session' },
          ],
        },
        async (version, sealed) =>
          advanceVaultReferenceOffMain(fixture.dataRoot, {
            owner: wsOwner,
            actor,
            referenceId: created.referenceId,
            currentVersion: version,
            expectedWriterGeneration: 0,
            sealed,
          })
      );

    const deliver = async () => {
      const capabilityCallId = allocateEntityId('cap');
      const { use } = await claim(capabilityCallId);
      await recordVaultUseDeliveredOffMain(fixture.dataRoot, wsOwner, { useIds: [use.useId] });
      return {
        owner: wsOwner,
        referenceId: created.referenceId,
        materialVersion: use.materialVersion!,
        grantId,
        capabilityCallId,
        useId: use.useId,
      };
    };
    return { fixture, wsOwner, actor, created, grantId, claim, deliver, rotate };
  }

  // A-VLT-14. These are retained login facts, independent of any renewal exchange.
  it.each([
    { limit: 'first required field', token: 2, required: true, session: 3, hard: 4, end: 2 },
    {
      limit: 'required field after an optional end',
      token: 1,
      required: false,
      session: 3,
      hard: 4,
      end: 3,
    },
    {
      limit: 'hard limit with an undated required field',
      token: null,
      required: true,
      session: 3,
      hard: 2,
      end: 2,
    },
  ])('bounds a claim by the $limit', async ({ token, required, session, hard, end }) => {
    const { fixture, wsOwner, created, claim } = await workspaceSession();
    const { dataRoot, workspaceId } = fixture;
    const { createdAt, referenceId } = created;
    const hour = (n: number) => new Date(Date.parse(createdAt) + n * 3_600_000).toISOString();
    const stored = await readVaultItem(dataRoot, wsOwner, referenceId);
    if (!stored?.sealed) throw new Error('Missing Workspace material');
    const validity = {
      verifiedAccount: 'account',
      expiresAt: hour(hard),
      invalidatedAt: null,
      login: {
        loginVersion: 1,
        loginStartedAt: createdAt,
        fields: [
          { id: 'session', required: true, expiresAt: hour(session) },
          { id: 'token', required, expiresAt: token === null ? null : hour(token) },
        ],
      },
    };
    const deadline = Date.parse(hour(end));
    const selection = { ...stored, session: validity };
    expect(materialRefusal(selection, deadline - 1)).toBeNull();
    expect(materialRefusal(selection, deadline)).toBe('login-required');

    const { dbPath } = await workspaceTarget(dataRoot, workspaceId);
    await shutdownCoreStorageClient(dataRoot);
    const db = new Database(dbPath, { fileMustExist: true });
    try {
      controlStoreFor(db).write((tx) =>
        writeVaultValue(tx, referenceId, 1, stored.sealed!, createdAt, validity)
      );
    } finally {
      db.close();
    }
    const claimed = await claim();
    claimed.value.fill(0);
    expect(claimed.valueExpiresAt).toBe(hour(end));
    expect(claimed.use.valueExpiresAt).toBe(hour(end));
  });

  it('refuses unverified replacement on initial and repeated requests without changing ordinary delivery', async () => {
    const { fixture, wsOwner, actor, created, deliver, rotate } = await workspaceSession();
    const before = await listVaultGrantsOffMain(fixture.dataRoot, wsOwner, {
      vaultReferenceId: created.referenceId,
    });
    // A delivery grant and a caller-supplied account do not establish a verified selection.
    const replacementInput = {
      ...wsOwner,
      vaultReferenceId: created.referenceId,
      allowedInjectionPaths: ['gateway-only'] as const,
      lifetime: 'workspace' as const,
      field: 'token',
      destination: 'https://mcp.example.invalid',
      caller: {
        kind: 'user' as const,
        userId: actor.id,
        isDeploymentAdministrator: true,
      },
      actor,
      commandName: 'vault.grant-create',
      requestId: randomUUID(),
      targetCapabilityId: 'connection.refresh',
      expectedVersion: 1,
      authorizingActor: { kind: 'local' as const, userId: actor.id },
      replacement: {
        program: 'program-1',
        release: 'release-1',
        connection: 'connection-1',
        account: 'account-1',
        author: actor.id,
      },
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(
        createVaultGrantCommandOffMain(fixture.dataRoot, replacementInput)
      ).rejects.toMatchObject({ status: 403 });
    }
    expect(
      await listVaultGrantsOffMain(fixture.dataRoot, wsOwner, {
        vaultReferenceId: created.referenceId,
      })
    ).toEqual(before);
    const ordinaryCommand = await createVaultGrantCommandOffMain(fixture.dataRoot, {
      ...wsOwner,
      vaultReferenceId: created.referenceId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
      field: 'session',
      destination: 'https://mcp.example.invalid',
      caller: {
        kind: 'user',
        userId: actor.id,
        isDeploymentAdministrator: true,
      },
      actor,
      commandName: 'vault.grant-create',
      requestId: randomUUID(),
    });
    expect(ordinaryCommand.grantId).toEqual(expect.any(String));
    const claimed = await deliver();
    expect(claimed.materialVersion).toBe(1);
    expect(
      (await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, claimed.useId))?.deliveredAt
    ).toEqual(expect.any(String));
    const rotated = await rotate();
    expect(rotated.currentVersion).toBe(2);
    expect((await deliver()).materialVersion).toBe(2);
  });

  it('distinguishes a failed session end from a lost acknowledgement and keeps the first end on replay', async () => {
    const { fixture, wsOwner, created, grantId, claim, deliver } = await workspaceSession();
    const evidence = await deliver();
    const storedGrant = await getVaultGrantOffMain(fixture.dataRoot, wsOwner, grantId);
    expect(storedGrant).not.toBeNull();
    expect((await inspectSession(fixture.dataRoot, storedGrant!))?.status).toBe('usable');
    const end = () => invalidateSession(fixture.dataRoot, evidence);
    const client = getCoreStorageClient(fixture.dataRoot);
    const write = client.write.bind(client);
    const boundary = vi.spyOn(client, 'write');
    try {
      // Fail one write at the storage boundary, then lose just the acknowledgement of the next.
      boundary.mockRejectedValueOnce(new ControlStoreWorkerError('unavailable', 'not-committed'));
      await expect(end()).rejects.toMatchObject({ commit: 'not-committed' });
      expect((await inspectSession(fixture.dataRoot, storedGrant!))?.status).toBe('usable');
      boundary.mockImplementationOnce(async (...args) => {
        await write(...args);
        throw new ControlStoreWorkerError('commit-unknown', 'unknown');
      });
      await expect(end()).resolves.toBe('ended');
      expect(boundary).toHaveBeenCalledTimes(2);
    } finally {
      boundary.mockRestore();
    }
    const first = (await readVaultItem(fixture.dataRoot, wsOwner, created.referenceId))?.session
      ?.invalidatedAt;
    expect(first).toEqual(expect.any(String));
    await expect(end()).resolves.toBe('ended');
    expect(
      (await readVaultItem(fixture.dataRoot, wsOwner, created.referenceId))?.session?.invalidatedAt
    ).toBe(first);
    expect((await inspectSession(fixture.dataRoot, storedGrant!))?.status).toBe('login-required');
    await expect(claim()).rejects.toMatchObject({ refusalCode: 'login-required' });
  });

  it('refuses stale use evidence after rotation and keeps the current session usable', async () => {
    const { fixture, wsOwner, grantId, deliver, rotate } = await workspaceSession();
    const prior = await deliver();
    await rotate();
    expect(await invalidateSession(fixture.dataRoot, prior)).toBe('stale');
    expect((await deliver()).materialVersion).toBe(2);
    const current = await getVaultGrantOffMain(fixture.dataRoot, wsOwner, grantId);
    expect((await inspectSession(fixture.dataRoot, current!))?.status).toBe('usable');
  });
});
