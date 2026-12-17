import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostObjectInventorySchema, type HostObjectStatus } from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { expect, onTestFinished, vi } from 'vitest';
import {
  createNanoHostObjectExchange,
  type NanoHostExchangeReadiness,
} from '../runtime/nanohost-object-exchange.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import type { HostTenureBinding } from './core-write-tenure.js';
import { openCoreDb, serverStoragePath } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { readNanoHostDesiredObject } from './nanohost-desired-objects-native.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';

export const targetId = 'host-1';
export const physicalEpoch = 'hepoch_01950000-0000-7000-8000-000000000001';
export const receiptStoreId = '0123456789abcdef'.repeat(4);
const session = { physicalEpoch, receiptStoreId, connectionGeneration: 1 };
export function inventory(seq = 1, generation = 1, ownerReviewLagMs = 50) {
  return inventoryWithObjects(seq, 0, [], generation, ownerReviewLagMs);
}

export function inventoryWithObjects(
  seq: number,
  appliedRevision: number,
  objects: readonly HostObjectStatus[],
  generation = 1,
  ownerReviewLagMs = 50
) {
  return Buffer.from(
    JSON.stringify(
      HostObjectInventorySchema.parse({
        schemaVersion: 1,
        session: { ...session, connectionGeneration: generation },
        seq,
        appliedRevision,
        health: { status: 'healthy', ownerReviewLagMs },
        objects,
      })
    )
  );
}

export async function host(start: 'ready' | 'unallocated' = 'ready') {
  const root = mkdtempSync(join(tmpdir(), 'core-write-host-'));
  const core = openCoreDb(root);
  let native: Database.Database | undefined;
  onTestFinished(async () => {
    native?.close();
    await shutdownControlStoreWorkerClient();
    core.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  applyMigrations(core);
  const { deploymentId } = readDataRootLayoutMarker(root);
  const storage = (await openAdmittedTestNanoHost(core)).value;
  native = new Database(serverStoragePath(root, 'nanohost'), {
    readonly: true,
    fileMustExist: true,
  });
  const owner = { sqlite: native };
  const target = () => getNanoHostRuntimeTarget(owner, targetId);
  const scope = { targetId, identityId: targetId, deploymentId };
  const allocate = () =>
    transitionAdmittedNanoHostRuntimeTarget(storage, {
      kind: 'allocate',
      ...scope,
      observedAt: new Date().toISOString(),
    });
  const ready = (generation: number) =>
    transitionAdmittedNanoHostRuntimeTarget(storage, {
      kind: 'ready',
      ...scope,
      ...session,
      connectionGeneration: generation,
      slotCount: 2,
      freshEmpty: true,
      predecessorFenced: true,
      ready: true,
      hostSequence: generation,
      liveSandboxes: [],
      liveMounts: [],
      observedAt: new Date().toISOString(),
    });
  if (start === 'ready') {
    expect(await allocate()).toMatchObject({ state: 'ready' });
    expect(await ready(1)).toMatchObject({ state: 'ready' });
  }
  const connection = {};
  const renew = vi.fn<() => void>();
  const recorded = await storage.owner.readRuntimeTarget(targetId);
  const admitted =
    recorded.state === 'ready' && recorded.value?.physicalEpoch && recorded.value.receiptStoreId
      ? recorded.value
      : undefined;
  if (start === 'ready' && !admitted)
    throw new Error('Ready barrier requires the admitted RuntimeTarget.');
  const tenure: HostTenureBinding = {
    targetId: admitted?.targetId ?? scope.targetId,
    identityId: admitted?.identityId ?? scope.identityId,
    deploymentId: admitted?.deploymentId ?? scope.deploymentId,
    physicalEpoch: admitted?.physicalEpoch ?? session.physicalEpoch,
    receiptStoreId: admitted?.receiptStoreId ?? session.receiptStoreId,
    connectionGeneration: admitted?.connectionGeneration ?? session.connectionGeneration,
    connectionId: randomUUID(),
  };
  if (admitted?.physicalEpoch && admitted.receiptStoreId) {
    storage.publicationBarrier?.registerActiveConnection(tenure);
  }
  const readiness = { ...tenure, nativeStorage: storage };
  function exchangeFor(connection: object, readiness: NanoHostExchangeReadiness) {
    return createNanoHostObjectExchange({
      requireExchangeReadiness: (current) => {
        expect(current).toBe(connection);
        return readiness;
      },
      readCurrentReadiness: () => readiness,
      readFallbackTargetId: () => targetId,
      readNativeStorage: () => storage,
      readCoreDb: () => core,
      onHealthySync: renew,
      readSettledPreparedImage: async () => null,
      settlePreparedImage: async () => {},
      createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
    });
  }
  const object = (id: string) => readNanoHostDesiredObject(core.sqlite, targetId, id);
  return {
    core,
    deploymentId,
    storage,
    target,
    allocate,
    ready,
    exchange: exchangeFor(connection, readiness),
    exchangeFor,
    readiness,
    tenure,
    connection,
    renew,
    object,
  };
}
