import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { seedAdmittedNanoHostCreateReceipt } from '../storage/test-support/nanohost-create-receipt.fixture.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  shutdownTestStoreWorker,
} from '../test-support/store.js';
import * as attempts from './execution-attempts.js';
import { bindCreateReceiptRecovery } from './nanohost-create-settlement.js';

const epoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
const digestHex = 'a'.repeat(64);

it('rr-s1-commit-path h: acknowledges an all-settled Create page without reading Core', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-settled-receipt-'));
  const coreDb = createTestCoreDb(root);
  const readOpenAttempts = vi.spyOn(attempts, 'listOpenSchedulerExecutionAttempts');
  let readSnapshot: ReturnType<typeof vi.spyOn> | undefined;
  onTestFinished(async () => {
    readSnapshot?.mockRestore();
    readOpenAttempts.mockRestore();
    await shutdownTestStoreWorker();
    closeTestCoreDb(coreDb);
    rmSync(root, { recursive: true, force: true });
  });
  const requestId = digestHex;
  await seedAdmittedNanoHostCreateReceipt(coreDb, {
    kind: 'original',
    input: {
      originalKey: `create-settle:${requestId}`,
      ownerModule: 'Execution',
      objectName: 'Sandbox',
      requestId,
      committedState: 'Ready',
      intent: { requestId },
      committedAt: '2026-11-21T00:00:00.000Z',
    },
  });
  readSnapshot = vi.spyOn(getControlStoreWorkerClient(), 'readNanoHostSnapshot');
  const decision = await bindCreateReceiptRecovery(() => undefined)({
    coreDb,
    target: {
      targetId: 'receipt-host',
      identityId: 'receipt-host',
      deploymentId: 'receipt-deployment',
    },
    currentPhysicalEpoch: epoch,
    retained: [{ requestId, attemptId: 'settled-attempt' }],
    seen: new Set(),
    budget: 8,
  });
  expect(decision).toEqual({ ackRequestIds: [requestId], queries: [] });
  expect(readSnapshot).toHaveBeenCalledTimes(1);
  expect(readSnapshot).toHaveBeenCalledWith(coreDb.dataRoot, 'nanohost.create-settled', [
    requestId,
  ]);
  expect(readOpenAttempts).not.toHaveBeenCalled();
});
