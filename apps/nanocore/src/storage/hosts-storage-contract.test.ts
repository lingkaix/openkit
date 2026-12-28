import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  canonicalWorkerLiveReport,
  type HostObjectStatus,
  WORKER_CONTRACT_V2,
  WORKER_LIVE_STEER_FEATURE,
} from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { listServerAuditEvents } from '../audit-events.js';
import type { CoreServices } from '../composition/core-module.js';
import { createHostsModule } from '../composition/hosts.js';
import { createModules } from '../composition/modules.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { createNanoHostCalls } from '../hosts/nanohost-calls.js';
import {
  mutateNanoHostDesiredObjectsOffMain,
  readNanoHostDesiredObjectOffMain,
  readNanoHostDesiredSetOffMain,
  readNanoHostObjectBlobOffMain,
  readWorkerImageSettlementOffMain,
  reconcileNanoHostHandoffOutboxOffMain,
  recordWorkerImageSettlementOffMain,
} from '../hosts/nanohost-desired-objects-storage-ops.js';
import {
  ControlRuntimeTargetInputSchema,
  mutateNanoHostRuntimeTargetOffMain,
  readNanoHostFencingTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
} from '../hosts/nanohost-lifecycle.js';
import { admitNativeNanoHostTransportConnection } from '../hosts/nanohost-transport-admission.js';
import {
  getNanoHostTransportDeliveryOffMain,
  getNanoHostTransportIdentityOffMain,
  getNanoHostTransportTokenOffMain,
  isNanoHostStorageAvailableOffMain,
  listNanoHostTransportTokensOffMain,
  mutateNanoHostTransportOffMain,
  recordNanoHostTransportAuditOffMain,
  verifyCurrentDeploymentAdminOffMain,
} from '../hosts/nanohost-transport-native.js';
import {
  type AdmittedNanoHostTransportStorage,
  createTargetPublicationBarrier,
  transitionAdmittedNanoHostRuntimeTarget,
} from '../hosts/nanohost-transport-owner.js';
import transportRevision from '../hosts/nanohost-transport-revision.json' with { type: 'json' };
import {
  consumeNanoHostPhysicalConnectionAdmission,
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../hosts/nanohost-transport-session.js';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
} from '../hosts/nanohost-transport-token.js';
import {
  requireCompatibleWorkerContract,
  WorkerReleaseIncompatibleError,
} from '../runtime/worker-contract-check.js';
import { ControlStoreBusyError } from './control-store-config.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import {
  type AbsoluteMonotonicDeadline,
  deadlineFromTimeoutMs,
  remainingTimeMs,
} from './core-write-time.js';
import { coreDbPath, serverStoragePath } from './fs-layout.js';
import { HOST_BINDING } from './lifecycle-bindings-hosts.js';
import { applyNativeScopeMigrations, applyServerOwnerJournal } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { fenceHost } from './test-support/fenced-host.js';

const roots: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createHostsFixture(): { readonly dataRoot: string } {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-hosts-contract-'));
  roots.push(dataRoot);

  const corePath = coreDbPath(dataRoot);
  mkdirSync(dirname(corePath), { recursive: true });
  const core = new Database(corePath);
  try {
    applyNativeScopeMigrations(core, 'core');
    core.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    core.close();
  }

  const nhPath = serverStoragePath(dataRoot, 'nanohost');
  mkdirSync(dirname(nhPath), { recursive: true });
  const nh = new Database(nhPath);
  try {
    applyServerOwnerJournal(nh, 'nanohost', () => new Database(':memory:'));
    nh.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    nh.close();
  }

  return { dataRoot };
}

