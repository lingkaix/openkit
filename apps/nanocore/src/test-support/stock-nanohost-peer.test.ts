import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { listOpenSchedulerExecutionAttempts } from '../runtime/execution-attempt-records.js';
import { recoverTurnSandboxCleanup } from '../runtime/nanohost-sandbox-objects.js';
import { commandInputHash } from '../storage/control-store-input.js';
import {
  physicalEpoch,
  receiptStoreId,
  targetId,
} from '../storage/core-write-witness-host.fixture.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import { currentAdmittedTestNanoHostStorage } from './admitted-nanohost.js';
import {
  acquire,
  identity,
  imageDigest,
  objectId,
  openImageSession,
} from './core-write-witness-image.fixture.js';
import { nanoHostObjectExchangeFromEffects } from './nanohost-object-adapter.js';
import { recordTestNativeRuntimeTarget } from './native-environment.js';
import {
  createModeledNanoHostObjectExchange,
  TEST_CREATE_RECEIPT_STORE_ID,
} from './stock-nanohost-peer.js';
import { createTestCoreDb, disposeTestStore } from './store.js';

/**
 * Modeled-peer recovery fidelity witnesses (repair A6/R3-F): recovery consumes the
 * settled outcome of the original operation as evidence and never re-enters the effect
 * handler — no new operations, no retirement hooks, no proofs synthesized from the
 * current Epoch, and no outcome served for an object or operation that never settled
 * (fault-tolerance.md 32/164, TA-4/TA-5).
 */
