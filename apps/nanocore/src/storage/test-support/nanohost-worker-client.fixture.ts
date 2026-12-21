import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { expect, onTestFinished } from 'vitest';
import { listNanoHostTransportTokenRecords } from '../../auth/nanohost-transport-token-store.js';
import { hasQueuedNanoHostHarnessOperation } from '../../runtime/nanohost-harness-records.js';
import { getWorkerBackendSession } from '../../runtime/worker-backend-session-records.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../../test-support/stock-nanohost-peer.js';
import { initializeTestCore } from '../../test-support/store.js';
import {
  getControlStoreWorkerClient,
  type NanoHostOwnerBinding,
  shutdownControlStoreWorkerClient,
} from '../control-store-worker-client.js';
import { observeCoreWriteEntry } from '../core-write-test-points.js';
import { serverStoragePath } from '../db.js';
import { coreDbPath, ensureLayout } from '../fs-layout.js';
import {
  type NanoHostRuntimeTargetEpochKernel,
  vaultEpochFenceOccurrence,
} from '../nanohost-epoch-invalidation.js';
import {
  inspectNanoHostRuntimeTargetTransition,
  prepareNanoHostRuntimeTargetTransition,
  readClosedNanoHostEpochCoverage,
  readNanoHostEpochInvalidation,
  readPendingNanoHostEpochRetirement,
} from '../nanohost-epoch-invalidation-native.js';
import { nanoHostStoreDescriptor } from '../nanohost-store-descriptor.js';
import type { ControlRuntimeTargetInput } from '../runtime-target-codecs.js';
import { storageReceipt, storageRequestId } from '../storage-owner.js';
import { nativeProductScope } from '../workspace-file-records.js';
import type { ControlStoreTestClient } from './control-store-pool.fixture.js';

export const nanoHostReaders = {
  getWorkerBackendSession,
  hasQueuedNanoHostHarnessOperation,
  isEnrollmentAdministrator: true as const,
  listNanoHostTransportTokenRecords,
  prepareNanoHostRuntimeTargetTransition,
  readClosedNanoHostEpochCoverage,
  readNanoHostEpochInvalidation,
  inspectNanoHostRuntimeTargetTransition,
  readPendingNanoHostEpochRetirement,
};

export const nanoHostTarget = {
  kind: 'allocate',
  targetId: 'fixture-target',
  identityId: 'fixture-identity',
  deploymentId: 'fixture-deployment',
  observedAt: '2026-11-21T00:00:00.000Z',
} as const;

export const nanoHostReady = {
  ...nanoHostTarget,
  kind: 'ready',
  connectionGeneration: 1,
  predecessorFenced: true,
  ready: true,
  freshEmpty: true,
  physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
  receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
} as const;

export const nanoHostPlacement = {
  deploymentId: nanoHostTarget.deploymentId,
  runtimeTargetId: nanoHostTarget.targetId,
  physicalEpoch: nanoHostReady.physicalEpoch,
  generation: '1',
};

export const nanoHostOccurrence = vaultEpochFenceOccurrence(nanoHostPlacement);

export const nanoHostFenceTarget = {
  runtimeTargetId: nanoHostPlacement.runtimeTargetId,
  physicalEpoch: nanoHostPlacement.physicalEpoch,
  holderReceiptIds: ['holder-a', 'holder-b'],
};

export const nanoHostIntent = {
  ...nanoHostOccurrence,
  requestId: storageRequestId(nanoHostOccurrence),
  expectedGeneration: nanoHostPlacement.generation,
  inputDigest: sha256CanonicalJson(nanoHostFenceTarget),
  target: nanoHostFenceTarget,
};

export const nanoHostReceipt = storageReceipt(nanoHostIntent, {
  disposition: 'applied',
  result: { fencedHolderReceiptIds: ['holder-b', 'holder-a'] },
});

export const nanoHostHeld = {
  state: 'unavailable',
  owner: 'nanohost',
  reason: 'recovery-required',
} as const;

export const nanoHostAck = { state: 'ready', value: undefined } as const;

