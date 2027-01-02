import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { WORKER_CREDENTIAL_FILE_REQUIREMENT } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { OpenAICompatibleProviderError } from '../llm/openai-compatible-client.js';
import { PolicyInterception } from '../policy/interception.js';
import {
  createProviderCredentialAuthorityChecker,
  createVaultProviderCredentialResolver,
} from '../providers/vault-credential-resolver.js';
import * as executionStorage from '../runtime/execution-turn-storage-ops.js';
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
  recordVaultHolderEndedOffMain,
  recordVaultUseDeliveredOffMain,
  VaultClaimError,
} from '../vault/vault-claim.js';
import {
  notifyVaultEnding,
  registerVaultEndingListener,
  setVaultEndingWaitMs,
} from '../vault/vault-endings.js';
import type { VaultUseRecord } from '../vault/vault-native-codecs.js';
import { createVaultOperationImplementations } from '../vault/vault-operation-implementations.js';
import { settleProvedStopWishesOffMain } from '../vault/vault-stop-wishes.js';
import {
  advanceVaultReferenceOffMain,
  checkServerProviderVaultEligibilityOffMain,
  createVaultGrantCommandOffMain,
  createVaultGrantOffMain,
  createVaultReferenceOffMain,
  createVaultShareOffMain,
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
import { serverStoragePath, workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';
import { applyServerOwnerJournal } from './migrate.js';
import {
  addWorkspace,
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';
import { userTarget, workspaceTarget } from './workspace-target.js';

vi.mock('../runtime/execution-turn-storage-ops.js', async (original) => ({
  ...(await original<typeof executionStorage>()),
}));

const ADMIN_ACTOR = {
  kind: 'user' as const,
  id: 'usr_00000000-0000-7000-8000-000000000001',
};

/** The conversation in which the Workers of these cases run. */
const THREAD = 'th_00000000-0000-7000-8000-000000000001';

const WORKER_PLACE: WorkerHolderPlace = {
  kind: 'worker',
  hostId: 'host-primary',
  receiptStoreId: 'a'.repeat(64),
  physicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000001',
  sandboxIncarnationId: 'sbx_00000000-0000-7000-8000-000000000001',
};

const LATER_EPOCH = 'hepoch_00000000-0000-7000-8000-000000000002';

const hostRecords: Database.Database[] = [];

/** What Execution retains about Hosts and about the Sandboxes that it saw stop. */
function openHostRecords(dataRoot: string) {
  const path = serverStoragePath(dataRoot, 'nanohost');
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  hostRecords.push(db);
  applyServerOwnerJournal(db, 'nanohost', () => new Database(':memory:'));
  db.pragma('foreign_keys = OFF');
  const placeOf = (use: VaultUseRecord): WorkerHolderPlace => {
    if (use.holderPlace?.kind !== 'worker') throw new Error('The use has no Worker place.');
    return use.holderPlace;
  };
  return {
    /** A Host is connected in this Epoch, after its earlier Epoch ended. */
    connectHost(host: {
      hostId: string;
      receiptStoreId: string;
      physicalEpoch: string;
      endedEpoch: string;
      readyAt: string;
    }) {
      db.prepare(
        `INSERT OR REPLACE INTO nanohost_runtime_targets (
           target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
           ready, fresh_empty, physical_epoch, receipt_store_id, observed_at, slot_count,
           last_fresh_ready_at, lifecycle_state, reattach_pending
         ) VALUES (@hostId, 'id-' || @hostId, 'dep-1', 2, 1, 1, 1, @physicalEpoch, @receiptStoreId,
           @readyAt, 4, @readyAt, 'Online', 0)`
      ).run(host); // write-time-exception: no Host connects in this test
      db.prepare(
        `INSERT OR REPLACE INTO nanohost_physical_epochs (
           deployment_id, runtime_target_id, physical_epoch, closed_up_to_generation,
           fenced_by_epoch, fence_proof_ref
         ) VALUES ('dep-1', @hostId, @endedEpoch, 1, @physicalEpoch, 'fence-' || @endedEpoch)`
      ).run(host); // write-time-exception: no Host connects in this test
    },
    /** The Sandbox of this use stopped, and its Host names the receipt store in which it saw that. */
    stopSandbox(
      use: VaultUseRecord,
      stop: {
        kind: 'exact-stop' | 'epoch-replacement' | 'host-fenced';
        at: string;
        receiptStoreId?: string;
      }
    ) {
      const place = placeOf(use);
      const sandboxRuntimeId = place.sandboxIncarnationId;
      const stopRequestId = stop.kind === 'exact-stop' ? `stop-${sandboxRuntimeId}` : null;
      const sandboxBindingRef = `bind-${sandboxRuntimeId}`;
      db.prepare(
        `INSERT INTO sandbox_runtime_records (
           sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
           sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest,
           environment_class, max_open_sessions, max_harnesses, max_active_turns, stop_request_id,
           lifecycle_state, health_state, drain_state, cleanup_state, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'compat', ?, 'default', 2, 2, 1, ?, 'stopped', 'unknown',
           'draining', 'clean', ?, ?)`
      ).run(
        sandboxRuntimeId,
        place.hostId,
        place.physicalEpoch,
        sandboxBindingRef,
        `i${sandboxBindingRef}`,
        `sha256:${'1'.repeat(64)}`,
        stopRequestId,
        use.usedAt,
        stop.at
      ); // write-time-exception: no Sandbox runs in this test
      const retain = (member: string, record: object) => {
        const row = [`sbx-release:${sandboxRuntimeId}`, member, sandboxRuntimeId];
        db.prepare(
          `INSERT INTO worker_retirement_coverage (
             retirement_ref, member_key, physical_key, record_json, schema_version
           ) VALUES (?, ?, ?, ?, 1)`
        ).run(...row, JSON.stringify(record)); // write-time-exception: no Sandbox runs in this test
      };
      const packageSnapshotId = `aep-${use.useId}`;
      retain('original', {
        schemaVersion: 1,
        sandboxRuntimeId,
        sandboxBindingRef,
        originPhysicalEpoch: place.physicalEpoch,
        observingPhysicalEpoch:
          stop.kind === 'epoch-replacement' ? LATER_EPOCH : place.physicalEpoch,
        receiptStoreId: stop.receiptStoreId ?? place.receiptStoreId,
        stopProofKind: stop.kind,
        stopRequestId,
        memberCount: 1,
        committedAt: stop.at,
      });
      retain(`member:${use.holderId}:${packageSnapshotId}`, {
        attemptId: use.holderId,
        packageSnapshotId,
        workspaceId: use.consumerWorkspaceId ?? use.workspaceId,
        dbGeneration: 1,
        launchId: use.launchId,
      });
    },
  };
}

/** A caller says that every Worker with an open stop request ended, at a time of its own. */
async function settleOpenStops(dataRoot: string) {
  const { uses } = await listOpenStopRequestedUsesOffMain(dataRoot);
  const end = { proof: 'release', endedAt: '2026-12-26T23:59:59.000Z' } as const;
  return settleProvedStopWishesOffMain(dataRoot, {
    openUses: uses,
    openSandboxLaunches: new Set(),
    activeStopWaits: new Set(),
    provedEnds: new Map(uses.map((use) => [use.useId, end])),
  });
}

/** Lets an item end one second from now. */
async function expireSoon(
  dataRoot: string,
  owner: Parameters<typeof editVaultReferenceOffMain>[1]['owner'],
  referenceId: string
): Promise<string> {
  const expiresAt = new Date(Date.now() + 1_000).toISOString();
  await editVaultReferenceOffMain(dataRoot, { owner, actor: ADMIN_ACTOR, referenceId, expiresAt });
  expect(Date.now(), 'The item must be live before its use.').toBeLessThan(Date.parse(expiresAt));
  return expiresAt;
}

/** Holds a use on its way to the storage until the item has ended. */
async function waitInTheQueue(expiresAt: string): Promise<void> {
  const left = Date.parse(expiresAt) - Date.now();
  if (left >= 0) await new Promise((resolve) => setTimeout(resolve, left + 5));
}

describe('Vault single-step claim, one-commit endings and holder proofs', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    for (const db of hostRecords.splice(0)) db.close();
    while (fixtures.length > 0) {
      await fixtures.pop()!.close();
    }
  });

  async function setupFixture() {
    const fixture = createStorageFixture([ADMIN_ACTOR.id]);
    fixtures.push(fixture);
    seedFixtureUsers(fixture);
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

    const launchBase = 'launch_00000000-0000-7000-8000-00000000000';
    const claimFor = (launchId: string, at: string) =>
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
        launchId,
        responsibleUserId: ADMIN_ACTOR.id,
        holderKind: 'worker',
        holderId: launchId,
        holderPlace: WORKER_PLACE,
        now: () => at,
      });
    const before = await claimFor(`${launchBase}0`, '2026-12-26T00:00:30.000Z');
    expect(before.value.toString('utf8')).toBe('user-shared-secret');

    // A withdrawal of the User item meets one claim that was sent before it and one that was sent after it.
    let revokingAt = '';
    const results = await Promise.allSettled([
      claimFor(`${launchBase}1`, '2026-12-26T00:01:00.000Z'),
      (async () => {
        revokingAt = '2026-12-26T00:01:00.001Z';
        return revokeVaultReferenceOffMain(fixture.dataRoot, {
          owner: userOwner,
          actor: ADMIN_ACTOR,
          referenceId: refId,
          now: revokingAt,
        });
      })(),
      claimFor(`${launchBase}2`, '2026-12-26T00:01:00.002Z'),
    ]);

    expect(results[1]!.status).toBe('fulfilled');
    const uses = await listVaultUseRecordsOffMain(fixture.dataRoot, userOwner, {
      vaultReferenceId: refId,
    });
    const succeeded = uses.filter((u) => u.outcome === 'succeeded');
    const [raced] = results;
    if (raced.status === 'rejected')
      expect(raced.reason).toMatchObject({ refusalCode: 'reference-revoked' });
    expect(succeeded.map(({ launchId }) => launchId).sort()).toEqual([
      `${launchBase}0`,
      ...(raced.status === 'fulfilled' ? [`${launchBase}1`] : []),
    ]);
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

    // A later Epoch of the same Host name on another computer closes nothing (`A-VLT-10`).
    const hosts = openHostRecords(fixture.dataRoot);
    const later = {
      hostId: WORKER_PLACE.hostId,
      physicalEpoch: LATER_EPOCH,
      endedEpoch: WORKER_PLACE.physicalEpoch,
      readyAt: '2026-12-26T00:06:30.000Z',
    };
    hosts.connectHost({ ...later, receiptStoreId: 'b'.repeat(64) });
    await settleOpenStops(fixture.dataRoot);
    expect(
      await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, claimed.use.useId)
    ).toMatchObject({ holderEndedAt: null, holderEndProof: null });

    // A later Epoch on the same computer closes the holder and keeps the stop request.
    hosts.connectHost({ ...later, receiptStoreId: WORKER_PLACE.receiptStoreId });
    hosts.stopSandbox(claimed.use, { kind: 'epoch-replacement', at: '2026-12-26T00:07:00.000Z' });
    await settleOpenStops(fixture.dataRoot);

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

    // The release of a Sandbox also keeps the stop request.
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
      holderPlace: {
        ...WORKER_PLACE,
        sandboxIncarnationId: 'sbx_00000000-0000-7000-8000-000000000002',
      },
    });
    await markUseIdsStopRequestedOffMain(
      fixture.dataRoot,
      wsOwner,
      [claimed2.use.useId],
      '2026-12-26T00:08:00.000Z'
    );
    hosts.stopSandbox(claimed2.use, { kind: 'exact-stop', at: '2026-12-26T00:09:00.000Z' });
    await settleOpenStops(fixture.dataRoot);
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

  // A-VLT-10
  it('ends the wait for a listener that never answers, and names a program holder as unproved when a listener is late or fails', async () => {
    const { fixture } = await setupFixture();
    const notify = () =>
      notifyVaultEnding(fixture.dataRoot, {
        kind: 'reference-ended',
        owner: { ownerScope: 'workspace', workspaceId: fixture.workspaceId },
        referenceId: allocateEntityId('vault'),
        outcome: 'stored',
      });
    setVaultEndingWaitMs(fixture.dataRoot, 30);
    try {
      for (const listener of [
        () => new Promise<void>(() => {}),
        () => {
          throw new Error('listener boom');
        },
      ]) {
        const unsubscribe = registerVaultEndingListener(fixture.dataRoot, listener);
        try {
          expect(await notify()).toEqual({ allConfirmed: false, failedOrTimedOut: true });
        } finally {
          unsubscribe();
        }
      }
    } finally {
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
      const proof = { kind: 'declared', by: ADMIN_ACTOR } as const;
      const declareEnd = (useId: string) =>
        recordVaultHolderEndedOffMain(dataRoot, owner, {
          mode: 'use-ids',
          useIds: [useId],
          endedAt,
          proof,
        });
      await declareEnd(first.useId);
      const later = await claimAndRequestStop(
        '2026-12-26T00:03:00.000Z',
        '2026-12-26T00:04:00.000Z'
      );
      // This version archives no open end. An earlier version did.
      await declareEnd(later.useId);
      await archiveWorkspaceOffMain(dataRoot, {
        caller,
        workspaceId,
        requestId: randomUUID(),
        modelRole: null,
      });
      const archived = new Database(
        workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, 1)
      );
      try {
        archived
          .prepare(
            'UPDATE vault_use_records SET holder_ended_at = NULL, holder_end_proof = NULL WHERE use_id = ?'
          )
          .run(later.useId); // write-time-exception: this version does not leave an archived Workspace so
      } finally {
        archived.close();
      }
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
        holderEndProof: encodeHolderEndProof(proof),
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
    // Nothing can open these values. An answer that opens one is a failure.
    fixture.core
      .prepare('UPDATE vault_material SET ciphertext = zeroblob(length(ciphertext))')
      .run(); // write-time-exception: damage, no stored value can be opened
    const missingRef = await storeServerItem({});
    fixture.core
      .prepare('DELETE FROM vault_material WHERE reference_id = ?')
      .run(missingRef.slice('vault://'.length)); // write-time-exception: damage, a stored value is lost
    await expect(
      claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend,
        owner: serverOwner,
        referenceId: validRef.slice('vault://'.length),
        resolvingPath: 'provider',
        destination: 'https://api.allowed.example',
        now: () => nowIso,
      })
    ).rejects.toBeInstanceOf(VaultBackendError);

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

    // An item whose value is lost is refused, although its record is still active.
    expect(await checker(missingRef)).toEqual({
      authorized: false,
      code: 'backend-unavailable',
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

    const hosts = openHostRecords(fixture.dataRoot);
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
    const epochUnfenced = 'hepoch_00000000-0000-7000-8000-000000000103';

    hosts.connectHost({
      hostId: 'host-1',
      receiptStoreId: receiptStoreA,
      physicalEpoch: LATER_EPOCH,
      endedEpoch: epoch1,
      readyAt: '2026-12-26T00:09:00.000Z',
    });

    const sbxReleased = 'sbxi_00000000-0000-7000-8000-000000000201';
    const sbxFenced = 'sbxi_00000000-0000-7000-8000-000000000202';
    const launchUnprovedWish = allocateEntityId('launch');
    const launchReleasedNormal = allocateEntityId('launch');
    const launchLaterEpochNormal = allocateEntityId('launch');
    const launchOtherStore = allocateEntityId('launch');
    const launchHostFenced = allocateEntityId('launch');
    const launchAlreadyRecorded = allocateEntityId('launch');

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
    const releasedNormal = await createVaultUseRecordOffMain(fixture.dataRoot, {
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
    const laterEpochNormal = await createVaultUseRecordOffMain(fixture.dataRoot, {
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
    const otherStore = await createVaultUseRecordOffMain(fixture.dataRoot, {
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
    const hostFenced = await createVaultUseRecordOffMain(fixture.dataRoot, {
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

    // Each stop as its Host reported it. The end that Core missed is a release or a later Epoch.
    hosts.stopSandbox(releasedNormal, { kind: 'exact-stop', at: '2026-12-26T00:05:00.000Z' });
    hosts.stopSandbox(laterEpochNormal, {
      kind: 'epoch-replacement',
      at: '2026-12-26T00:10:00.000Z',
    });
    hosts.stopSandbox(otherStore, {
      kind: 'epoch-replacement',
      at: '2026-12-26T00:10:00.000Z',
      receiptStoreId: receiptStoreA,
    });
    // Only a closed connection: this does not prove that the Worker ended (A-VLT-22).
    hosts.stopSandbox(hostFenced, { kind: 'host-fenced', at: '2026-12-26T00:06:00.000Z' });

    // (a) Absence from an earlier open-Sandbox snapshot without positive proof MUST NOT settle a stop wish.
    const openWishes = await listOpenStopRequestedUsesOffMain(fixture.dataRoot);
    const settledWithoutProof = await settleProvedStopWishesOffMain(fixture.dataRoot, {
      openUses: openWishes.uses,
      openSandboxLaunches: new Set(),
      activeStopWaits: new Set(),
      provedEnds: new Map(),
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

    const laterExpiry = new Date(Date.now() + 600_000).toISOString();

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
            expiresAt: laterExpiry,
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

    // The item is live when its claim is sent, and its time is over when the claim reaches the storage.
    const soonExpiry = await expireSoon(fixture.dataRoot, wsOwner, expiringRefId);
    const client = getCoreStorageClient(fixture.dataRoot);
    const origWrite = client.write.bind(client);
    client.write = (async (target, op, payload, options) => {
      if (op.op === 'vault.claim') await waitInTheQueue(soonExpiry);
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
            sealed,
          })
        ).reference
    );

    const soonExpiry = await expireSoon(fixture.dataRoot, serverOwner, expiringRefId);
    const client = getCoreStorageClient(fixture.dataRoot);
    const origRead = client.read.bind(client);
    client.read = (async (target, op, payload, options) => {
      if (op.op === 'vault.provider.metadata-check') await waitInTheQueue(soonExpiry);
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

  /**
   * A person withdraws credentials from Workers. Execution is a stand-in: it knows which Sandboxes are
   * open, and `duringTheWait` is what happens while the withdrawal waits for the Workers to stop.
   */
  async function withdrawals() {
    const { fixture, unlock, backend } = await setupFixture();
    const { dataRoot, workspaceId } = fixture;
    const hosts = openHostRecords(dataRoot);
    const running = new Set<VaultUseRecord>();
    const execution = {
      duringTheWait: async () => {},
      closesGatewaySessions: true,
      knowsOpenSandboxes: true,
    };
    const listed = vi.spyOn(executionStorage, 'listOpenExecutionSandboxesOffMain');
    onTestFinished(() => listed.mockRestore());
    listed.mockImplementation(async () => {
      if (!execution.knowsOpenSandboxes) throw new Error('The open Sandboxes cannot be read.');
      return [...running].map(({ launchId, workspaceId: own, consumerWorkspaceId }) => ({
        workspaceId: consumerWorkspaceId ?? own,
        members: [
          { workspaceId: consumerWorkspaceId ?? own, launchId, threadId: THREAD, turnId: 'tu' },
        ],
        historicalLaunchIds: [],
      })) as never;
    });
    const operations = createVaultOperationImplementations({
      coreDb: { dataRoot },
      vaultUnlockState: unlock,
      runtimeConfigManager: {
        current: () => ({
          openKitConfig: { policy: { mediation: { schemaVersion: 1, statements: [] } } },
          workspaceConfigs: [],
          agentManifests: [],
        }),
      } as unknown as RuntimeConfigManager,
      policyInterception: new PolicyInterception(),
      stopWorkersOf: async (launchIds) => {
        await execution.duringTheWait();
        const open = new Set([...running].map(({ launchId }) => launchId));
        return new Map(launchIds.map((id) => [id, open.has(id) ? 'unproved' : 'proved'] as const));
      },
      closeMcpCredentialGrants: async () => {
        if (!execution.closesGatewaySessions) throw new Error('A session did not close.');
      },
    });
    const actor = { kind: 'local', userId: ADMIN_ACTOR.id } as const;
    const caller = {
      kind: 'user',
      userId: ADMIN_ACTOR.id,
      isDeploymentAdministrator: true,
    } as const;
    const ask = <
      T extends
        | 'vault.secret-revoke'
        | 'vault.secret-emergency-revoke'
        | 'vault.user-secret-emergency-revoke'
        | 'vault.binding-revoke'
        | 'vault.login-quarantine'
        | 'vault.login-release',
    >(
      operation: T,
      input: Parameters<(typeof operations)[T]>[0]
    ) =>
      withWorkerWorkspaceMembership({ dataRoot }, { mode: 'all', actor }, async () =>
        (operations[operation] as (input: unknown, context: unknown) => Promise<unknown>)(input, {
          kind: 'public',
          modelRole: null,
          actor,
          actorRef: ADMIN_ACTOR,
          caller,
          scope: { kind: 'server' },
          recheckAdmission: async () => {},
        })
      );
    type Owner =
      | { ownerScope: 'workspace'; workspaceId: string }
      | { ownerScope: 'user'; userId: string };
    /** Stores one secret of a Workspace or of the person. */
    const store = async (owner: Owner, login?: { provider: 'codex'; accountId: string }) => {
      const referenceId = allocateEntityId('vault');
      await backend.store(
        { referenceId, material: 'synthetic-value', metadata: owner },
        async (_version, sealed) =>
          (
            await createVaultReferenceOffMain(dataRoot, {
              ...owner,
              actor: ADMIN_ACTOR,
              referenceId,
              displayName: 'Credential of the Workers',
              secretKind: login ? 'codex-auth-json' : 'api-key',
              ...(login ? { login: { ...login, quarantined: false } } : { workersMayHold: true }),
              sealed,
            })
          ).reference
      );
      return { owner, referenceId };
    };
    /** A Worker of one Workspace gets the secret: a new one in a Sandbox of its own, or a given one. */
    const startWorker = async (
      { owner, referenceId }: Awaited<ReturnType<typeof store>>,
      injectionPath: 'runtime-file' | 'runtime-token' = 'runtime-file',
      inWorkspace = workspaceId,
      worker: {
        launchId: string;
        holderId: string;
        holderPlace: WorkerHolderPlace;
      } = {
        launchId: allocateEntityId('launch'),
        holderId: allocateEntityId('attempt'),
        holderPlace: { ...WORKER_PLACE, sandboxIncarnationId: allocateEntityId('sbxi') },
      }
    ) => {
      const grantId = allocateEntityId('grant');
      const share =
        owner.ownerScope === 'user'
          ? await createVaultShareOffMain(dataRoot, {
              requestId: randomUUID(),
              caller,
              actor: ADMIN_ACTOR,
              userId: owner.userId,
              workspaceId: inWorkspace,
              referenceId,
              shareId: randomUUID(),
              audience: 'own-work',
              workersMayHold: injectionPath === 'runtime-file',
            })
          : {};
      await createVaultGrantOffMain(dataRoot, {
        ownerScope: 'workspace',
        workspaceId: inWorkspace,
        grantId,
        vaultReferenceId: referenceId,
        allowedInjectionPaths: [injectionPath],
        lifetime: 'workspace',
        ...share,
      });
      const { use, value } = await claimVaultValue({
        dataRoot,
        backend,
        owner,
        referenceId,
        resolvingPath: 'grant',
        grantId,
        injectionPath,
        holderKind: 'worker',
        ...worker,
        ...(owner.ownerScope === 'user'
          ? {
              consumerWorkspaceId: inWorkspace,
              grantOwnerScope: 'workspace' as const,
              responsibleUserId: owner.userId,
            }
          : {}),
      });
      value.fill(0);
      running.add(use);
      return use;
    };
    return {
      fixture,
      hosts,
      execution,
      ask,
      store,
      startWorker,
      ofWorkspace: { ownerScope: 'workspace', workspaceId } as const,
      ofPerson: { ownerScope: 'user', userId: ADMIN_ACTOR.id } as const,
      /** The Sandbox of this Worker stopped, and Execution retains the proof. */
      stopWorker(
        use: VaultUseRecord,
        at: string,
        kind: 'exact-stop' | 'epoch-replacement' = 'exact-stop'
      ) {
        if (running.delete(use)) hosts.stopSandbox(use, { kind, at });
      },
      endOf: async (owner: Owner, { useId }: { useId: string }) => {
        const use = await getVaultUseRecordOffMain(dataRoot, owner, useId);
        return use && [use.holderEndedAt, use.holderEndProof];
      },
      /** Takes the secret back from this one Worker. */
      takeFromWorker: ({ useId }: VaultUseRecord) =>
        ask('vault.binding-revoke', {
          workspaceId,
          bindingThreadId: THREAD,
          useId,
          requestId: randomUUID(),
        }),
      /** What the Audit of the owner says about the end of holders, in its order: of all, or of one withdrawal. */
      saidAboutHolders(owner: Owner, resource?: string): unknown[] {
        const path =
          owner.ownerScope === 'user'
            ? userTarget(dataRoot, owner.userId).dbPath
            : fixture.workspace.name;
        const db = new Database(path, { readonly: true });
        try {
          return db
            .prepare(
              `SELECT outcome FROM audit_events
               WHERE action = 'vault.holders-stopped' AND (@resource IS NULL OR resource = @resource)
               ORDER BY rowid`
            )
            .pluck()
            .all({ resource: resource ?? null });
        } finally {
          db.close();
        }
      },
    };
  }

  /** The Audit of the person refuses only the records that say this about the end of the holders. */
  async function whileRefused(
    outcome: 'unknown' | 'succeeded',
    dataRoot: string,
    request: () => Promise<unknown>
  ) {
    const person = new Database(userTarget(dataRoot, ADMIN_ACTOR.id).dbPath);
    try {
      person.exec(
        `CREATE TRIGGER refuse_result BEFORE INSERT ON audit_events
         WHEN NEW.action = 'vault.holders-stopped' AND NEW.outcome = '${outcome}'
         BEGIN SELECT RAISE(ABORT, 'unwritable'); END`
      ); // write-time-exception: no operation makes only this Audit event unwritable.
      await request();
      person.exec('DROP TRIGGER refuse_result'); // write-time-exception: the Audit is writable again.
    } finally {
      person.close();
    }
  }

  it('records the end only of the Worker whose own Sandbox proves it, and does not say that all stopped while another is open', async () => {
    // A-VLT-10, A-VLT-22
    const { fixture, hosts, ask, store, startWorker, stopWorker, ...read } = await withdrawals();
    const { dataRoot, workspaceId } = fixture;
    const secret = await store(read.ofWorkspace);
    const { referenceId } = secret;
    const ended = await startWorker(secret);
    // The second Worker has the secret twice, and one use names another receipt store than its stop.
    const proved = await startWorker(secret);
    const unproved = await startWorker(secret, 'runtime-file', workspaceId, {
      launchId: proved.launchId!,
      holderId: proved.holderId!,
      holderPlace: { ...(proved.holderPlace as WorkerHolderPlace), receiptStoreId: 'c'.repeat(64) },
    });
    await ask('vault.secret-emergency-revoke', { workspaceId, referenceId });
    expect(read.saidAboutHolders(read.ofWorkspace)).toEqual(['unknown']);

    hosts.connectHost({
      hostId: WORKER_PLACE.hostId,
      receiptStoreId: WORKER_PLACE.receiptStoreId,
      physicalEpoch: LATER_EPOCH,
      endedEpoch: WORKER_PLACE.physicalEpoch,
      readyAt: '2026-12-26T00:11:00.000Z',
    });
    const at = '2026-12-26T00:12:00.000Z';
    stopWorker(ended, at, 'epoch-replacement');
    stopWorker(proved, at, 'epoch-replacement');
    const settled = await settleOpenStops(dataRoot);

    expect(settled.settledLaunchIds).toEqual([ended.launchId]);
    const record = (useId: string) => getVaultUseRecordOffMain(dataRoot, read.ofWorkspace, useId);
    for (const { useId } of [ended, proved])
      expect(await record(useId)).toMatchObject({
        stopRequestedAt: expect.any(String),
        holderEndedAt: at,
        holderEndProof: 'later-epoch',
      });
    expect(await record(unproved.useId)).toMatchObject({
      stopRequestedAt: expect.any(String),
      holderEndedAt: null,
      holderEndProof: null,
    });
    expect(read.saidAboutHolders(read.ofWorkspace)).toEqual(['unknown']);
  });

  // A-VLT-13, A-VLT-22
  it.each(['the Gateway did not close its access', 'the list of holders was incomplete'] as const)(
    'writes no success for an emergency withdrawal whose answer left something unknown: %s',
    async (unknown) => {
      const { fixture, execution, ask, store, startWorker, stopWorker, ...read } =
        await withdrawals();
      const { workspaceId } = fixture;
      const { referenceId } = await store(read.ofWorkspace);
      const use = await startWorker({ owner: read.ofWorkspace, referenceId });
      const at = '2026-12-26T00:12:00.000Z';
      const gatewayFails = unknown === 'the Gateway did not close its access';
      execution.closesGatewaySessions = !gatewayFails;
      execution.duringTheWait = async () => {
        stopWorker(use, at);
        await settleOpenStops(fixture.dataRoot);
        execution.knowsOpenSandboxes = gatewayFails;
      };

      const answer = ask('vault.secret-emergency-revoke', { workspaceId, referenceId });
      if (gatewayFails) await expect(answer).rejects.toMatchObject({ code: 'recovery_required' });
      else expect(await answer).toMatchObject({ stillMayHave: { complete: false } });
      await settleOpenStops(fixture.dataRoot);
      expect(await read.endOf(read.ofWorkspace, use)).toEqual([at, 'release']);
      expect(read.saidAboutHolders(read.ofWorkspace)).toEqual(['unknown']);

      // The cause is gone, and the person asks for the same withdrawal again.
      Object.assign(execution, { closesGatewaySessions: true, knowsOpenSandboxes: true });
      execution.duringTheWait = async () => {};
      expect(
        await ask('vault.secret-emergency-revoke', { workspaceId, referenceId })
      ).toMatchObject({ stillMayHave: { turns: [], hiddenCount: 0, complete: true } });
      await settleOpenStops(fixture.dataRoot);
      expect(read.saidAboutHolders(read.ofWorkspace)).toEqual(['unknown', 'succeeded']);
    }
  );

  // A-VLT-10, A-VLT-22
  it('records a proved Worker end while a program still has the withdrawn secret', async () => {
    const { fixture, ask, store, startWorker, stopWorker, ...read } = await withdrawals();
    const { dataRoot, workspaceId } = fixture;
    const secret = await store(read.ofWorkspace);
    const { referenceId } = secret;
    const worker = await startWorker(secret);
    const program = await createVaultUseRecordOffMain(dataRoot, {
      ...read.ofWorkspace,
      useId: allocateEntityId('vu'),
      vaultReferenceId: referenceId,
      materialVersion: 1,
      resolvingPath: 'grant',
      grantId: worker.grantId,
      outcome: 'succeeded',
      usedAt: worker.usedAt,
      holderKind: 'program',
      holderId: 'session-of-the-program',
      holderPlace: {
        kind: 'program',
        bootId: 'boot-1',
        pidNamespace: 'pid:[100]',
        initStartTime: '1',
      },
    });
    await ask('vault.secret-emergency-revoke', { workspaceId, referenceId });

    const at = '2026-12-26T00:12:00.000Z';
    stopWorker(worker, at);
    await settleOpenStops(dataRoot);

    expect(await read.endOf(read.ofWorkspace, worker)).toEqual([at, 'release']);
    expect(await read.endOf(read.ofWorkspace, program)).toEqual([null, null]);
    expect(read.saidAboutHolders(read.ofWorkspace)).not.toContain('succeeded');
  });

  // A-VLT-10, A-VLT-13, A-VLT-22
  it.each(['another Worker still has it', 'no other Worker has it'] as const)(
    'says only of the one Worker that lost a secret that it stopped, also after an ordinary withdrawal of that secret: %s',
    async (others) => {
      const { fixture, ask, store, startWorker, stopWorker, takeFromWorker, ...read } =
        await withdrawals();
      const { dataRoot, workspaceId } = fixture;
      const secret = await store(read.ofWorkspace);
      const { referenceId } = secret;
      const asked = await startWorker(secret);
      const other = others === 'no other Worker has it' ? null : await startWorker(secret);

      // The Host is away, so the withdrawal from the one Worker ends before its stop is proved.
      await takeFromWorker(asked);
      await ask('vault.secret-revoke', { workspaceId, referenceId });
      expect(read.saidAboutHolders(read.ofWorkspace)).toEqual(['unknown']);
      const at = '2026-12-26T00:12:00.000Z';
      stopWorker(asked, at);
      await settleOpenStops(dataRoot);

      expect(await read.endOf(read.ofWorkspace, asked)).toEqual([at, 'release']);
      const ofAsked = `vault-use:${asked.useId}`;
      expect(read.saidAboutHolders(read.ofWorkspace, ofAsked)).toEqual(['unknown', 'succeeded']);
      expect(read.saidAboutHolders(read.ofWorkspace)).toEqual(['unknown', 'succeeded']);
      if (other)
        expect(
          await getVaultUseRecordOffMain(dataRoot, read.ofWorkspace, other.useId)
        ).toMatchObject({ stopRequestedAt: null, holderEndedAt: null, holderEndProof: null });
    }
  );

  // A-VLT-10, A-VLT-22
  it('records a proved Worker end while another Workspace that used the same personal secret cannot be read', async () => {
    const { fixture, ask, store, startWorker, stopWorker, ...read } = await withdrawals();
    const { dataRoot } = fixture;
    const otherWorkspace = addWorkspace(fixture, [ADMIN_ACTOR.id]);
    const secret = await store(read.ofPerson);
    const here = await startWorker(secret);
    const there = await startWorker(secret, 'runtime-file', otherWorkspace);
    await ask('vault.user-secret-emergency-revoke', { referenceId: secret.referenceId });
    expect(read.saidAboutHolders(read.ofPerson)).toEqual(['unknown']);
    const at = '2026-12-26T00:12:00.000Z';
    stopWorker(here, at);
    stopWorker(there, at);

    const { dbKey, dbPath } = await workspaceTarget(dataRoot, otherWorkspace, { access: 'read' });
    await getCoreStorageClient(dataRoot).closeDb(dbKey);
    const intact = readFileSync(dbPath);
    // The database of the other Workspace is damaged until it is repaired below.
    writeFileSync(dbPath, 'no database');
    await settleOpenStops(dataRoot);
    expect(await read.endOf(read.ofPerson, here)).toEqual([at, 'release']);
    expect({
      open: (await read.endOf(read.ofPerson, there))?.[0] === null,
      saysThatAllStopped: read.saidAboutHolders(read.ofPerson).includes('succeeded'),
    }).not.toEqual({ open: true, saysThatAllStopped: true });

    await getCoreStorageClient(dataRoot).closeDb(dbKey);
    writeFileSync(dbPath, intact);
    await settleOpenStops(dataRoot);
    expect(await read.endOf(read.ofPerson, there)).toEqual([at, 'release']);
    expect(
      read.saidAboutHolders(read.ofPerson).filter((outcome) => outcome === 'succeeded')
    ).toHaveLength(1);
  });

  // A-VLT-13, A-VLT-22
  it('writes the later success for a login that was quarantined, released and used again', async () => {
    const { fixture, ask, store, startWorker, stopWorker, ...read } = await withdrawals();
    const login = await store(read.ofPerson, { provider: 'codex', accountId: 'account-1' });
    const { referenceId } = login;
    await ask('vault.login-quarantine', { referenceId });
    expect(read.saidAboutHolders(read.ofPerson)).toEqual(['succeeded']);
    await ask('vault.login-release', { referenceId });
    const use = await startWorker(login, 'runtime-token');

    // The Host is away, so the withdrawal ends before the stop is proved.
    await ask('vault.login-quarantine', { referenceId });
    expect(read.saidAboutHolders(read.ofPerson)).toEqual(['succeeded', 'unknown']);
    const at = '2026-12-26T00:12:00.000Z';
    stopWorker(use, at);
    await settleOpenStops(fixture.dataRoot);
    expect(await read.endOf(read.ofPerson, use)).toEqual([at, 'release']);
    const said = ['succeeded', 'unknown', 'succeeded'];
    expect(read.saidAboutHolders(read.ofPerson)).toEqual(said);
    await settleOpenStops(fixture.dataRoot);
    expect(read.saidAboutHolders(read.ofPerson)).toEqual(said);
  });

  // A-VLT-13, A-VLT-22
  it('writes one success for each quarantine of a login when the first one is proved after the release', async () => {
    const { fixture, ask, store, startWorker, stopWorker, ...read } = await withdrawals();
    const login = await store(read.ofPerson, { provider: 'codex', accountId: 'account-1' });
    const { referenceId } = login;
    const use = await startWorker(login, 'runtime-token');
    const expectSaid = (...outcomes: string[]) => {
      expect(read.saidAboutHolders(read.ofPerson)).toEqual(outcomes);
      expect(read.saidAboutHolders(read.ofPerson, `vault-reference:${referenceId}`)).toEqual(
        outcomes
      );
    };
    await ask('vault.login-quarantine', { referenceId });
    await ask('vault.login-release', { referenceId });
    expectSaid('unknown');
    stopWorker(use, '2026-12-26T00:12:00.000Z');
    await settleOpenStops(fixture.dataRoot);
    expectSaid('unknown', 'succeeded');

    for (const _repeat of [1, 2]) {
      await ask('vault.login-quarantine', { referenceId });
      expectSaid('unknown', 'succeeded', 'succeeded');
    }
  });

  // A-VLT-13, A-VLT-22
  it.each(['before its stop is recorded', 'after its stop is recorded'] as const)(
    'writes the one success of a later login quarantine when its first record was refused and a person repeats it %s',
    async (repeated) => {
      const { fixture, execution, ask, store, startWorker, stopWorker, ...read } =
        await withdrawals();
      const { dataRoot } = fixture;
      const login = await store(read.ofPerson, { provider: 'codex', accountId: 'account-1' });
      const { referenceId } = login;
      const ofLogin = `vault-reference:${referenceId}`;
      await ask('vault.login-quarantine', { referenceId });
      await ask('vault.login-release', { referenceId });
      const use = await startWorker(login, 'runtime-token');

      await whileRefused('unknown', dataRoot, async () => {
        const listed = repeated === 'before its stop is recorded';
        execution.knowsOpenSandboxes = listed;
        expect(await ask('vault.login-quarantine', { referenceId })).toMatchObject({
          stillMayHave: { complete: listed },
        });
        execution.knowsOpenSandboxes = true;
      });
      // Only the record is missing: the login stays in quarantine, and the Worker is still to be stopped.
      expect(read.saidAboutHolders(read.ofPerson)).toEqual(['succeeded']);
      expect(read.saidAboutHolders(read.ofPerson, ofLogin)).toEqual(['succeeded']);
      expect(await getVaultReferenceOffMain(dataRoot, read.ofPerson, referenceId)).toMatchObject({
        login: { quarantined: true },
      });
      expect(await getVaultUseRecordOffMain(dataRoot, read.ofPerson, use.useId)).toMatchObject({
        stopRequestedAt: expect.any(String),
        holderEndedAt: null,
        holderEndProof: null,
      });

      const at = '2026-12-26T00:12:00.000Z';
      stopWorker(use, at);
      const expectEndAndSuccesses = async (successes: number) => {
        expect(await read.endOf(read.ofPerson, use)).toEqual([at, 'release']);
        // The refused record may be written later, but only once.
        const said = read.saidAboutHolders(read.ofPerson);
        expect(said.filter((outcome) => outcome === 'succeeded')).toHaveLength(successes);
        expect(said.filter((outcome) => outcome === 'unknown').length).toBeLessThanOrEqual(1);
        expect(read.saidAboutHolders(read.ofPerson, ofLogin)).toEqual(said);
      };
      if (repeated === 'after its stop is recorded') {
        // The stop of this Worker does not complete a list of holders that could not be read.
        await settleOpenStops(dataRoot);
        await expectEndAndSuccesses(1);
      }
      for (const _repeat of [1, 2]) {
        expect(await ask('vault.login-quarantine', { referenceId })).toMatchObject({
          stillMayHave: { turns: [], hiddenCount: 0, complete: true },
        });
        await expectEndAndSuccesses(2);
      }
    }
  );

  // A-VLT-13, A-VLT-22
  it.each(['stored', 'refused'] as const)(
    'writes one success for each of two quarantines of a login with a release between them when the first record of the earlier one was %s and that of the later one was refused',
    async (earlier) => {
      const { fixture, execution, ask, store, startWorker, stopWorker, ...read } =
        await withdrawals();
      const { dataRoot } = fixture;
      const login = await store(read.ofPerson, { provider: 'codex', accountId: 'account-1' });
      const { referenceId } = login;
      const expectSuccesses = (count: number) => {
        const said = read.saidAboutHolders(read.ofPerson);
        expect(said.filter((outcome) => outcome === 'succeeded')).toHaveLength(count);
        expect(read.saidAboutHolders(read.ofPerson, `vault-reference:${referenceId}`)).toEqual(
          said
        );
      };
      const quarantine = async () => {
        execution.knowsOpenSandboxes = false;
        expect(await ask('vault.login-quarantine', { referenceId })).toMatchObject({
          stillMayHave: { complete: false },
        });
        execution.knowsOpenSandboxes = true;
      };
      for (const [record, at] of [
        [earlier, '2026-12-26T00:12:00.000Z'],
        ['refused', '2026-12-26T00:14:00.000Z'],
      ] as const) {
        await ask('vault.login-release', { referenceId });
        const use = await startWorker(login, 'runtime-token');
        if (record === 'refused') await whileRefused('unknown', dataRoot, quarantine);
        else await quarantine();
        stopWorker(use, at);
        await settleOpenStops(dataRoot);
        expect(await read.endOf(read.ofPerson, use)).toEqual([at, 'release']);
        expectSuccesses(0);
      }

      for (const _repeat of [1, 2]) {
        expect(await ask('vault.login-quarantine', { referenceId })).toMatchObject({
          stillMayHave: { turns: [], hiddenCount: 0, complete: true },
        });
        expectSuccesses(2);
      }
    }
  );

  /** Core stops and starts again: what it kept only in its memory is gone. */
  async function restartStorage(dataRoot: string) {
    const before = getCoreStorageClient(dataRoot);
    // The fixture still has its own connections, so this stop is like a crash.
    await shutdownCoreStorageClient(dataRoot).catch(() => {});
    expect(getCoreStorageClient(dataRoot)).not.toBe(before);
  }

  // A-VLT-13, A-VLT-22
  it.each([
    'the Worker of the earlier one had ended',
    'the Workers of both end after the restart',
    'no Worker had the login',
  ] as const)(
    'says once more what a repeat finds when Core restarted with a login in quarantine and the first record of its later quarantine was refused: %s',
    async (workers) => {
      const { fixture, ask, store, startWorker, stopWorker, ...read } = await withdrawals();
      const { dataRoot } = fixture;
      const login = await store(read.ofPerson, { provider: 'codex', accountId: 'account-1' });
      const { referenceId } = login;
      const successes = () =>
        read
          .saidAboutHolders(read.ofPerson, `vault-reference:${referenceId}`)
          .filter((outcome) => outcome === 'succeeded').length;
      const quarantine = () => ask('vault.login-quarantine', { referenceId });
      const startOne = async () =>
        workers === 'no Worker had the login' ? [] : [await startWorker(login, 'runtime-token')];
      const at = '2026-12-26T00:12:00.000Z';
      const stopAll = async (uses: VaultUseRecord[]) => {
        for (const use of uses) stopWorker(use, at);
        await settleOpenStops(dataRoot);
        for (const use of uses)
          expect(await read.endOf(read.ofPerson, use)).toEqual([at, 'release']);
      };

      const earlier = await startOne();
      await quarantine();
      if (workers === 'the Worker of the earlier one had ended') await stopAll(earlier);
      await ask('vault.login-release', { referenceId });
      const later = await startOne();
      const known = successes();
      await whileRefused(later.length ? 'unknown' : 'succeeded', dataRoot, quarantine);
      expect(successes()).toBe(known);

      await restartStorage(dataRoot);
      await stopAll([...earlier, ...later]);

      // The records cannot say whether the later quarantine has its result, so the first repeat adds one.
      const beforeTheRepeat = successes();
      expect(await quarantine()).toMatchObject({
        stillMayHave: { turns: [], hiddenCount: 0, complete: true },
      });
      const afterTheRepeat = successes();
      expect(afterTheRepeat).toBeGreaterThan(beforeTheRepeat);
      // Without a Worker, no other withdrawal still waits for its result.
      if (workers === 'no Worker had the login') expect(afterTheRepeat).toBe(2);
      else expect(afterTheRepeat).toBeGreaterThanOrEqual(2);
      await quarantine();
      expect(successes()).toBe(afterTheRepeat);
    }
  );

  // A-VLT-13, A-VLT-22
  it.each([
    { next: 'it is released and put in quarantine again', owed: 2 },
    { next: 'the first repeat cannot read the list of holders', owed: 1 },
  ] as const)(
    'writes each owed success once for a login in quarantine that had no stored result when Core restarted, when $next',
    async ({ next, owed }) => {
      const { fixture, execution, ask, store, ...read } = await withdrawals();
      const login = await store(read.ofPerson, { provider: 'codex', accountId: 'account-1' });
      const { referenceId } = login;
      const quarantine = () => ask('vault.login-quarantine', { referenceId });
      await whileRefused('succeeded', fixture.dataRoot, quarantine);
      await restartStorage(fixture.dataRoot);
      expect(read.saidAboutHolders(read.ofPerson)).toEqual([]);

      const incomplete: string[] = [];
      if (next === 'it is released and put in quarantine again')
        await ask('vault.login-release', { referenceId });
      else {
        execution.knowsOpenSandboxes = false;
        expect(await quarantine()).toMatchObject({ stillMayHave: { complete: false } });
        execution.knowsOpenSandboxes = true;
        incomplete.push('unknown');
        expect(read.saidAboutHolders(read.ofPerson)).toEqual(incomplete);
      }
      for (const _repeat of [1, 2]) {
        expect(await quarantine()).toMatchObject({
          stillMayHave: { turns: [], hiddenCount: 0, complete: true },
        });
        const said = [...incomplete, ...Array<string>(owed).fill('succeeded')];
        expect(read.saidAboutHolders(read.ofPerson)).toEqual(said);
        expect(read.saidAboutHolders(read.ofPerson, `vault-reference:${referenceId}`)).toEqual(
          said
        );
      }
    }
  );

  // A-VLT-13, A-VLT-22
  it('writes one success for a quarantine of a login that was released before Core restarted', async () => {
    const { fixture, ask, store, ...read } = await withdrawals();
    const login = await store(read.ofPerson, { provider: 'codex', accountId: 'account-1' });
    const { referenceId } = login;
    await ask('vault.login-quarantine', { referenceId });
    await ask('vault.login-release', { referenceId });
    await restartStorage(fixture.dataRoot);
    for (const _repeat of [1, 2]) {
      await ask('vault.login-quarantine', { referenceId });
      expect(read.saidAboutHolders(read.ofPerson)).toEqual(['succeeded', 'succeeded']);
    }
  });

  // A-VLT-13, A-VLT-22
  it.each([
    'the earlier one is unknown and Workers had the login',
    'the earlier one has its success and no Worker had the login',
  ] as const)(
    'writes the refused success of a later login quarantine once although any one read of the first repeat fails: %s',
    async (before) => {
      const { fixture, execution, ask, store, startWorker, stopWorker, ...read } =
        await withdrawals();
      const { dataRoot } = fixture;
      const login = await store(read.ofPerson, { provider: 'codex', accountId: 'account-1' });
      const { referenceId } = login;
      const successes = () =>
        read
          .saidAboutHolders(read.ofPerson, `vault-reference:${referenceId}`)
          .filter((outcome) => outcome === 'succeeded').length;
      const quarantine = () => ask('vault.login-quarantine', { referenceId });
      await quarantine();
      expect(successes()).toBe(1);

      const client = getCoreStorageClient(dataRoot);
      const readStorage = client.read.bind(client);
      // Each round lets the next read fail, until a repeat has no read left that could fail.
      let reads = 0;
      let failing = 0;
      do {
        failing += 1;
        const known = successes();
        let owed = 1;
        await ask('vault.login-release', { referenceId });
        if (before === 'the earlier one is unknown and Workers had the login') {
          const earlier = await startWorker(login, 'runtime-token');
          execution.duringTheWait = async () => {};
          await quarantine();
          await ask('vault.login-release', { referenceId });
          const later = await startWorker(login, 'runtime-token');
          execution.duringTheWait = async () => {
            for (const use of [earlier, later]) stopWorker(use, '2026-12-26T00:12:00.000Z');
          };
          owed = 2;
        }
        await whileRefused('succeeded', dataRoot, quarantine);
        expect(successes()).toBe(known);

        reads = 0;
        let whenItFailed = known;
        const failingRead = vi.spyOn(client, 'read').mockImplementation(((
          ...args: Parameters<typeof readStorage>
        ) => {
          reads += 1;
          if (reads !== failing) return readStorage(...args);
          whenItFailed = successes();
          return Promise.reject(new Error('This read failed.'));
        }) as typeof client.read);
        let complete = false;
        try {
          const answer = (await quarantine().catch(() => null)) as {
            stillMayHave: { complete: boolean };
          } | null;
          complete = answer?.stillMayHave.complete === true;
        } finally {
          failingRead.mockRestore();
        }
        // No success rests on the failed read: after it, Core read something else, or wrote none.
        if (!complete || reads === failing)
          expect(successes(), `read ${failing} failed`).toBe(whenItFailed);
        expect(await quarantine()).toMatchObject({
          stillMayHave: { turns: [], hiddenCount: 0, complete: true },
        });
        expect(successes(), `read ${failing} failed`).toBe(known + owed);
      } while (reads >= failing);
    },
    60_000
  );

  // A-VLT-10, A-VLT-13, A-VLT-22
  it.each(['from the one Worker', 'of the whole secret'] as const)(
    'says once that the Worker stopped and once that all stopped when two withdrawals of a personal secret overlap and the one %s is slow to write',
    async (slow) => {
      const { fixture, execution, ask, store, startWorker, stopWorker, takeFromWorker, ...read } =
        await withdrawals();
      const secret = await store(read.ofPerson);
      const { referenceId } = secret;
      const use = await startWorker(secret);
      /** Makes a request and returns when it waits for the Worker to stop. */
      const untilItWaits = async (request: () => Promise<unknown>) => {
        const waits = Promise.withResolvers<void>();
        const goesOn = Promise.withResolvers<void>();
        execution.duringTheWait = () => {
          waits.resolve();
          return goesOn.promise;
        };
        const answer = request();
        await Promise.race([waits.promise, answer]);
        return () => {
          goesOn.resolve();
          return answer;
        };
      };
      const ofOne = await untilItWaits(() => takeFromWorker(use));
      const ofWhole = await untilItWaits(() =>
        ask('vault.user-secret-emergency-revoke', { referenceId })
      );
      const said = (resource?: string) =>
        [read.ofPerson, read.ofWorkspace].flatMap((owner) =>
          read.saidAboutHolders(owner, resource)
        );
      expect(said()).toEqual([]);

      const at = '2026-12-26T00:12:00.000Z';
      stopWorker(use, at);
      const [finishSlow, finishOther] =
        slow === 'from the one Worker' ? [ofOne, ofWhole] : [ofWhole, ofOne];
      // Storage keeps the next write of the slow request until the other one is ready. The other one
      // may also wait for the slow one, so the pause has an end.
      const writes = Promise.withResolvers<void>();
      const written = Promise.withResolvers<void>();
      const client = getCoreStorageClient(fixture.dataRoot);
      const write = client.write.bind(client);
      const paused = vi.spyOn(client, 'write').mockImplementationOnce((async (
        ...args: Parameters<typeof write>
      ) => {
        writes.resolve();
        await written.promise;
        return write(...args);
      }) as typeof client.write);
      try {
        const slowAnswer = finishSlow();
        await Promise.race([writes.promise, slowAnswer]);
        const otherAnswer = finishOther();
        await Promise.race([otherAnswer, new Promise((resolve) => setTimeout(resolve, 1_000))]);
        written.resolve();
        await Promise.all([slowAnswer, otherAnswer]);
      } finally {
        written.resolve();
        paused.mockRestore();
      }
      await settleOpenStops(fixture.dataRoot);

      expect(await read.endOf(read.ofPerson, use)).toEqual([at, 'release']);
      expect(said(`vault-use:${use.useId}`)).toEqual(['succeeded']);
      const ofSecret = `vault-reference:${referenceId}`;
      expect(read.saidAboutHolders(read.ofPerson, ofSecret)).toEqual(['succeeded']);
      expect(read.saidAboutHolders(read.ofWorkspace, ofSecret)).toEqual([]);
      expect(said()).toEqual(['succeeded', 'succeeded']);
    }
  );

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