describe('Hosts shared off-Main storage contract', () => {
  it('checks availability and fails closed when nanohost DB is absent', async () => {
    const emptyRoot = mkdtempSync(join(tmpdir(), 'openkit-hosts-empty-'));
    roots.push(emptyRoot);
    expect(await isNanoHostStorageAvailableOffMain(emptyRoot)).toBe(false);

    const { dataRoot } = createHostsFixture();
    expect(await isNanoHostStorageAvailableOffMain(dataRoot)).toBe(true);
  });

  it('enrolls, verifies, rotates, aborts, decommissions, and audits tokens without leaking secrets', async () => {
    const { dataRoot } = createHostsFixture();
    const adminUserId = allocateEntityId('usr');
    const identityId = 'nh_primary';
    const deploymentId = 'dep_hosts_test';
    const tokenId1 = allocateEntityId('nhtok');
    const secret1 = createOpenKitAccessTokenSecret();
    const hash1 = hashOpenKitAccessTokenSecret(secret1);
    const expiresAt = '2099-01-01T00:00:00.000Z';

    const enrolled = await mutateNanoHostTransportOffMain(dataRoot, {
      kind: 'enroll',
      record: {
        tokenId: tokenId1,
        tokenHash: hash1,
        ownerNanoHostIdentityId: identityId,
        deploymentId,
        responsibleServerAdminActorId: adminUserId,
        expiresAt,
      },
    });
    expect(enrolled.kind).toBe('record');
    if (enrolled.kind !== 'record' || !enrolled.record) throw new Error('expected record');
    expect(enrolled.record.tokenId).toBe(tokenId1);
    expect(enrolled.record.status).toBe('active');
    expect(JSON.stringify(enrolled.record)).not.toContain(secret1);
    expect(JSON.stringify(enrolled.record)).not.toContain(hash1);

    // Duplicate enrollment on active identity is refused.
    await expect(
      mutateNanoHostTransportOffMain(dataRoot, {
        kind: 'enroll',
        record: {
          tokenId: allocateEntityId('nhtok'),
          tokenHash: hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret()),
          ownerNanoHostIdentityId: identityId,
          deploymentId,
          responsibleServerAdminActorId: adminUserId,
          expiresAt,
        },
      })
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });

    const identity = await getNanoHostTransportIdentityOffMain(dataRoot, identityId, deploymentId);
    expect(identity?.status).toBe('active');

    const delivery = await getNanoHostTransportDeliveryOffMain(dataRoot, tokenId1);
    expect(delivery?.issuanceGeneration).toBe(1);
    expect(delivery?.token.tokenId).toBe(tokenId1);

    // Verify by hash updates lastUsed fields; wrong hash returns null.
    const verified = await mutateNanoHostTransportOffMain(dataRoot, {
      kind: 'verify',
      tokenHash: hash1,
      channel: 'nanohost-transport',
      source: 'contract-test',
    });
    expect(verified.kind === 'record' && verified.record?.lastUsedChannel).toBe(
      'nanohost-transport'
    );
    const wrongVerify = await mutateNanoHostTransportOffMain(dataRoot, {
      kind: 'verify',
      tokenHash: hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret()),
    });
    expect(wrongVerify).toEqual({ kind: 'record', record: null });

    // Rotate -> abort restores predecessor and revokes successor.
    const tokenId2 = allocateEntityId('nhtok');
    const hash2 = hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret());
    const rotated = await mutateNanoHostTransportOffMain(dataRoot, {
      kind: 'rotate',
      tokenId: tokenId1,
      successorTokenId: tokenId2,
      successorTokenHash: hash2,
      overlapSeconds: 300,
    });
    expect(rotated.kind === 'rotation' && rotated.result?.record.tokenId).toBe(tokenId2);
    expect(rotated.kind === 'rotation' && rotated.result?.rotatedRecord.status).toBe('rotated');

    const aborted = await mutateNanoHostTransportOffMain(dataRoot, {
      kind: 'abort',
      predecessorTokenId: tokenId1,
      successorTokenId: tokenId2,
    });
    expect(aborted.kind === 'abort' && aborted.result?.predecessor.status).toBe('active');
    expect(aborted.kind === 'abort' && aborted.result?.successor.status).toBe('revoked');

    const listed = await listNanoHostTransportTokensOffMain(dataRoot);
    expect(listed.map((r) => r.tokenId).sort()).toEqual([tokenId1, tokenId2].sort());
    for (const row of listed) {
      expect(row).not.toHaveProperty('tokenHash');
      expect(row).not.toHaveProperty('token_hash');
    }

    // Record lifecycle audit via shared Entry audit op and verify it landed in core.sqlite.
    await recordNanoHostTransportAuditOffMain(dataRoot, {
      kind: 'lifecycle-audit',
      action: 'nanohost.transport.enroll',
      record: enrolled.record,
      actorUserId: adminUserId,
    });
    const audits = await listServerAuditEvents(dataRoot, CORE_CALLER);
    expect(audits.some((a) => a.action === 'nanohost.transport.enroll')).toBe(true);

    // Decommission revokes remaining active tokens and blocks further verification.
    const decommissioned = await mutateNanoHostTransportOffMain(dataRoot, {
      kind: 'decommission',
      identityId,
      deploymentId,
    });
    expect(decommissioned.kind === 'decommission' && decommissioned.records.length).toBe(1);
    expect((await getNanoHostTransportTokenOffMain(dataRoot, tokenId1))?.status).toBe('revoked');
    expect(
      await mutateNanoHostTransportOffMain(dataRoot, { kind: 'verify', tokenHash: hash1 })
    ).toEqual({ kind: 'record', record: null });
  });

  it('enforces current deployment administrator authority fail-closed across Core and NanoHost', async () => {
    const { dataRoot } = createHostsFixture();
    const adminUserId = allocateEntityId('usr');
    const adminTokenId = allocateEntityId('tok');
    const revokedTokenId = allocateEntityId('tok');

    const core = new Database(coreDbPath(dataRoot));
    core
      .prepare(
        `INSERT INTO users (id, display_name, email, status)
         VALUES (?, 'Admin', 'admin@example.com', 'active')`
      )
      .run(adminUserId);
    core
      .prepare(
        `INSERT INTO openkit_access_tokens (
           token_id, token_hash, owner_user_id, scope, workspace_ids_json, status,
           issued_at, expires_at
         ) VALUES (?, ?, ?, 'server-admin', '[]', 'active', '2026-12-22T00:00:00.000Z', '2099-01-01T00:00:00.000Z')`
      )
      .run(adminTokenId, 'a'.repeat(64), adminUserId);
    core
      .prepare(
        `INSERT INTO openkit_access_tokens (
           token_id, token_hash, owner_user_id, scope, workspace_ids_json, status,
           issued_at, expires_at, revoked_at
         ) VALUES (?, ?, ?, 'server-admin', '[]', 'revoked', '2026-12-22T00:00:00.000Z', '2099-01-01T00:00:00.000Z', '2026-12-22T00:01:00.000Z')`
      )
      .run(revokedTokenId, 'b'.repeat(64), adminUserId);
    core.close();

    const validAuth = await verifyCurrentDeploymentAdminOffMain(dataRoot, {
      kind: 'token',
      userId: adminUserId,
      tokenId: adminTokenId,
      tokenScope: 'server-admin',
    });
    expect(validAuth.isDeploymentAdministrator).toBe(true);

    const revokedAuth = await verifyCurrentDeploymentAdminOffMain(dataRoot, {
      kind: 'token',
      userId: adminUserId,
      tokenId: revokedTokenId,
      tokenScope: 'server-admin',
    });
    expect(revokedAuth.isDeploymentAdministrator).toBe(false);

    // Non-admin caller attempting an actor-scoped mutation is refused fail-closed.
    await expect(
      mutateNanoHostTransportOffMain(
        dataRoot,
        {
          kind: 'enroll',
          actor: {
            kind: 'token',
            userId: adminUserId,
            tokenId: revokedTokenId,
            tokenScope: 'server-admin',
          },
          record: {
            tokenId: allocateEntityId('nhtok'),
            tokenHash: hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret()),
            ownerNanoHostIdentityId: 'nh_denied',
            deploymentId: 'dep_denied',
            responsibleServerAdminActorId: adminUserId,
            expiresAt: '2099-01-01T00:00:00.000Z',
          },
        },
        {
          caller: {
            kind: 'user',
            userId: adminUserId,
            isDeploymentAdministrator: false,
          },
        }
      )
    ).rejects.toMatchObject({ code: 'deployment_admin_required', status: 403 });

    expect(
      await getNanoHostTransportIdentityOffMain(dataRoot, 'nh_denied', 'dep_denied')
    ).toBeNull();
  });

  it('drives Host lifecycle transitions (H1-H4) exclusively through the runner and blocks fenced or stale targets', async () => {
    const { dataRoot } = createHostsFixture();
    expect(await readNanoHostRuntimeTargetOffMain(dataRoot, 'nh_1')).toBeNull();
    expect(await readNanoHostFencingTargetOffMain(dataRoot, 'nh_1')).toBeNull();

    const epoch1 = allocateEntityId('hepoch');
    const epoch2 = allocateEntityId('hepoch');
    const receiptStore = 'a'.repeat(64);

    // 1. Allocate creates Host in Unreachable state (gen = 1).
    const allocated = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_1',
      identityId: 'nh_1',
      deploymentId: 'dep_1',
      observedAt: '2026-12-22T01:00:00.000Z',
    });
    expect(allocated).toMatchObject({
      targetId: 'nh_1',
      connectionGeneration: 1,
      ready: false,
      physicalEpoch: null,
    });
    expect(await readNanoHostFencingTargetOffMain(dataRoot, 'nh_1')).toEqual({
      targetId: 'nh_1',
      connectionGeneration: 1,
    });

    // 2. Ready transitions Unreachable -> Online (H2) and commits monotonic hostSequence=1.
    const ready1 = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_1',
      identityId: 'nh_1',
      deploymentId: 'dep_1',
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch1,
      receiptStoreId: receiptStore,
      hostSequence: 1,
      slotCount: 2,
      observedAt: '2026-12-22T01:01:00.000Z',
    });
    expect(ready1).toMatchObject({
      targetId: 'nh_1',
      connectionGeneration: 1,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch1,
      slotCount: 2,
    });

    // 3. Stale hostSequence is refused fail-closed with nanohost_stale_host_sequence (409).
    await expect(
      mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        kind: 'ready',
        targetId: 'nh_1',
        identityId: 'nh_1',
        deploymentId: 'dep_1',
        connectionGeneration: 1,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch: epoch1,
        receiptStoreId: receiptStore,
        hostSequence: 1,
        slotCount: 1,
        observedAt: '2026-12-22T01:01:30.000Z',
      })
    ).rejects.toMatchObject({ code: 'nanohost_stale_host_sequence', status: 409 });

    // 4. Allocate gen=2 on Online target preserves epoch for reattach; new epoch triggers H1 -> H2.
    const alloc2 = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_1',
      identityId: 'nh_1',
      deploymentId: 'dep_1',
      observedAt: '2026-12-22T01:02:00.000Z',
    });
    expect(alloc2).toMatchObject({
      connectionGeneration: 2,
      ready: false,
      physicalEpoch: epoch1,
    });
    // Superseded generation 1 cannot settle ready on generation 2.
    await expect(
      mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        kind: 'ready',
        targetId: 'nh_1',
        identityId: 'nh_1',
        deploymentId: 'dep_1',
        connectionGeneration: 1,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch: epoch2,
        receiptStoreId: receiptStore,
        hostSequence: 1,
        slotCount: 1,
        observedAt: '2026-12-22T01:02:15.000Z',
      })
    ).rejects.toMatchObject({ code: 'runtime_target_refused', status: 409 });

    const ready2 = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_1',
      identityId: 'nh_1',
      deploymentId: 'dep_1',
      connectionGeneration: 2,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch2,
      receiptStoreId: receiptStore,
      hostSequence: 1,
      slotCount: 1,
      observedAt: '2026-12-22T01:03:00.000Z',
    });
    expect(ready2).toMatchObject({
      connectionGeneration: 2,
      ready: true,
      physicalEpoch: epoch2,
    });

    // 5. Ordinary close revokes placement without inventing H1 Host loss; lease expiry triggers H1.
    const closed = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'close',
      targetId: 'nh_1',
      closedGeneration: 2,
      authoritativeGeneration: null,
      observedAt: '2026-12-22T01:04:00.000Z',
    });
    expect(closed).toMatchObject({
      connectionGeneration: 2,
      ready: false,
      physicalEpoch: epoch2,
      predecessorFenced: true,
    });
    const lost = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'lease-expired',
      targetId: 'nh_1',
      expectedPhysicalEpoch: epoch2,
      observedAt: '2026-12-22T01:04:30.000Z',
    });
    expect(lost).toMatchObject({
      connectionGeneration: 2,
      ready: false,
      physicalEpoch: null,
      predecessorFenced: true,
    });

    // 6. Operator fence transitions Unreachable -> Fenced (H4), which is terminal and immutable.
    await fenceHost(dataRoot, 'nh_1');
    expect(await readNanoHostRuntimeTargetOffMain(dataRoot, 'nh_1')).toMatchObject({
      targetId: 'nh_1',
      connectionGeneration: 2,
      ready: false,
      fenced: true,
      physicalEpoch: null,
    });

    // 7. Fenced target refuses later allocate and ready fail-closed (never reopens or settles work).
    await expect(
      mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        kind: 'allocate',
        targetId: 'nh_1',
        identityId: 'nh_1',
        deploymentId: 'dep_1',
        observedAt: '2026-12-22T01:06:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'runtime_target_refused', status: 409 });
    await expect(
      mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        kind: 'ready',
        targetId: 'nh_1',
        identityId: 'nh_1',
        deploymentId: 'dep_1',
        connectionGeneration: 2,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch: epoch2,
        receiptStoreId: receiptStore,
        hostSequence: 2,
        slotCount: 1,
        observedAt: '2026-12-22T01:06:30.000Z',
      })
    ).rejects.toMatchObject({ code: 'runtime_target_refused', status: 409 });
  });

  it('enforces openkit-worker-v2 contract, supported adapter pairs, features, and continuity (RG-B7)', () => {
    const valid = requireCompatibleWorkerContract(
      {
        contract: WORKER_CONTRACT_V2,
        adapters: [{ kind: 'codex', nativeVersion: '0.169.0', features: [] }],
      },
      { requiredAdapterKind: 'codex' }
    );
    expect(valid.contract).toBe(WORKER_CONTRACT_V2);
    const canonical = canonicalWorkerLiveReport(valid);

    // Continuity check passes when report is unchanged and fails closed on drift.
    expect(
      requireCompatibleWorkerContract(
        {
          contract: WORKER_CONTRACT_V2,
          adapters: [{ kind: 'codex', nativeVersion: '0.169.0', features: [] }],
        },
        { requiredAdapterKind: 'codex', previousCanonicalReport: canonical }
      ).contract
    ).toBe(WORKER_CONTRACT_V2);

    // Unsupported adapter version (codex 0.168.0) and missing required features fail closed.
    for (const bad of [
      undefined,
      null,
      {},
      {
        contract: 'openkit-worker-v1',
        adapters: [{ kind: 'codex', nativeVersion: '0.169.0', features: [] }],
      },
      { contract: WORKER_CONTRACT_V2, adapters: 'codex' },
      { contract: WORKER_CONTRACT_V2, adapters: [] },
      {
        contract: WORKER_CONTRACT_V2,
        adapters: [{ kind: 'codex', nativeVersion: '0.168.0', features: [] }],
      },
    ]) {
      expect(() => requireCompatibleWorkerContract(bad)).toThrowError(
        WorkerReleaseIncompatibleError
      );
      try {
        requireCompatibleWorkerContract(bad);
      } catch (err) {
        expect(err).toMatchObject({ code: 'worker_release_incompatible', status: 409 });
      }
    }

    expect(() =>
      requireCompatibleWorkerContract(
        {
          contract: WORKER_CONTRACT_V2,
          adapters: [{ kind: 'codex', nativeVersion: '0.169.0', features: [] }],
        },
        { requiredAdapterKind: 'codex', requiredFeatures: ['stream-checkpoint'] }
      )
    ).toThrowError(WorkerReleaseIncompatibleError);

    expect(() =>
      requireCompatibleWorkerContract(
        {
          contract: WORKER_CONTRACT_V2,
          adapters: [{ kind: 'codex', nativeVersion: '0.169.0', features: ['extra'] }],
        },
        { previousCanonicalReport: canonical }
      )
    ).toThrowError(WorkerReleaseIncompatibleError);

    // B1 regression (RG-B7): requiredFeatures must match the selected adapter, never another adapter in the report.
    const twoAdapters = {
      contract: WORKER_CONTRACT_V2,
      adapters: [
        { kind: 'codex', nativeVersion: '0.169.0', features: [] },
        { kind: 'pi', nativeVersion: '1.5.2', features: [WORKER_LIVE_STEER_FEATURE] },
      ],
    };
    expect(() =>
      requireCompatibleWorkerContract(twoAdapters, {
        requiredFeatures: [WORKER_LIVE_STEER_FEATURE],
      })
    ).toThrowError(WorkerReleaseIncompatibleError);
    expect(() =>
      requireCompatibleWorkerContract(twoAdapters, {
        requiredAdapterKind: 'codex',
        requiredFeatures: [WORKER_LIVE_STEER_FEATURE],
      })
    ).toThrowError(WorkerReleaseIncompatibleError);
    expect(
      requireCompatibleWorkerContract(twoAdapters, {
        requiredAdapterKind: 'pi',
        requiredFeatures: [WORKER_LIVE_STEER_FEATURE],
      }).contract
    ).toBe(WORKER_CONTRACT_V2);
  });

  it('wires all 6 Hosts operations and transport admission route through composition/hosts.ts without Main SQLite', async () => {
    const { dataRoot } = createHostsFixture();
    const epoch = allocateEntityId('hepoch');
    const deploymentId = allocateEntityId('dep');
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_comp',
      identityId: 'nh_comp',
      deploymentId,
      observedAt: '2026-12-22T02:00:00.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_comp',
      identityId: 'nh_comp',
      deploymentId,
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch,
      receiptStoreId: 'd'.repeat(64),
      hostSequence: 1,
      slotCount: 1,
      observedAt: '2026-12-22T02:00:05.000Z',
    });

    const services = {
      dataRoot,
      admission: { dataRoot },
      mode: 'server',
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      runtimeConfig: {
        current: () => ({
          openKitConfig: {
            nanohost: {
              identityId: 'nh_comp',
              deploymentId,
            },
          },
        }),
        bindNanoHostTransportFence: () => () => false,
      },
    } as unknown as CoreServices;

    const modules = createModules(services);
    expect(modules.some((m) => m.owner === 'Hosts')).toBe(true);
    const executionModule = modules.find((m) => m.owner === 'Execution');
    expect(executionModule).toBeDefined();
    expect(typeof executionModule?.readers?.automation).toBe('function');

    const hostsModule = createHostsModule(services);
    expect(typeof hostsModule.stop).toBe('function');
    await hostsModule.stop?.();
    expect(Object.keys(hostsModule.operations ?? {}).sort()).toEqual([
      'nanohost.decommission',
      'nanohost.enroll',
      'nanohost.runtime-target',
      'nanohost.token-issue',
      'nanohost.token-rotate',
      'nanohost.token-rotation-abort',
    ]);
    expect(typeof hostsModule.selfAuthenticatedRoutes).toBe('function');

    const statusHandler = hostsModule.operations?.['nanohost.runtime-target'];
    expect(statusHandler).toBeDefined();
    const status = await statusHandler!({}, {
      kind: 'public',
      actor: { kind: 'local', userId: allocateEntityId('usr') },
      actorRef: { kind: 'user', id: allocateEntityId('usr') },
    } as never);
    expect(status).toMatchObject({
      identityId: 'nh_comp',
      deploymentId,
      connectionGeneration: 1,
      ready: true,
      physicalEpoch: epoch,
    });
  });

  it('refuses a late ready report after the same connection generation was closed (A4)', async () => {
    const { dataRoot } = createHostsFixture();
    const nhPath = serverStoragePath(dataRoot, 'nanohost');
    const epoch1 = allocateEntityId('hepoch');
    const epoch2 = allocateEntityId('hepoch');
    const deploymentId = allocateEntityId('dep');
    const receiptStoreId = 'c'.repeat(64);

    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_a4',
      identityId: 'nh_a4',
      deploymentId,
      observedAt: '2026-12-22T03:00:00.000Z',
    });
    const ready1 = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_a4',
      identityId: 'nh_a4',
      deploymentId,
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch1,
      receiptStoreId,
      hostSequence: 1,
      slotCount: 1,
      observedAt: '2026-12-22T03:00:01.000Z',
    });
    expect(ready1?.ready).toBe(true);

    // Close generation 1 with no remaining authority -> Unreachable, closed_up_to_generation=1.
    const closed = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'close',
      targetId: 'nh_a4',
      closedGeneration: 1,
      authoritativeGeneration: null,
      observedAt: '2026-12-22T03:00:02.000Z',
    });
    expect(closed?.ready).toBe(false);

    // Late ready report (higher sequence 2) on closed generation 1 refuses for BOTH same and fresh epochs!
    await expect(
      mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        kind: 'ready',
        targetId: 'nh_a4',
        identityId: 'nh_a4',
        deploymentId,
        connectionGeneration: 1,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch: epoch1,
        receiptStoreId,
        hostSequence: 2,
        slotCount: 1,
        observedAt: '2026-12-22T03:00:03.000Z',
      })
    ).rejects.toMatchObject({ code: 'runtime_target_refused', status: 409 });

    await expect(
      mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        kind: 'ready',
        targetId: 'nh_a4',
        identityId: 'nh_a4',
        deploymentId,
        connectionGeneration: 1,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch: epoch2,
        receiptStoreId,
        hostSequence: 2,
        slotCount: 1,
        observedAt: '2026-12-22T03:00:04.000Z',
      })
    ).rejects.toMatchObject({ code: 'runtime_target_refused', status: 409 });

    // Stored Host row remains Online (reattach_pending=1, ready=0), generation 1, closed_up_to_generation 1.
    const nh = new Database(nhPath, { readonly: true });
    try {
      const targetRow = nh
        .prepare(
          'SELECT lifecycle_state, ready, reattach_pending, connection_generation FROM nanohost_runtime_targets WHERE target_id = ?'
        )
        .get('nh_a4') as {
        lifecycle_state: string;
        ready: number;
        reattach_pending: number;
        connection_generation: number;
      };
      expect(targetRow).toEqual({
        lifecycle_state: 'Online',
        ready: 0,
        reattach_pending: 1,
        connection_generation: 1,
      });
      const epochRow = nh
        .prepare(
          'SELECT closed_up_to_generation FROM nanohost_physical_epochs WHERE runtime_target_id = ? AND physical_epoch = ?'
        )
        .get('nh_a4', epoch1) as { closed_up_to_generation: number };
      expect(epochRow.closed_up_to_generation).toBe(1);
    } finally {
      nh.close();
    }

    // Allocating a fresh connection generation 2 allows the new connection to become Online cleanly.
    const alloc2 = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_a4',
      identityId: 'nh_a4',
      deploymentId,
      observedAt: '2026-12-22T03:00:05.000Z',
    });
    expect(alloc2?.connectionGeneration).toBe(2);
    const ready2 = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_a4',
      identityId: 'nh_a4',
      deploymentId,
      connectionGeneration: 2,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch2,
      receiptStoreId,
      hostSequence: 1,
      slotCount: 1,
      observedAt: '2026-12-22T03:00:06.000Z',
    });
    expect(ready2?.ready).toBe(true);
    expect(ready2?.connectionGeneration).toBe(2);
  });

  it('refuses a first ready report when connection generation 1 was closed before any Epoch was reported (A1)', async () => {
    const { dataRoot } = createHostsFixture();
    const nhPath = serverStoragePath(dataRoot, 'nanohost');
    const epoch1 = allocateEntityId('hepoch');
    const epoch2 = allocateEntityId('hepoch');
    const deploymentId = allocateEntityId('dep');
    const receiptStoreId = 'd'.repeat(64);

    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_pre_close',
      identityId: 'nh_pre_close',
      deploymentId,
      observedAt: '2026-12-22T04:00:00.000Z',
    });

    // Close generation 1 BEFORE any ready report (physical_epoch is still null).
    const closed = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'close',
      targetId: 'nh_pre_close',
      closedGeneration: 1,
      authoritativeGeneration: null,
      observedAt: '2026-12-22T04:00:01.000Z',
    });
    expect(closed?.ready).toBe(false);
    expect(closed?.physicalEpoch).toBeNull();

    // First ready report arriving on closed generation 1 MUST refuse.
    await expect(
      mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        kind: 'ready',
        targetId: 'nh_pre_close',
        identityId: 'nh_pre_close',
        deploymentId,
        connectionGeneration: 1,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch: epoch1,
        receiptStoreId,
        hostSequence: 1,
        slotCount: 1,
        observedAt: '2026-12-22T04:00:02.000Z',
      })
    ).rejects.toMatchObject({ code: 'runtime_target_refused', status: 409 });

    // Stored Host remains Unreachable, ready=0, generation=1, closed_up_to_generation=1.
    const nh = new Database(nhPath, { readonly: true });
    try {
      const targetRow = nh
        .prepare(
          'SELECT lifecycle_state, ready, connection_generation FROM nanohost_runtime_targets WHERE target_id = ?'
        )
        .get('nh_pre_close') as {
        lifecycle_state: string;
        ready: number;
        connection_generation: number;
      };
      expect(targetRow).toEqual({
        lifecycle_state: 'Unreachable',
        ready: 0,
        connection_generation: 1,
      });
      const floor = nh
        .prepare(
          'SELECT MAX(closed_up_to_generation) AS maxClosed FROM nanohost_physical_epochs WHERE runtime_target_id = ?'
        )
        .get('nh_pre_close') as { maxClosed: number };
      expect(floor.maxClosed).toBe(1);
    } finally {
      nh.close();
    }

    // Allocating generation 2 succeeds and admits the new connection cleanly.
    const alloc2 = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_pre_close',
      identityId: 'nh_pre_close',
      deploymentId,
      observedAt: '2026-12-22T04:00:03.000Z',
    });
    expect(alloc2?.connectionGeneration).toBe(2);
    const ready2 = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_pre_close',
      identityId: 'nh_pre_close',
      deploymentId,
      connectionGeneration: 2,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch2,
      receiptStoreId,
      hostSequence: 1,
      slotCount: 1,
      observedAt: '2026-12-22T04:00:04.000Z',
    });
    expect(ready2?.ready).toBe(true);
    expect(ready2?.connectionGeneration).toBe(2);
  });

  it('CR-HOST-GUARD-1222: enforces required monotonic sequence (A2), same-boot nonempty return after H1, and pre-Ready closure separation', async () => {
    const { dataRoot } = createHostsFixture();
    const nhPath = serverStoragePath(dataRoot, 'nanohost');
    const epoch1 = allocateEntityId('hepoch');
    const epoch2 = allocateEntityId('hepoch');
    const deploymentId = allocateEntityId('dep');
    const receiptStoreId = 'e'.repeat(64);
    const liveSbx = allocateEntityId('sbxi');

    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_seq',
      identityId: 'nh_seq',
      deploymentId,
      observedAt: '2026-12-22T05:00:00.000Z',
    });

    // Omitting hostSequence is refused at validation (review-n2-0c6c50437 A2).
    await expect(
      mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        kind: 'ready',
        targetId: 'nh_seq',
        identityId: 'nh_seq',
        deploymentId,
        connectionGeneration: 1,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch: epoch1,
        receiptStoreId,
        observedAt: '2026-12-22T05:00:01.000Z',
      } as never)
    ).rejects.toThrow();

    // Brand-new boot Epoch cannot report nonempty liveSandboxes on first H2.
    await expect(
      mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        kind: 'ready',
        targetId: 'nh_seq',
        identityId: 'nh_seq',
        deploymentId,
        connectionGeneration: 1,
        predecessorFenced: true,
        ready: true,
        freshEmpty: false,
        liveSandboxes: [liveSbx],
        liveMounts: [],
        physicalEpoch: epoch1,
        receiptStoreId,
        hostSequence: 20,
        slotCount: 1,
        observedAt: '2026-12-22T05:00:01.000Z',
      })
    ).rejects.toMatchObject({ code: 'runtime_target_refused', status: 409 });

    // Valid first H2 at sequence 20 succeeds.
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_seq',
      identityId: 'nh_seq',
      deploymentId,
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch1,
      receiptStoreId,
      hostSequence: 20,
      slotCount: 1,
      observedAt: '2026-12-22T05:00:02.000Z',
    });

    // Close generation 1, allocate generation 2, and close generation 2 BEFORE Ready:
    // epoch1 closure watermark must stay 1 (NOT advance to 2 from staged pre-Ready close!).
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'close',
      targetId: 'nh_seq',
      closedGeneration: 1,
      authoritativeGeneration: null,
      observedAt: '2026-12-22T05:00:03.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_seq',
      identityId: 'nh_seq',
      deploymentId,
      observedAt: '2026-12-22T05:00:04.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'close',
      targetId: 'nh_seq',
      closedGeneration: 2,
      authoritativeGeneration: null,
      observedAt: '2026-12-22T05:00:05.000Z',
    });
    const nhCheck = new Database(nhPath, { readonly: true });
    try {
      const epochRow = nhCheck
        .prepare(
          'SELECT closed_up_to_generation FROM nanohost_physical_epochs WHERE runtime_target_id = ? AND physical_epoch = ?'
        )
        .get('nh_seq', epoch1) as { closed_up_to_generation: number };
      expect(epochRow.closed_up_to_generation).toBe(1);
    } finally {
      nhCheck.close();
    }

    // Lease expiry transitions Online -> Unreachable (H1).
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'lease-expired',
      targetId: 'nh_seq',
      expectedPhysicalEpoch: epoch1,
      observedAt: '2026-12-22T05:00:06.000Z',
    });
    const alloc3 = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_seq',
      identityId: 'nh_seq',
      deploymentId,
      observedAt: '2026-12-22T05:00:07.000Z',
    });
    expect(alloc3?.connectionGeneration).toBe(3);

    // Lower sequence 19 and omitted sequence both refuse on generation 3 (A2).
    await expect(
      mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        kind: 'ready',
        targetId: 'nh_seq',
        identityId: 'nh_seq',
        deploymentId,
        connectionGeneration: 3,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch: epoch1,
        receiptStoreId,
        hostSequence: 19,
        slotCount: 1,
        observedAt: '2026-12-22T05:00:08.000Z',
      })
    ).rejects.toMatchObject({ code: 'nanohost_stale_host_sequence', status: 409 });

    // Same-boot nonempty return after H1 with strictly higher sequence 21 SUCCEEDS!
    const returned = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_seq',
      identityId: 'nh_seq',
      deploymentId,
      connectionGeneration: 3,
      predecessorFenced: true,
      ready: true,
      freshEmpty: false,
      liveSandboxes: [liveSbx],
      liveMounts: [],
      physicalEpoch: epoch1,
      receiptStoreId,
      hostSequence: 21,
      slotCount: 1,
      observedAt: '2026-12-22T05:00:09.000Z',
    });
    expect(returned?.ready).toBe(true);
    expect(returned?.freshEmpty).toBe(false);
    expect(returned?.physicalEpoch).toBe(epoch1);

    // A brand-new boot Epoch (epoch2) with nonempty liveSandboxes still refuses after H1.
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'lease-expired',
      targetId: 'nh_seq',
      expectedPhysicalEpoch: epoch1,
      observedAt: '2026-12-22T05:00:10.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_seq',
      identityId: 'nh_seq',
      deploymentId,
      observedAt: '2026-12-22T05:00:11.000Z',
    });
    await expect(
      mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        kind: 'ready',
        targetId: 'nh_seq',
        identityId: 'nh_seq',
        deploymentId,
        connectionGeneration: 4,
        predecessorFenced: true,
        ready: true,
        freshEmpty: false,
        liveSandboxes: [liveSbx],
        liveMounts: [],
        physicalEpoch: epoch2,
        receiptStoreId,
        hostSequence: 1,
        slotCount: 1,
        observedAt: '2026-12-22T05:00:12.000Z',
      })
    ).rejects.toMatchObject({ code: 'runtime_target_refused', status: 409 });
  });

  it('reopens a failed image before and after the Host forgets it', async () => {
    // T17b. The Host releases the place, but a lookup by id still returns the original failure.
    const { dataRoot } = createHostsFixture();
    const targetId = 'nh_failed_image';
    const identity = { targetId, identityId: targetId, deploymentId: allocateEntityId('dep') };
    const session = {
      physicalEpoch: allocateEntityId('hepoch'),
      receiptStoreId: 'b'.repeat(64),
      connectionGeneration: 1,
    };
    const pinnedReady = { ...identity, ...session, connectionId: 'conn_failed_image' };
    const observedAt = '2026-12-22T08:00:00.000Z';
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      ...identity,
      observedAt,
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      ...identity,
      ...session,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      hostSequence: 1,
      slotCount: 1,
      observedAt,
    });
    const id = sha256Hex('image-inspection');
    const kind = 'image' as const;
    await mutateNanoHostDesiredObjectsOffMain(dataRoot, {
      mutation: {
        kind: 'upsert',
        targetId,
        object: {
          id,
          kind,
          want: 'run',
          spec: { operation: 'inspect', imageDigest: `sha256:${'d'.repeat(64)}` },
        },
      },
      pinnedReady,
      observedAt,
    });
    async function report(seq: number, appliedRevision: number, objects: HostObjectStatus[]) {
      const reply = await mutateNanoHostDesiredObjectsOffMain(dataRoot, {
        mutation: {
          kind: 'apply-sync',
          targetId,
          inventory: {
            schemaVersion: 1,
            session,
            seq,
            appliedRevision,
            objects,
            health: { status: 'healthy', ownerReviewLagMs: 0 },
          },
          observer: {
            identityId: targetId,
            deploymentId: identity.deploymentId,
            receiptStoreId: session.receiptStoreId,
          },
        },
        pinnedReady,
        observedAt,
      });
      if (reply.kind !== 'apply-sync') throw new Error('Expected the desired objects');
      return reply;
    }
    const run = await report(1, 0, []);
    const failure: HostObjectStatus = {
      id,
      kind,
      phase: 'failed',
      attempt: 1,
      cause: 'effect_failed',
      residue: 'none',
    };
    const withdraw = await report(2, run.revision, [failure]);
    expect(withdraw.objects).toMatchObject([{ id, want: 'absent' }]);
    const forget = await report(3, withdraw.revision, [
      { id, kind, phase: 'absent', proof: { kind: 'never_started' } },
    ]);
    expect(forget.objects).toMatchObject([{ id, want: 'forget' }]);
    await shutdownAllCoreStorageClients();
    const read = () => readNanoHostDesiredObjectOffMain(dataRoot, targetId, id);
    expect(await read()).toMatchObject({ want: 'forget', lastStatus: failure, forgottenAt: null });
    const omitted = await report(4, forget.revision, []);
    expect(omitted.objects).toEqual([]);
    await shutdownAllCoreStorageClients();
    expect((await readNanoHostDesiredSetOffMain(dataRoot, targetId)).records).toEqual([]);
    expect(await read()).toMatchObject({
      want: 'forget',
      lastStatus: failure,
      forgottenAt: observedAt,
    });
  });

  it('commits desired image objects, blobs, apply-sync, S8 handoff, and outbox reconciliation off-Main across Core and NanoHost', async () => {
    const { dataRoot } = createHostsFixture();
    const targetId = 'nh_obj_1';
    const deploymentId = allocateEntityId('dep');
    const epoch = allocateEntityId('hepoch');
    const receiptStoreId = 'b'.repeat(64);
    const connectionId = 'conn_obj_1';
    const pinnedReady = {
      deploymentId,
      identityId: targetId,
      targetId,
      physicalEpoch: epoch,
      connectionGeneration: 1,
      connectionId,
      receiptStoreId,
    };

    const dockerfile = Buffer.from('FROM node:22-slim\nRUN echo ok\n', 'utf8');
    const dockerfileDigest = `sha256:${sha256Hex(dockerfile)}`;
    const objectId = sha256Hex('prepared-image-build-1');
    const authoredArtifactId = allocateEntityId('ar');
    const authoredContentDigest = `sha256:${'1'.repeat(64)}`;
    const inputDigest = `sha256:${'2'.repeat(64)}`;
    const imageDigest = `sha256:${'d'.repeat(64)}`;

    const buildObject = {
      id: objectId,
      kind: 'image' as const,
      want: 'run' as const,
      spec: {
        operation: 'build' as const,
        contextRef: 'ctx_1',
        contextDigest: `sha256:${'3'.repeat(64)}`,
        dockerfileDigest,
        dockerfileByteLength: dockerfile.byteLength,
        arguments: {},
        argumentsDigest: `sha256:${'4'.repeat(64)}`,
        egress: [],
        layerLimit: 64,
        outputLimitBytes: 1_000_000_000,
        timeLimitSeconds: 300,
      },
    };
    const settlementMeta = {
      operation: 'image.build' as const,
      authoredArtifactId,
      authoredArtifactVersion: 1 as const,
      authoredContentDigest,
      inputDigest,
    };

    // 1. Before Host is durably Online in nanohost.sqlite, upsert refuses via readsOwnerOf: { scope: 'nanohost' }.
    await expect(
      mutateNanoHostDesiredObjectsOffMain(dataRoot, {
        mutation: {
          kind: 'upsert',
          targetId,
          object: buildObject,
          settlementMeta,
          blob: {
            digest: dockerfileDigest,
            byteLength: dockerfile.byteLength,
            contentBase64: dockerfile.toString('base64'),
          },
        },
        pinnedReady,
        observedAt: '2026-12-22T08:00:00.000Z',
      })
    ).rejects.toMatchObject({ status: 409 });

    // 2. Bring Host Online in nanohost.sqlite (allocate + ready).
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId,
      identityId: targetId,
      deploymentId,
      observedAt: '2026-12-22T08:00:01.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId,
      identityId: targetId,
      deploymentId,
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch,
      receiptStoreId,
      hostSequence: 1,
      slotCount: 1,
      observedAt: '2026-12-22T08:00:02.000Z',
    });

    // 3. Upsert image.build object + Dockerfile blob atomically in core.sqlite.
    const upserted = await mutateNanoHostDesiredObjectsOffMain(dataRoot, {
      mutation: {
        kind: 'upsert',
        targetId,
        object: buildObject,
        settlementMeta,
        blob: {
          digest: dockerfileDigest,
          byteLength: dockerfile.byteLength,
          contentBase64: dockerfile.toString('base64'),
        },
      },
      pinnedReady,
      observedAt: '2026-12-22T08:00:03.000Z',
    });
    expect(upserted.kind).toBe('upsert');
    if (upserted.kind !== 'upsert') throw new Error('expected upsert');
    expect(upserted.revision).toBe(1);
    expect(upserted.record.contactLevel).toBe(0);

    const blob = await readNanoHostObjectBlobOffMain(dataRoot, dockerfileDigest);
    expect(blob?.body.equals(dockerfile)).toBe(true);

    // 4. First apply-sync emits the desired object to Host (contactLevel advances 0 -> 1).
    const sync1 = await mutateNanoHostDesiredObjectsOffMain(dataRoot, {
      mutation: {
        kind: 'apply-sync',
        targetId,
        inventory: {
          schemaVersion: 1,
          session: { physicalEpoch: epoch, connectionGeneration: 1, receiptStoreId },
          seq: 1,
          appliedRevision: 0,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [],
        },
        observer: { identityId: targetId, deploymentId, receiptStoreId },
      },
      pinnedReady,
      observedAt: '2026-12-22T08:00:04.000Z',
    });
    expect(sync1.kind).toBe('apply-sync');
    if (sync1.kind !== 'apply-sync') throw new Error('expected apply-sync');
    expect(sync1.objects).toHaveLength(1);
    expect(sync1.objects[0]?.id).toBe(objectId);
    expect(
      (await readNanoHostDesiredObjectOffMain(dataRoot, targetId, objectId))?.contactLevel
    ).toBe(1);

    // 5. Second apply-sync reports Host succeeded -> commits pending image-prepared outbox handoff.
    const sync2 = await mutateNanoHostDesiredObjectsOffMain(dataRoot, {
      mutation: {
        kind: 'apply-sync',
        targetId,
        inventory: {
          schemaVersion: 1,
          session: { physicalEpoch: epoch, connectionGeneration: 1, receiptStoreId },
          seq: 2,
          appliedRevision: 1,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [
            {
              id: objectId,
              kind: 'image',
              phase: 'succeeded',
              attempt: 1,
              result: { requestId: objectId, digest: imageDigest },
            },
          ],
        },
        observer: { identityId: targetId, deploymentId, receiptStoreId },
      },
      pinnedReady,
      observedAt: '2026-12-22T08:00:05.000Z',
    });
    expect(sync2.kind).toBe('apply-sync');
    if (sync2.kind !== 'apply-sync') throw new Error('expected apply-sync');
    expect(sync2.pendingNativeHandoffs).toEqual([
      {
        objectId,
        handoffKind: 'image-prepared',
        originalKey: objectId,
        resultDigest: imageDigest,
      },
    ]);

    // 6. Outbox reconciliation BEFORE NanoHost records the settlement leaves the handoff pending (null).
    expect(
      await reconcileNanoHostHandoffOutboxOffMain(dataRoot, {
        targetId,
        objectId,
        handoffKind: 'image-prepared',
        pinnedReady,
      })
    ).toBeNull();

    // 7. Recording a conflicting settlement digest in nanohost.sqlite refuses via readsCore: true.
    await expect(
      recordWorkerImageSettlementOffMain(dataRoot, {
        targetId,
        settlement: {
          requestId: objectId,
          ...settlementMeta,
          outcome: { kind: 'success', imageDigest: `sha256:${'f'.repeat(64)}` },
        },
      })
    ).rejects.toThrow(/conflicted/);

    // 8. Recording the matching settlement succeeds and replays idempotently.
    const settled = await recordWorkerImageSettlementOffMain(dataRoot, {
      targetId,
      settlement: {
        requestId: objectId,
        ...settlementMeta,
        outcome: { kind: 'success', imageDigest },
      },
    });
    expect(settled.outcome).toEqual({ kind: 'success', imageDigest });
    expect(await readWorkerImageSettlementOffMain(dataRoot, objectId)).toMatchObject({
      requestId: objectId,
      outcome: { kind: 'success', imageDigest },
    });

    // 9. Outbox reconciliation NOW verifies NanoHost's settlement via readsOwnerOf and completes handoff!
    const reconciled = await reconcileNanoHostHandoffOutboxOffMain(dataRoot, {
      targetId,
      objectId,
      handoffKind: 'image-prepared',
      pinnedReady,
    });
    expect(reconciled).not.toBeNull();
    expect(reconciled?.record.want).toBe('forget');

    const desiredSetAfter = await readNanoHostDesiredSetOffMain(dataRoot, targetId);
    expect(desiredSetAfter.objects.find((obj) => obj.id === objectId)?.want).toBe('forget');
  });

  it('fences replaced Epochs immutably on ready and self-heals unfenced rc.6/rc.7 rows on lease-expired', async () => {
    // A-FLT-22
    const { dataRoot } = createHostsFixture();
    const deploymentId = 'dep_fence_heal';
    const nhPath = serverStoragePath(dataRoot, 'nanohost');
    const receiptStoreId = 'c'.repeat(64);
    const epoch1 = 'hepoch_01972a00-0000-7000-8000-000000000011';
    const epoch2 = 'hepoch_01972a00-0000-7000-8000-000000000022';
    const epoch3 = 'hepoch_01972a00-0000-7000-8000-000000000033';

    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_fence_heal',
      identityId: 'nh_fence_heal',
      deploymentId,
      observedAt: '2026-12-25T06:00:00.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_fence_heal',
      identityId: 'nh_fence_heal',
      deploymentId,
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch1,
      receiptStoreId,
      hostSequence: 1,
      slotCount: 1,
      observedAt: '2026-12-25T06:00:01.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'close',
      targetId: 'nh_fence_heal',
      closedGeneration: 1,
      authoritativeGeneration: null,
      observedAt: '2026-12-25T06:00:02.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_fence_heal',
      identityId: 'nh_fence_heal',
      deploymentId,
      observedAt: '2026-12-25T06:00:03.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_fence_heal',
      identityId: 'nh_fence_heal',
      deploymentId,
      connectionGeneration: 2,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch2,
      receiptStoreId,
      hostSequence: 1,
      slotCount: 1,
      observedAt: '2026-12-25T06:00:04.000Z',
    });

    // Clear E1's fence to simulate a pre-fix rc.6/rc.7 DB where E2 replaced E1 without writing fenced_by_epoch.
    await shutdownAllCoreStorageClients();
    const nhEdit = new Database(nhPath);
    try {
      nhEdit
        .prepare(
          'UPDATE nanohost_physical_epochs SET fenced_by_epoch = NULL, fence_proof_ref = NULL WHERE runtime_target_id = ? AND physical_epoch = ?'
        )
        .run('nh_fence_heal', epoch1);
    } finally {
      nhEdit.close();
    }

    // Even if E2 expires before ever reconnecting to upgraded Core, lease-expired heals E1's fence.
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'lease-expired',
      targetId: 'nh_fence_heal',
      expectedPhysicalEpoch: epoch2,
      observedAt: '2026-12-25T06:01:05.000Z',
    });
    const alloc3 = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_fence_heal',
      identityId: 'nh_fence_heal',
      deploymentId,
      observedAt: '2026-12-25T06:01:06.000Z',
    });

    expect(alloc3).not.toBeNull();
    const gen3 = alloc3!.connectionGeneration;

    // Old E1 is refused even when reporting freshEmpty: true.
    await expect(
      mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        kind: 'ready',
        targetId: 'nh_fence_heal',
        identityId: 'nh_fence_heal',
        deploymentId,
        connectionGeneration: gen3,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch: epoch1,
        receiptStoreId,
        hostSequence: 2,
        slotCount: 1,
        observedAt: '2026-12-25T06:01:07.000Z',
      })
    ).rejects.toMatchObject({ code: 'runtime_target_refused', status: 409 });

    // A fresh E3 succeeds, fences E2, and keeps E1's original fence by E2 immutable.
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_fence_heal',
      identityId: 'nh_fence_heal',
      deploymentId,
      connectionGeneration: gen3,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch3,
      receiptStoreId,
      hostSequence: 1,
      slotCount: 1,
      observedAt: '2026-12-25T06:01:08.000Z',
    });
    const nhRead = new Database(nhPath, { readonly: true });
    try {
      const rows = nhRead
        .prepare(
          `SELECT physical_epoch AS physicalEpoch, fenced_by_epoch AS fencedByEpoch, fence_proof_ref AS fenceProofRef
           FROM nanohost_physical_epochs
           WHERE runtime_target_id = ? AND physical_epoch IN (?, ?)
           ORDER BY physical_epoch ASC`
        )
        .all('nh_fence_heal', epoch1, epoch2) as {
        readonly physicalEpoch: string;
        readonly fencedByEpoch: string | null;
        readonly fenceProofRef: string | null;
      }[];
      expect(rows).toEqual([
        {
          physicalEpoch: epoch1,
          fencedByEpoch: epoch2,
          fenceProofRef: `host-readiness-seq:nh_fence_heal:${receiptStoreId}:${epoch2}:1`,
        },
        {
          physicalEpoch: epoch2,
          fencedByEpoch: epoch3,
          fenceProofRef: `host-readiness-seq:nh_fence_heal:${receiptStoreId}:${epoch3}:1`,
        },
      ]);
    } finally {
      nhRead.close();
    }
  });

  it('forwards the shared 14 s admission deadline into allocateTransportConnection and preserves unknown timeout as storage_unavailable', async () => {
    const { dataRoot } = createHostsFixture();
    const identityId = 'nh_admit_deadline';
    const deploymentId = allocateEntityId('dep');
    const secret = createOpenKitAccessTokenSecret();
    await mutateNanoHostTransportOffMain(dataRoot, {
      kind: 'enroll',
      record: {
        tokenId: allocateEntityId('nhtok'),
        tokenHash: hashOpenKitAccessTokenSecret(secret),
        ownerNanoHostIdentityId: identityId,
        deploymentId,
        responsibleServerAdminActorId: allocateEntityId('usr'),
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
    });

    const authority = createNanoHostTransportSessionAuthority();
    const publicationBarrier = createTargetPublicationBarrier();
    const observedDeadlines: (AbsoluteMonotonicDeadline | undefined)[] = [];
    const storage: AdmittedNanoHostTransportStorage = {
      dataRoot,
      publicationBarrier,
      owner: {
        allocateTransportConnection: async (
          _kernel,
          _input,
          _connection,
          _allocationId,
          options
        ) => {
          observedDeadlines.push(options?.deadline);
          throw new ControlStoreWorkerError('unavailable', 'unknown');
        },
        readSnapshot: async () => ({ state: 'unavailable', owner: 'nanohost', reason: 'missing' }),
        readIngressSealed: async () => ({
          state: 'unavailable',
          owner: 'nanohost',
          reason: 'missing',
        }),
        transport: async () => {
          throw new Error('unexpected direct transport');
        },
        harnessLifecycle: async () => {
          throw new Error('unexpected harness');
        },
        transitionRuntimeTarget: async () => {
          throw new Error('unexpected transition');
        },
      },
      kernel: {},
    };

    let capture!: (physical: import('node:http2').Http2Session) => void;
    const captured = new Promise<import('node:http2').Http2Session>((resolve) => {
      capture = resolve;
    });
    const server = createServer((request, response) => {
      const physical = readNanoHostPhysicalConnectionContext(
        request
      )! as import('node:http2').Http2Session;
      capture(physical);
      response.end();
    });
    let client: ReturnType<typeof connect> | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test listener.');
      client = connect(`http://127.0.0.1:${address.port}`);
      const request = client.request({ ':path': '/' });
      request.resume();
      request.end();
      const physical = await captured;
      await once(request, 'end');

      const result = await admitNativeNanoHostTransportConnection(
        storage,
        authority,
        {
          secret,
          physicalConnection: physical,
          transportRevision: String(transportRevision),
          targetId: identityId,
        },
        createNanoHostCalls()
      );

      expect(result).toEqual({ ok: false, reason: 'storage_unavailable' });
      expect(observedDeadlines).toHaveLength(1);
      expect(observedDeadlines[0]?.originBudgetMs).toBe(14_000);
      expect(remainingTimeMs(observedDeadlines[0]!)).toBeGreaterThan(0);
      expect(publicationBarrier.recoveryObligations(identityId)).toHaveLength(1);
      expect(publicationBarrier.recoveryObligations(identityId)[0]?.stage).toBe('lost');
    } finally {
      client?.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it('bounds composition allocateTransportConnection and transitionAdmittedNanoHostRuntimeTarget writes by caller deadline under SQLite contention', async () => {
    const { dataRoot } = createHostsFixture();
    const nhPath = serverStoragePath(dataRoot, 'nanohost');
    const identityId = 'nh_hosts_deadline_lock';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    const services = {
      dataRoot,
      deploymentId,
      admission: { dataRoot },
      mode: 'server',
      runtimeConfig: {
        current: () => ({
          openKitConfig: {
            nanohost: {
              identityId,
              deploymentId,
            },
          },
        }),
        bindNanoHostTransportFence: () => () => false,
      },
    } as unknown as CoreServices;
    const hosts = createHostsModule(services);
    if (hosts.nativeStorage.state !== 'ready') throw new Error('Expected ready nativeStorage.');
    const allocate = hosts.nativeStorage.value.owner.allocateTransportConnection;
    if (!allocate) throw new Error('Expected allocateTransportConnection.');

    let capture!: (physical: import('node:http2').Http2Session) => void;
    const captured = new Promise<import('node:http2').Http2Session>((resolve) => {
      capture = resolve;
    });
    const server = createServer((request, response) => {
      const physical = readNanoHostPhysicalConnectionContext(
        request
      )! as import('node:http2').Http2Session;
      capture(physical);
      response.end();
    });
    let client: ReturnType<typeof connect> | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test listener.');
      client = connect(`http://127.0.0.1:${address.port}`);
      const request = client.request({ ':path': '/' });
      request.resume();
      request.end();
      const physical = await captured;
      await once(request, 'end');
      expect(consumeNanoHostPhysicalConnectionAdmission(physical)).toBe(true);

      const allocateInput = {
        kind: 'allocate' as const,
        targetId: identityId,
        identityId,
        deploymentId,
        observedAt: '2026-12-25T00:00:00.000Z',
      };

      // Pre-expired deadline stops before dispatch without mutating RuntimeTarget storage.
      await expect(
        allocate(hosts.nativeStorage.value.kernel, allocateInput, physical, 'alloc-expired', {
          deadline: deadlineFromTimeoutMs(0),
        })
      ).rejects.toMatchObject({
        name: 'ControlStoreWorkerError',
        code: 'busy',
        commit: 'not-committed',
      });
      expect(await readNanoHostRuntimeTargetOffMain(dataRoot, identityId)).toBeNull();

      // Under SQLite writer contention, allocateTransportConnection stops at the deadline with unknown commit.
      const blocker = new Database(nhPath);
      blocker.exec('BEGIN EXCLUSIVE');
      try {
        const startedAt = performance.now();
        let caught: unknown;
        try {
          await allocate(
            hosts.nativeStorage.value.kernel,
            allocateInput,
            physical,
            'alloc-locked',
            {
              deadline: deadlineFromTimeoutMs(100),
            }
          );
        } catch (error) {
          caught = error;
        }
        expect(performance.now() - startedAt).toBeLessThan(5_000);
        if (caught instanceof ControlStoreWorkerError) {
          expect(caught).toMatchObject({
            code: 'unavailable',
            commit: 'unknown',
          });
        } else {
          expect(caught).toBeInstanceOf(ControlStoreBusyError);
        }
      } finally {
        blocker.exec('ROLLBACK');
        blocker.close();
      }

      // Allocate cleanly once the lock clears, then verify readiness transition respects caller deadline.
      const allocated = await mutateNanoHostRuntimeTargetOffMain(dataRoot, allocateInput);
      if (!allocated) throw new Error('Expected allocated RuntimeTarget.');
      const publicationBarrier = createTargetPublicationBarrier();
      const storage: AdmittedNanoHostTransportStorage = {
        dataRoot,
        publicationBarrier,
        owner: hosts.nativeStorage.value.owner,
        kernel: hosts.nativeStorage.value.kernel,
      };
      const readyInput = {
        kind: 'ready' as const,
        targetId: identityId,
        identityId,
        deploymentId,
        connectionGeneration: allocated.connectionGeneration,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch,
        receiptStoreId: 'b'.repeat(64),
        hostSequence: 1,
        slotCount: 1 as const,
        liveSandboxes: [],
        liveMounts: [],
        observedAt: '2026-12-25T00:00:01.000Z',
      };

      const preExpiredReady = await transitionAdmittedNanoHostRuntimeTarget(storage, readyInput, {
        deadline: deadlineFromTimeoutMs(0),
      });
      expect(preExpiredReady).toEqual({
        state: 'unavailable',
        owner: 'nanohost',
        reason: 'recovery-required',
      });
      expect(publicationBarrier.recoveryObligations(identityId)).toHaveLength(0);

      const readyBlocker = new Database(nhPath);
      readyBlocker.exec('BEGIN EXCLUSIVE');
      try {
        const startedAt = performance.now();
        const timedOutReady = await transitionAdmittedNanoHostRuntimeTarget(storage, readyInput, {
          deadline: deadlineFromTimeoutMs(100),
        });
        expect(performance.now() - startedAt).toBeLessThan(5_000);
        expect(timedOutReady).toEqual({
          state: 'unavailable',
          owner: 'nanohost',
          reason: 'recovery-required',
        });
        expect(publicationBarrier.recoveryObligations(identityId)).toHaveLength(1);
        expect(publicationBarrier.recoveryObligations(identityId)[0]?.stage).toBe('lost');
      } finally {
        readyBlocker.exec('ROLLBACK');
        readyBlocker.close();
      }

      // After a readiness write ends with unknown outcome (publication 'lost' -> 503),
      // the next connection allocates a new generation and reaches Ready without looping.
      const reconnect1 = await mutateNanoHostRuntimeTargetOffMain(dataRoot, allocateInput);
      if (!reconnect1) throw new Error('Expected reconnect 1 allocation.');
      expect(reconnect1.connectionGeneration).toBeGreaterThan(allocated.connectionGeneration);
      const afterRolledBackReady = await transitionAdmittedNanoHostRuntimeTarget(storage, {
        ...readyInput,
        connectionGeneration: reconnect1.connectionGeneration,
        hostSequence: 2,
        observedAt: '2026-12-25T00:00:02.000Z',
      });
      expect(afterRolledBackReady.state).toBe('ready');
      if (afterRolledBackReady.state === 'ready') {
        expect(afterRolledBackReady.value?.ready).toBe(true);
        expect(afterRolledBackReady.value?.physicalEpoch).toBe(physicalEpoch);
      }

      // Even when the timed-out readiness write actually committed in SQLite before the Host saw 503
      // (watermark advanced with a running Sandbox and publication marked 'lost'), the next connection
      // reaches Ready cleanly on the same Epoch with the running Sandbox intact.
      const runningSandboxId = allocateEntityId('sbxi');
      const silentCommitGen = await mutateNanoHostRuntimeTargetOffMain(dataRoot, allocateInput);
      if (!silentCommitGen) throw new Error('Expected silent-commit allocation.');
      const committedSilently = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        ...readyInput,
        connectionGeneration: silentCommitGen.connectionGeneration,
        freshEmpty: false,
        liveSandboxes: [runningSandboxId],
        hostSequence: 3,
        observedAt: '2026-12-25T00:00:03.000Z',
      });
      expect(committedSilently?.ready).toBe(true);
      const lostToken = publicationBarrier.beginPublication(
        identityId,
        `ready-silent-commit:${silentCommitGen.connectionGeneration}`,
        'ready-committing'
      );
      publicationBarrier.markPublicationLost(lostToken, 'unknown_after_commit');
      const reconnect2 = await mutateNanoHostRuntimeTargetOffMain(dataRoot, allocateInput);
      if (!reconnect2) throw new Error('Expected reconnect 2 allocation.');
      expect(reconnect2.connectionGeneration).toBeGreaterThan(silentCommitGen.connectionGeneration);
      const afterSilentCommitReady = await transitionAdmittedNanoHostRuntimeTarget(storage, {
        ...readyInput,
        connectionGeneration: reconnect2.connectionGeneration,
        freshEmpty: false,
        liveSandboxes: [runningSandboxId],
        hostSequence: 4,
        observedAt: '2026-12-25T00:00:04.000Z',
      });
      expect(afterSilentCommitReady.state).toBe('ready');
      if (afterSilentCommitReady.state === 'ready') {
        expect(afterSilentCommitReady.value?.ready).toBe(true);
        expect(afterSilentCommitReady.value?.physicalEpoch).toBe(physicalEpoch);
        expect(afterSilentCommitReady.value?.connectionGeneration).toBe(
          reconnect2.connectionGeneration
        );
      }
    } finally {
      await hosts.stop?.();
      client?.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it('requires explicit positive slotCount on internal Host ready and create records without defaulting to one', () => {
    const omittedReady = ControlRuntimeTargetInputSchema.safeParse({
      kind: 'ready',
      targetId: 'nh_req',
      identityId: 'nh_req',
      deploymentId: 'dep_req',
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: allocateEntityId('hepoch'),
      receiptStoreId: 'a'.repeat(64),
      hostSequence: 1,
      observedAt: '2026-12-26T00:00:00.000Z',
    });
    expect(omittedReady.success).toBe(false);

    expect(() =>
      HOST_BINDING.buildCreateStatement({} as never, { targetId: 'nh_req' }, 'Unreachable', {
        identityId: 'nh_req',
        deploymentId: 'dep_req',
        observedAt: '2026-12-26T00:00:00.000Z',
        slotCount: undefined as unknown as number,
      })
    ).toThrow(/positive integer slotCount/);
    expect(() =>
      HOST_BINDING.buildCreateStatement({} as never, { targetId: 'nh_req' }, 'Unreachable', {
        identityId: 'nh_req',
        deploymentId: 'dep_req',
        observedAt: '2026-12-26T00:00:00.000Z',
        slotCount: 0,
      })
    ).toThrow(/positive integer slotCount/);
  });
});
