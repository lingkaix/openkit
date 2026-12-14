import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { recordDurableOriginalCommitInTransaction } from '../storage/legacy-receipt-writes.js';
import { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import * as attempts from './execution-attempts.js';
import { bindCreateReceiptRecovery } from './nanohost-create-settlement.js';

const epoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
const digestHex = 'a'.repeat(64);

it('rr-s1-commit-path h: acknowledges an all-settled Create page without reading Core', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-settled-receipt-'));
  const coreDb = createTestCoreDb(root);
  const native = openNanoHostTestOwner();
  const readOpenAttempts = vi.spyOn(attempts, 'listOpenSchedulerExecutionAttempts');
  onTestFinished(() => {
    readOpenAttempts.mockRestore();
    closeTestCoreDb(coreDb);
    rmSync(root, { recursive: true, force: true });
  });
  const requestId = digestHex;
  native.setup((sqlite) => {
    recordDurableOriginalCommitInTransaction(sqlite, {
      originalKey: `create-settle:${requestId}`,
      ownerModule: 'Execution',
      objectName: 'Sandbox',
      requestId,
      committedState: 'Ready',
      intent: { requestId },
      committedAt: '2026-11-21T00:00:00.000Z',
    });
  });
  let nativeReads = 0;
  const decision = await bindCreateReceiptRecovery(() => undefined)({
    coreDb,
    target: {
      targetId: 'receipt-host',
      identityId: 'receipt-host',
      deploymentId: 'receipt-deployment',
    },
    currentPhysicalEpoch: epoch,
    readNative: (read) => {
      nativeReads++;
      const result = native.storage.owner.read(read);
      if (result.state !== 'ready') throw new Error('Test NanoHost reader unavailable.');
      return result.value;
    },
    retained: [{ requestId, attemptId: 'settled-attempt' }],
    seen: new Set(),
    budget: 8,
  });
  expect(decision).toEqual({ ackRequestIds: [requestId], queries: [] });
  expect(nativeReads).toBe(1);
  expect(readOpenAttempts).not.toHaveBeenCalled();
});
