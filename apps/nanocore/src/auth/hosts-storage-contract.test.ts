import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import { WORKER_CONTRACT_V2 } from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { listServerAuditEvents } from '../audit-events.js';
import {
  mutateNanoHostRuntimeTargetOffMain,
  readNanoHostFencingTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
} from '../runtime/nanohost-runtime-target-records.js';
import {
  requireCompatibleWorkerContract,
  WorkerReleaseIncompatibleError,
} from '../runtime/worker-contract-check.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { coreDbPath, serverStoragePath } from '../storage/fs-layout.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  getNanoHostTransportDeliveryOffMain,
  getNanoHostTransportIdentityOffMain,
  getNanoHostTransportTokenOffMain,
  isNanoHostStorageAvailableOffMain,
  listNanoHostTransportTokensOffMain,
  mutateNanoHostTransportOffMain,
  recordNanoHostTransportAuditOffMain,
  verifyCurrentDeploymentAdminOffMain,
} from './nanohost-transport-native.js';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
} from './nanohost-transport-token.js';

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
  core.pragma('journal_mode = WAL');
  core.exec(
    readFileSync(
      fileURLToPath(new URL('../../drizzle/core/0000_baseline.sql', import.meta.url)),
      'utf8'
    )
  );
  core.close();

  const nhPath = serverStoragePath(dataRoot, 'nanohost');
  mkdirSync(dirname(nhPath), { recursive: true });
  const nh = new Database(nhPath);
  nh.pragma('journal_mode = WAL');
  nh.exec(
    readFileSync(
      fileURLToPath(
        new URL('../../drizzle/extensions/nanohost/0000_baseline.sql', import.meta.url)
      ),
      'utf8'
    )
  );
  nh.close();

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

  it('reads runtime targets and fencing coordinates off-Main and flags fenced targets', async () => {
    const { dataRoot } = createHostsFixture();
    expect(await readNanoHostRuntimeTargetOffMain(dataRoot, 'nh_1')).toBeNull();
    expect(await readNanoHostFencingTargetOffMain(dataRoot, 'nh_1')).toBeNull();

    const nh = new Database(serverStoragePath(dataRoot, 'nanohost'));
    nh.prepare(
      `INSERT INTO nanohost_runtime_targets (
         target_id, identity_id, deployment_id, connection_generation,
         predecessor_fenced, ready, fresh_empty, physical_epoch, observed_at,
         slot_count, lifecycle_state, reattach_pending
       ) VALUES ('nh_1', 'nh_1', 'dep_1', 3, 1, 0, 0, NULL, '2026-12-22T01:00:00.000Z', 2, 'Fenced', 0)`
    ).run();
    nh.close();

    const target = await readNanoHostRuntimeTargetOffMain(dataRoot, 'nh_1');
    expect(target).toMatchObject({
      targetId: 'nh_1',
      connectionGeneration: 3,
      ready: false,
      fenced: true,
      slotCount: 2,
    });
    const fencing = await readNanoHostFencingTargetOffMain(dataRoot, 'nh_1');
    expect(fencing).toEqual({ targetId: 'nh_1', connectionGeneration: 3 });

    // Host lifecycle mutations refuse fail-closed until Wave 2 attaches the Host runner binding.
    await expect(
      mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        kind: 'allocate',
        targetId: 'nh_1',
        identityId: 'nh_1',
        deploymentId: 'dep_1',
        observedAt: '2026-12-22T01:05:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'host_lifecycle_binding_pending', status: 503 });
  });

  it('enforces openkit-worker-v2 live contract reports fail-closed (RG-B7)', () => {
    const valid = requireCompatibleWorkerContract({
      contract: WORKER_CONTRACT_V2,
      adapters: [{ kind: 'codex', nativeVersion: '0.169.0', features: [] }],
    });
    expect(valid.contract).toBe(WORKER_CONTRACT_V2);

    for (const bad of [
      undefined,
      null,
      {},
      { contract: 'openkit-worker-v1', adapters: ['codex'] },
      { contract: WORKER_CONTRACT_V2, adapters: 'codex' },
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
  });
});