describe('createModeledNanoHostObjectExchange sandbox recovery', () => {
  const incarnationId = 'sbxi_01950000-0000-7000-8000-0000000000a1';

  const originPhysicalEpoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
  const createExchange = () => {
    const effect = vi.fn(async (request: { kind: string }) => {
      if (request.kind === 'sandbox.delete')
        return {
          state: 'deleted',
          proofKind: 'exact',
          incarnationId,
          sandboxId: incarnationId,
          originPhysicalEpoch,
          observingPhysicalEpoch: originPhysicalEpoch,
        };
      if (request.kind === 'bridge.close') return { sandboxId: incarnationId, state: 'closed' };
      throw new Error(`unexpected effect ${request.kind}`);
    });
    return { effect, exchange: createModeledNanoHostObjectExchange({ effect }) };
  };

  it('recovery without a settled outcome refuses with zero effect invocations', async () => {
    const { effect, exchange } = createExchange();
    for (const operation of ['sandbox.delete', 'bridge.close'] as const) {
      const consumer = vi.fn();
      await expect(
        exchange.recoverSandboxObject({
          incarnationId,
          sandboxId: incarnationId,
          operation,
          deleteRequestId: 'd'.repeat(64),
          originPhysicalEpoch,
          consumeResult: consumer,
        })
      ).rejects.toMatchObject({ code: 'recovery_required' });
      expect(consumer).not.toHaveBeenCalled();
    }
    expect(effect).not.toHaveBeenCalled();
  });

  it('recovery with a settled outcome consumes it with the effect count unchanged', async () => {
    const { effect, exchange } = createExchange();
    await exchange.stopSandboxObject({
      incarnationId,
      sandboxId: incarnationId,
      deleteRequestId: 'd'.repeat(64),
      originPhysicalEpoch,
      operationLabel: 'sandbox.delete',
    });
    expect(effect).toHaveBeenCalledTimes(1);
    const consumed: unknown[] = [];
    const recovered = await exchange.recoverSandboxObject({
      incarnationId,
      sandboxId: incarnationId,
      operation: 'sandbox.delete',
      deleteRequestId: 'd'.repeat(64),
      originPhysicalEpoch,
      consumeResult: async (value: Readonly<Record<string, unknown>>) => {
        consumed.push(value);
      },
    });
    expect(recovered.state).toBe('deleted');
    expect(recovered.result).toBeUndefined();
    expect(consumed).toHaveLength(1);
    // Zero replay: recovery never re-enters the effect handler.
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it('close recovery answers the close outcome, never the delete outcome of the same object', async () => {
    const { effect, exchange } = createExchange();
    await exchange.stopSandboxObject({
      incarnationId,
      sandboxId: incarnationId,
      deleteRequestId: 'd'.repeat(64),
      originPhysicalEpoch,
      operationLabel: 'sandbox.delete',
    });
    await exchange.closeSandboxBridge({
      incarnationId,
      sandboxId: incarnationId,
    });
    const recovered = await exchange.recoverSandboxObject({
      incarnationId,
      sandboxId: incarnationId,
      operation: 'bridge.close',
      deleteRequestId: 'd'.repeat(64),
      originPhysicalEpoch,
    });
    expect(recovered.state).toBe('closed');
    expect(effect).toHaveBeenCalledTimes(2);
  });

  it('an outcome settled on one object is never evidence for another', async () => {
    const { effect, exchange } = createExchange();
    await exchange.stopSandboxObject({
      incarnationId,
      sandboxId: incarnationId,
      deleteRequestId: 'd'.repeat(64),
      originPhysicalEpoch,
      operationLabel: 'sandbox.delete',
    });
    const other = 'sbxi_01950000-0000-7000-8000-0000000000a2';
    const consumer = vi.fn();
    await expect(
      exchange.recoverSandboxObject({
        incarnationId: other,
        sandboxId: other,
        operation: 'sandbox.delete',
        deleteRequestId: 'd'.repeat(64),
        originPhysicalEpoch,
        consumeResult: consumer,
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });
    expect(consumer).not.toHaveBeenCalled();
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it('A10: a rejected conflicting startSandboxObject spec never overwrites the admitted bridge.open binding', async () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    const epoch = 'hepoch_01950000-0000-7000-8000-0000000000a3';
    const seenBridgeInputs: Record<string, unknown>[] = [];
    const effect = vi.fn(async (request: { kind: string; input: Record<string, unknown> }) => {
      if (request.kind === 'bridge.open') {
        seenBridgeInputs.push(request.input);
        return { accepted: true, integrationReady: true, state: 'open' };
      }
      return { state: 'created', outcomeDigest: digest };
    });
    const exchange = createModeledNanoHostObjectExchange({ effect });
    const makeSpec = (binding: string) => ({
      incarnationId,
      sandboxId: incarnationId,
      attemptId: 'attempt_00000000-0000-7000-8000-0000000000a0',
      leaseId: 'attempt_00000000-0000-7000-8000-0000000000a0',
      packageSnapshotId: 'pkg-a10',
      backendSessionId: incarnationId,
      originPhysicalEpoch: epoch,
      createRequestId: 'create-a10',
      deleteRequestId: 'd'.repeat(64),
      imageDigest: digest,
      sandboxBindingRef: `bind-${binding}`,
      sandboxIntegrationBindingRef: `int-${binding}`,
      policyIntent: {},
      storage: {
        attachmentGeneration: 1,
        layoutDigest: digest,
        scopeDigest: digest,
        storageRef: 'storage-a10',
        targets: [{ target: '/openkit/threads', volumeRef: 'vol-a10' }],
      },
    });

    await exchange.admitSandboxObject({ spec: makeSpec('b1') });
    await expect(exchange.startSandboxObject({ spec: makeSpec('b2') })).rejects.toMatchObject({
      status: 409,
      code: 'nanohost_object_spec_conflict',
    });
    await exchange.awaitSandboxBridgeOpen({ incarnationId });
    expect(seenBridgeInputs).toEqual([
      expect.objectContaining({
        sandboxBindingRef: 'bind-b1',
        sandboxIntegrationBindingRef: 'int-b1',
      }),
    ]);
  });

  it('A11-a: recoverSandboxObject on an admitted Sandbox without cleanup status waits until signal aborts instead of rejecting 409 immediately', async () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    const epoch = 'hepoch_01950000-0000-7000-8000-0000000000a4';
    const spec = {
      incarnationId,
      sandboxId: incarnationId,
      attemptId: 'attempt_00000000-0000-7000-8000-0000000000a1',
      leaseId: 'attempt_00000000-0000-7000-8000-0000000000a1',
      packageSnapshotId: 'pkg-a11a',
      backendSessionId: incarnationId,
      originPhysicalEpoch: epoch,
      createRequestId: 'create-a11a',
      deleteRequestId: 'd'.repeat(64),
      imageDigest: digest,
      sandboxBindingRef: 'bind-a11a',
      sandboxIntegrationBindingRef: 'int-a11a',
      policyIntent: {},
      storage: {
        attachmentGeneration: 1,
        layoutDigest: digest,
        scopeDigest: digest,
        storageRef: 'storage-a11a',
        targets: [{ target: '/openkit/threads', volumeRef: 'vol-a11a' }],
      },
    };
    const factories = [
      () => nanoHostObjectExchangeFromEffects(async () => ({})),
      () => createModeledNanoHostObjectExchange({ effect: async () => ({}) }),
    ];
    for (const make of factories) {
      const exchange = make();
      await exchange.admitSandboxObject({ spec });
      const controller = new AbortController();
      const cancelReason = new Error('caller-cancelled-recovery-wait');
      const timer = setTimeout(() => controller.abort(cancelReason), 25);
      try {
        await expect(
          recoverTurnSandboxCleanup(exchange, {
            identity: { backendSessionId: incarnationId },
            operation: 'sandbox.delete',
            originPhysicalEpoch: epoch,
            deleteRequestId: 'd'.repeat(64),
            signal: controller.signal,
          })
        ).rejects.toBe(cancelReason);
      } finally {
        clearTimeout(timer);
      }
    }
  });

  it('A11-b: recoverImageObject delegates to real exchange and returns 500 effect_failed for a settled failed image', async () => {
    // Recovery must read a settled Core decision and the real Native handoff, not an unacknowledged mock.
    const f = await openImageSession();
    const a = await acquire(f);
    const admitted = await a.send();
    const settlementMeta = {
      ...identity,
      operation: 'image.acquire' as const,
      inputDigest: commandInputHash({ kind: 'reference', pullPolicy: 'never', ref: imageDigest }),
    };
    const sent = await f.sync(1, 0);
    expect(sent.revision).toBe(admitted.revision);
    await f.sync(2, sent.revision, {
      id: objectId,
      kind: 'image',
      phase: 'failed',
      attempt: 1,
      cause: 'effect_failed',
      residue: 'none',
    });
    expect(await f.receipt()).toMatchObject({
      requestId: objectId,
      outcome: { kind: 'failure', failureCode: 'effect_failed' },
    });
    const sharedLifecycle = {
      coreDb: f.core,
      storage: f.storage,
      targetId,
      identityId: targetId,
      deploymentId: f.deploymentId,
      physicalEpoch,
      connectionGeneration: 1,
      receiptStoreId,
    };
    const effect = vi.fn(async () => ({}));
    for (const exchange of [
      nanoHostObjectExchangeFromEffects(effect, sharedLifecycle),
      createModeledNanoHostObjectExchange({ effect, sharedLifecycle }),
    ]) {
      expect((await exchange.readImageObjectStatus(objectId))?.want).toBe('absent');
      await expect(
        exchange.recoverImageObject({
          objectId,
          operation: 'image.acquire',
          settlementMeta,
        })
      ).rejects.toMatchObject({ status: 500, code: 'effect_failed' });
      expect(effect).not.toHaveBeenCalled();
    }
  });

  /**
   * Shared-mode authority witness (REV-PS2-N7N8 A1): admission through the shared lifecycle
   * must find the caller's explicitly scheduled attempt — the model never creates the
   * Workspace, Thread or attempt it is asked to check. A missing attempt refuses the
   * admission and leaves zero attempts and zero allocations (host-desired-obligations.ts
   * allocation-step resolution).
   */
  async function openSharedLifecycle(epoch: string) {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-stock-peer-shared-'));
    const coreDb = createTestCoreDb(dir);
    onTestFinished(() => disposeTestStore(dir, coreDb));
    applyMigrations(coreDb);
    const { deploymentId } = readDataRootLayoutMarker(dir);
    const runtimeTarget = await recordTestNativeRuntimeTarget(coreDb, 'modeled-shared-target', {
      deploymentId,
      identityId: 'modeled-shared-target',
      physicalEpoch: epoch,
    });
    const storage = currentAdmittedTestNanoHostStorage(coreDb);
    if (!storage) throw new Error('NanoHost admission missing for shared target');
    return {
      coreDb,
      sharedLifecycle: {
        coreDb,
        storage,
        targetId: runtimeTarget.targetId,
        identityId: runtimeTarget.identityId,
        deploymentId: runtimeTarget.deploymentId,
        physicalEpoch: runtimeTarget.physicalEpoch ?? epoch,
        connectionGeneration: runtimeTarget.connectionGeneration,
        receiptStoreId: runtimeTarget.receiptStoreId ?? TEST_CREATE_RECEIPT_STORE_ID,
      },
    };
  }

  it('a missing scheduler attempt through the shared model refuses with no new attempt and no allocation', async () => {
    const epoch = 'hepoch_01950000-0000-7000-8000-0000000000b2';
    const { coreDb, sharedLifecycle } = await openSharedLifecycle(epoch);
    const attemptId = 'attempt_00000000-0000-7000-8000-000000000099';
    const sandboxId = 'sbxi_01950000-0000-7000-8000-0000000000b2';
    const exchange = createModeledNanoHostObjectExchange({
      effect: async () => ({}),
      sharedLifecycle,
    });
    const spec = {
      incarnationId: sandboxId,
      sandboxId,
      attemptId,
      leaseId: attemptId,
      packageSnapshotId: 'pkg-shared-a1',
      backendSessionId: sandboxId,
      originPhysicalEpoch: epoch,
      createRequestId: 'create-shared-a1',
      deleteRequestId: 'e'.repeat(64),
      imageDigest: `sha256:${'c'.repeat(64)}`,
      sandboxBindingRef: 'bind-shared-a1',
      sandboxIntegrationBindingRef: 'int-shared-a1',
      policyIntent: {},
      storage: {
        attachmentGeneration: 1,
        layoutDigest: `sha256:${'c'.repeat(64)}`,
        scopeDigest: `sha256:${'c'.repeat(64)}`,
        storageRef: 'storage-shared-a1',
        targets: [{ target: '/openkit/threads', volumeRef: 'vol-shared-a1' }],
      },
    };
    const countAttempts = () => listOpenSchedulerExecutionAttempts(coreDb).length;
    expect(countAttempts()).toBe(0);
    await expect(exchange.admitSandboxObject({ spec })).rejects.toThrow(/allocation step/);
    expect(countAttempts()).toBe(0);
    expect(await exchange.readDesiredObject(sharedLifecycle.targetId, sandboxId)).toBeNull();
  });
});
