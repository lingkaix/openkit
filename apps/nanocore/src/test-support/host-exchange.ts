// openkit-test-platform: posix
import { rmSync } from 'node:fs';
import { afterEach } from 'vitest';
import type { AdmittedNanoHostTransportStorage } from '../storage/nanohost-transport-owner.js';

export const TEST_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000099';
export const TEST_STORE = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
export const TEST_DIGEST = `sha256:${'c'.repeat(64)}`;

export const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** Publish readiness for the connection used by the exchange fixture. */
export function admitReadyConnection(
  storage: AdmittedNanoHostTransportStorage,
  readiness: {
    readonly connectionId: string;
    readonly targetId: string;
    readonly identityId: string;
    readonly deploymentId: string;
    readonly connectionGeneration: number;
    readonly physicalEpoch: string;
    readonly receiptStoreId: string;
  }
) {
  const barrier = storage.publicationBarrier;
  if (!barrier) throw new Error('Ready Host admission has no publication barrier.');
  barrier.registerActiveConnection({
    connectionId: readiness.connectionId,
    targetId: readiness.targetId,
    identityId: readiness.identityId,
    deploymentId: readiness.deploymentId,
    connectionGeneration: readiness.connectionGeneration,
    physicalEpoch: readiness.physicalEpoch,
    receiptStoreId: readiness.receiptStoreId,
  });
}