export const nanoHostKernelHeld = {
  state: 'unavailable',
  owner: 'control-kernel',
  reason: 'recovery-required',
} as const;

export const nanoHostUnknownKernel: NanoHostRuntimeTargetEpochKernel = {
  async reserveHolderIntent() {
    return { state: 'ready', value: null };
  },
  async inspectNanoHostEpochFence() {
    return { state: 'ready', value: { state: 'unknown' } };
  },
  async fenceNanoHostEpoch() {
    throw new Error('Unknown receipt cannot authorize a new fence.');
  },
};

export interface NanoHostWorkerFixtureHandle {
  readonly writer: ControlStoreTestClient;
  readonly root: string;
  readonly path: string;
  readonly database: string;
  readonly owner: NanoHostOwnerBinding;
  readonly coreKey: string;
  readonly corePath: string;
  readonly serving: Parameters<ControlStoreTestClient['bindNanoHostOwner']>[2];
}

/** Provisions and binds a real NanoHost server-owner fixture without worker_threads mocks. */
export async function nanoHostWorkerFixture(
  serving: Parameters<ControlStoreTestClient['bindNanoHostOwner']>[2] = {
    enabled: () => true,
  },
  seed?: (path: string) => void
): Promise<NanoHostWorkerFixtureHandle> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'control-nanohost-')));
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    rmSync(root, { recursive: true, force: true });
  });
  ensureLayout(root);
  const corePath = coreDbPath(root);
  const path = serverStoragePath(root, 'nanohost');
  const database = `server-owner:${path}`;
  const writer = getControlStoreWorkerClient();
  const coreKey = `core:${corePath}`;
  const scope = nativeProductScope(root, { kind: 'server' });
  initializeTestCore(root);
  await writer.open({
    database: coreKey,
    path: corePath,
    create: false,
    initialize: 'core',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
    dataRoot: root,
  });
  await expect(
    writer.bindNanoHostOwner(root, nanoHostReaders, { enabled: () => false })
  ).resolves.toEqual({
    state: 'unavailable',
    owner: 'nanohost',
    reason: 'disabled',
  });
  await expect(writer.bindNanoHostOwner(root, nanoHostReaders, serving)).resolves.toEqual({
    state: 'unavailable',
    owner: 'nanohost',
    reason: 'missing',
  });
  expect(existsSync(path)).toBe(false);
  await expect(writer.provisionServerOwner(root, nanoHostStoreDescriptor)).resolves.toEqual({
    state: 'ready',
    owner: 'nanohost',
  });
  await writer.closeServerOwner(root, 'nanohost');

  seed?.(path);
  const bound = await writer.bindNanoHostOwner(root, nanoHostReaders, serving);
  if (bound.state !== 'ready') throw new Error('Expected the existing NanoHost owner to bind.');
  return { writer, root, path, database, owner: bound.value, coreKey, corePath, serving };
}

/** Prepares one admitted NanoHost RuntimeTarget tuple through the bound owner. */
export async function prepareNanoHostTarget(
  owner: Awaited<ReturnType<typeof nanoHostWorkerFixture>>['owner'],
  input: ControlRuntimeTargetInput
) {
  const prepared = await owner.prepareRuntimeTarget(input, crypto.randomUUID());
  if (prepared.state !== 'ready') throw new Error('Expected the original NanoHost target tuple.');
  return prepared.value;
}

/** Verifies a refused NanoHost owner mutation posts once and rejects with precondition. */
export async function expectServingRefusal(
  f: Pick<Awaited<ReturnType<typeof nanoHostWorkerFixture>>, 'database'>,
  publish: () => Promise<unknown>
) {
  let posts = 0;
  const stop = observeCoreWriteEntry((event) => {
    if (
      event.kind === 'post' &&
      event.databaseKey === f.database &&
      event.operation === 'nanohost-owner'
    )
      posts++;
  });
  try {
    await expect(publish()).rejects.toMatchObject({
      code: 'precondition',
      commit: 'not-committed',
    });
    expect(posts).toBe(1);
  } finally {
    stop();
  }
}
