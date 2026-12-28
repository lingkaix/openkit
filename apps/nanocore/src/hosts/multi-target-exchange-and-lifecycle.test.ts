// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { createStoppedWorkOperations } from '../runtime/stopped-work.js';
import { prepareDatabases } from '../storage/boot-preparation.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { inspectHostDeploymentWriterExclusion } from './host-exclusion-evidence.js';
import {
  listNanoHostRuntimeTargetsOffMain,
  mutateNanoHostRuntimeTargetOffMain,
} from './nanohost-lifecycle.js';
import {
  createNanoHostObjectExchange,
  type NanoHostExchangeReadiness,
} from './nanohost-object-exchange.js';

const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownAllCoreStorageClients().catch(() => {});
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('multi-target NanoHost lifecycle, object exchange, and exclusion evidence', () => {
  it('restarts multiple live targets cleanly on real nanohost.sqlite and inspects exclusion evidence end-to-end', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-m4-multi-lifecycle-'));
    tempRoots.push(dataRoot);
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });

    const deploymentId = allocateEntityId('dep');
    const targetA = 'nh_alpha';
    const targetB = 'nh_beta';
    const epochA = allocateEntityId('hepoch');
    const epochB = allocateEntityId('hepoch');

    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: targetA,
      deploymentId,
      identityId: targetA,
      observedAt: '2026-12-27T17:59:59.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: targetA,
      deploymentId,
      identityId: targetA,
      connectionGeneration: 1,
      physicalEpoch: epochA,
      receiptStoreId: 'a'.repeat(64),
      freshEmpty: true,
      predecessorFenced: true,
      ready: true,
      hostSequence: 1,
      slotCount: 2,
      liveSandboxes: [],
      liveMounts: [],
      observedAt: '2026-12-27T18:00:00.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: targetB,
      deploymentId,
      identityId: targetB,
      observedAt: '2026-12-27T17:59:59.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: targetB,
      deploymentId,
      identityId: targetB,
      connectionGeneration: 1,
      physicalEpoch: epochB,
      receiptStoreId: 'b'.repeat(64),
      freshEmpty: true,
      predecessorFenced: true,
      ready: true,
      hostSequence: 1,
      slotCount: 3,
      liveSandboxes: [],
      liveMounts: [],
      observedAt: '2026-12-27T18:00:01.000Z',
    });

    const listedBefore = await listNanoHostRuntimeTargetsOffMain(dataRoot);
    expect(listedBefore.map((t) => [t.targetId, t.ready])).toEqual([
      [targetA, true],
      [targetB, true],
    ]);

    const evidenceOnline = await inspectHostDeploymentWriterExclusion({
      dataRoot,
      deploymentId,
      now: () => '2026-12-27T18:00:30.000Z',
    });
    expect(evidenceOnline.complete).toBe(true);
    expect(evidenceOnline.allRemoteWritersExcluded).toBe(false);
    expect(evidenceOnline.targets.map((t) => [t.targetId, t.exclusion, t.physicalEpoch])).toEqual([
      [targetA, 'unproved_online', epochA],
      [targetB, 'unproved_online', epochB],
    ]);

    const a = { targetId: targetA, physicalEpoch: epochA };
    const b = { targetId: targetB, physicalEpoch: epochB };
    const connections = async (live: readonly (typeof a)[]) => {
      const cleanup = createStoppedWorkOperations(dataRoot, () => live).operations[
        'administration.cleanup-read'
      ];
      const view = await cleanup({}, { caller: CORE_CALLER } as Parameters<typeof cleanup>[1]);
      return view.hostCapacity?.map(({ runtimeTargetId, connected }) => [
        runtimeTargetId,
        connected,
      ]);
    };
    expect(await connections([b, a])).toEqual([
      [targetA, true],
      [targetB, true],
    ]);
    expect(await connections([b])).toEqual([
      [targetA, false],
      [targetB, true],
    ]);
    expect(await connections([a, { ...a, physicalEpoch: epochB }, b])).toEqual([
      [targetA, false],
      [targetB, true],
    ]);

    // Core restart must transition ALL live non-fenced targets without refusing on multi-target rows.
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'restart',
      observedAt: '2026-12-27T18:01:00.000Z',
    });

    const listedAfter = await listNanoHostRuntimeTargetsOffMain(dataRoot);
    expect(listedAfter.map((t) => [t.targetId, t.ready])).toEqual([
      [targetA, false],
      [targetB, false],
    ]);

    // Right after Core restart, placement readiness is revoked (ready=false) while H1 has not yet
    // expired, so both targets stay Online (`unproved_online`) until their independent H1 leases expire.
    const evidenceAfterRestart = await inspectHostDeploymentWriterExclusion({
      dataRoot,
      deploymentId,
      now: () => '2026-12-27T18:01:30.000Z',
    });
    expect(evidenceAfterRestart.complete).toBe(true);
    expect(evidenceAfterRestart.allRemoteWritersExcluded).toBe(false);
    expect(
      evidenceAfterRestart.targets.map((t) => [t.targetId, t.exclusion, t.physicalEpoch])
    ).toEqual([
      [targetA, 'unproved_online', epochA],
      [targetB, 'unproved_online', epochB],
    ]);

    // Expiring Target A's H1 lease moves only Target A to Unreachable (`unproved_disconnected`);
    // disconnected targets STILL never count as excluded (`A-FLT-74`).
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'lease-expired',
      targetId: targetA,
      expectedPhysicalEpoch: epochA,
      observedAt: '2026-12-27T18:02:00.000Z',
    });
    const evidenceAfterLeaseExpiry = await inspectHostDeploymentWriterExclusion({
      dataRoot,
      deploymentId,
      now: () => '2026-12-27T18:02:05.000Z',
    });
    expect(evidenceAfterLeaseExpiry.complete).toBe(true);
    expect(evidenceAfterLeaseExpiry.allRemoteWritersExcluded).toBe(false);
    expect(
      evidenceAfterLeaseExpiry.targets.map((t) => [
        t.targetId,
        t.exclusion,
        t.physicalEpoch,
        t.epochs.map((epoch) => epoch.physicalEpoch),
      ])
    ).toEqual([
      [targetA, 'unproved_disconnected', null, [epochA]],
      [targetB, 'unproved_online', epochB, [epochB]],
    ]);
  });

  it('tracks independent per-target Sync readiness and pressure tokens across two simultaneously ready Hosts', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-m4-multi-exchange-'));
    tempRoots.push(dataRoot);
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });

    const deploymentId = allocateEntityId('dep');
    const epochA = allocateEntityId('hepoch');
    const epochB = allocateEntityId('hepoch');
    for (const [targetId, physicalEpoch, receiptStoreId] of [
      ['nh_alpha', epochA, 'a'.repeat(64)],
      ['nh_beta', epochB, 'b'.repeat(64)],
    ] as const) {
      await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        kind: 'allocate',
        targetId,
        deploymentId,
        identityId: targetId,
        observedAt: '2026-12-27T18:09:59.000Z',
      });
      await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
        kind: 'ready',
        targetId,
        deploymentId,
        identityId: targetId,
        connectionGeneration: 1,
        physicalEpoch,
        receiptStoreId,
        freshEmpty: true,
        predecessorFenced: true,
        ready: true,
        hostSequence: 1,
        slotCount: 2,
        liveSandboxes: [],
        liveMounts: [],
        observedAt: '2026-12-27T18:10:00.000Z',
      });
    }
    const readinessA: NanoHostExchangeReadiness = {
      targetId: 'nh_alpha',
      identityId: 'nh_alpha',
      deploymentId,
      connectionGeneration: 1,
      connectionId: 'conn_alpha',
      physicalEpoch: epochA,
      receiptStoreId: 'a'.repeat(64),
    };
    const readinessB: NanoHostExchangeReadiness = {
      targetId: 'nh_beta',
      identityId: 'nh_beta',
      deploymentId,
      connectionGeneration: 1,
      connectionId: 'conn_beta',
      physicalEpoch: epochB,
      receiptStoreId: 'b'.repeat(64),
    };
    const byTarget = new Map<string, NanoHostExchangeReadiness>([
      ['nh_alpha', readinessA],
      ['nh_beta', readinessB],
    ]);
    const leaseA = new AbortController();
    const leaseB = new AbortController();

    const exchange = createNanoHostObjectExchange({
      now: () => '2026-12-27T18:10:00.000Z',
      requireExchangeReadiness: (conn) =>
        (conn as { readonly targetId: string }).targetId === 'nh_alpha' ? readinessA : readinessB,
      readCurrentReadiness: () => readinessA,
      readTargetReadiness: (targetId) => byTarget.get(targetId) ?? null,
      listReadyTargets: () => [...byTarget.values()],
      readHostLease: (targetId) =>
        targetId === 'nh_beta'
          ? { physicalEpoch: epochB, loss: leaseB.signal }
          : { physicalEpoch: epochA, loss: leaseA.signal },
      readFallbackTargetId: () => 'nh_alpha',
      readNativeStorage: () => undefined,
      readCoreDb: () => ({ dataRoot }),
      onReport: () => {},
      readSettledPreparedImage: async () => null,
      settlePreparedImage: async () => {},
    });

    expect(exchange.isTargetSessionSyncReady('nh_alpha')).toBe(false);
    expect(exchange.isTargetSessionSyncReady('nh_beta')).toBe(false);

    let betaWaitResolved = false;
    const betaWait = exchange.waitForSessionReady(undefined, 'nh_beta').then(() => {
      betaWaitResolved = true;
    });

    // Target A completes initial Sync reporting host:memory pressure; Target B has NOT synced yet.
    const desiredA = await exchange.exchange(
      { targetId: 'nh_alpha' },
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          session: {
            physicalEpoch: epochA,
            connectionGeneration: 1,
            receiptStoreId: 'a'.repeat(64),
          },
          seq: 1,
          appliedRevision: 0,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [
            {
              id: 'sbx_wait_mem',
              kind: 'sandbox',
              phase: 'queued',
              waitsFor: ['host:memory'],
            },
          ],
        }),
        'utf8'
      )
    );
    expect(desiredA.schemaVersion).toBe(1);
    expect(exchange.isTargetSessionSyncReady('nh_alpha')).toBe(true);
    expect(exchange.isTargetSessionSyncReady('nh_beta')).toBe(false);
    expect(exchange.readTargetPressureTokens('nh_alpha')).toEqual(['host:memory']);
    expect(exchange.readTargetPressureTokens('nh_beta')).toEqual([]);
    await Promise.resolve();
    expect(betaWaitResolved).toBe(false);

    // Target B completes initial Sync cleanly; betaWait now resolves and pressure stays isolated.
    await exchange.exchange(
      { targetId: 'nh_beta' },
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          session: {
            physicalEpoch: epochB,
            connectionGeneration: 1,
            receiptStoreId: 'b'.repeat(64),
          },
          seq: 1,
          appliedRevision: 0,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [],
        }),
        'utf8'
      )
    );
    await betaWait;
    expect(betaWaitResolved).toBe(true);
    expect(exchange.isTargetSessionSyncReady('nh_beta')).toBe(true);
    expect(exchange.readTargetPressureTokens('nh_alpha')).toEqual(['host:memory']);
    expect(exchange.readTargetPressureTokens('nh_beta')).toEqual([]);
  });
});
