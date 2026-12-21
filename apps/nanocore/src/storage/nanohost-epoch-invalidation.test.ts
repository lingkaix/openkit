// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Worker as NativeWorker } from 'node:worker_threads';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import {
  readNanoHostEpochFenceRecord,
  vaultEpochMayAuthorizeWriter,
} from './command-request-records.js';
import { isCoreWriteWireCommandEnvelope } from './core-write-ports.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { openCoreDb, openCoreReadDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import {
  fenceNanoHostEpochBeforeSuccessor,
  type NanoHostRuntimeTargetEpochKernel,
  prepareNanoHostEpochInvalidation,
  transitionNanoHostRuntimeTarget,
  vaultEpochFenceOccurrence,
} from './nanohost-epoch-invalidation.js';
import type {
  NanoHostEpochInvalidation,
  NanoHostEpochReceipt,
  NanoHostStore,
} from './nanohost-port.js';
import type { ControlRuntimeTargetInput } from './runtime-target-codecs.js';
import { type StorageResult, storageReceipt, storageRequestId } from './storage-owner.js';
import { postedCommand, trackPostedWorkers } from './test-support/control-store-pool.fixture.js';
import {
  nanoHostAck,
  nanoHostHeld,
  nanoHostIntent,
  nanoHostKernelHeld,
  nanoHostPlacement,
  nanoHostReaders,
  nanoHostReady,
  nanoHostReceipt,
  nanoHostTarget,
  nanoHostUnknownKernel,
  nanoHostWorkerFixture,
  prepareNanoHostTarget,
} from './test-support/nanohost-worker-client.fixture.js';

/** Stock canonical physical Epochs. Same vectors as the native environment and S6 witnesses. */
const EPOCH_B = 'hepoch_019af584-0001-7abc-8123-456789abcdef';
const EPOCH_E = 'hepoch_019af584-0002-7abc-8123-456789abcdef';

const target = {
  runtimeTargetId: 'fixture-target',
  physicalEpoch: EPOCH_B,
  holderReceiptIds: ['holder-a', 'holder-b'],
};
const generation = '8';
const placement = {
  deploymentId: 'fixture-deployment',
  runtimeTargetId: target.runtimeTargetId,
  physicalEpoch: target.physicalEpoch,
  generation,
};
const occurrence = vaultEpochFenceOccurrence(placement);
const intent: NanoHostEpochInvalidation = {
  ...occurrence,
  requestId: storageRequestId(occurrence),
  expectedGeneration: generation,
  inputDigest: sha256CanonicalJson(target),
  target,
};
const receipt: NanoHostEpochReceipt = {
  intent,
  receiptDigest: 'd'.repeat(64),
  disposition: 'applied',
  result: { fencedHolderReceiptIds: ['holder-b', 'holder-a'] },
};
const committed = { state: 'ready', value: { state: 'settled', receipt } } as const;
const absent = { state: 'ready', value: { state: 'absent' } } as const;

describe('NanoHost original epoch invalidation relay', () => {
  it('commits an authenticated Host close while the delegated writer owner is unavailable', async () => {
    const original = {
      occurrenceId: 'close-without-vault',
      input: {
        kind: 'close' as const,
        targetId: placement.runtimeTargetId,
        closedGeneration: Number(generation),
        authoritativeGeneration: null,
        observedAt: '2026-12-07T00:00:00.000Z',
      },
      predecessor: {
        targetId: placement.runtimeTargetId,
        generation: Number(generation),
        fence: null,
      },
      retirement: placement,
    };
    const unavailable = {
      state: 'unavailable',
      owner: 'control-kernel',
      reason: 'recovery-required',
    } as const;
    const native = {
      inspectRuntimeTargetTransition: vi.fn(
        async () => ({ state: 'ready', value: { state: 'pending' } }) as const
      ),
      mutateRuntimeTarget: vi.fn(async () => ({ state: 'ready', value: null }) as const),
      beginEpochRetirement: vi.fn(async () => ({ state: 'ready', value: undefined }) as const),
      readEpochInvalidation: vi.fn(async () => ({ state: 'ready', value: null }) as const),
      settleEpochInvalidation: vi.fn(async () => ({ state: 'ready', value: undefined }) as const),
      stageEpochInvalidation: vi.fn(async () => ({ state: 'ready', value: undefined }) as const),
    };
    const vault = {
      reserveHolderIntent: vi.fn(async () => unavailable),
      inspectNanoHostEpochFence: vi.fn(async () => unavailable),
      fenceNanoHostEpoch: vi.fn(async () => unavailable),
    };
    await expect(transitionNanoHostRuntimeTarget(native, vault, original)).resolves.toEqual({
      state: 'ready',
      value: null,
    });
    expect(native.mutateRuntimeTarget).toHaveBeenCalledExactlyOnceWith(original);
    expect(vault.reserveHolderIntent).not.toHaveBeenCalled();
    expect(vault.inspectNanoHostEpochFence).not.toHaveBeenCalled();
    expect(vault.fenceNanoHostEpoch).not.toHaveBeenCalled();
  });

  it('closes native readiness before Core reserves holders and reuses the staged intent', async () => {
    const store = {
      beginEpochRetirement: vi.fn(
        async (_placement: typeof placement) => ({ state: 'ready', value: undefined }) as const
      ),
      readEpochInvalidation: vi
        .fn<NanoHostStore['readEpochInvalidation']>()
        .mockResolvedValueOnce({ state: 'ready', value: null })
        .mockResolvedValue({ state: 'ready', value: intent }),
    };
    const reserveHolderIntent = vi.fn(async () => {
      expect(store.beginEpochRetirement).toHaveBeenCalledExactlyOnceWith(placement);
      return { state: 'ready', value: intent } as const;
    });

    await expect(
      prepareNanoHostEpochInvalidation(store, occurrence, placement, reserveHolderIntent)
    ).resolves.toEqual({ state: 'ready', value: intent });
    await expect(
      prepareNanoHostEpochInvalidation(store, occurrence, placement, reserveHolderIntent)
    ).resolves.toEqual({ state: 'ready', value: intent });
    expect(store.readEpochInvalidation).toHaveBeenLastCalledWith(intent.requestId);
    expect(store.beginEpochRetirement).toHaveBeenCalledTimes(1);
    expect(reserveHolderIntent).toHaveBeenCalledExactlyOnceWith(placement);
  });

  it('retries the original retirement after a lost reservation acknowledgement', async () => {
    const store = {
      beginEpochRetirement: vi.fn(
        async (_placement: typeof placement) => ({ state: 'ready', value: undefined }) as const
      ),
      readEpochInvalidation: vi.fn(async () => ({ state: 'ready', value: null }) as const),
    };
    const reserveHolderIntent = vi
      .fn<
        (
          input: typeof placement
        ) => Promise<StorageResult<'control-kernel', NanoHostEpochInvalidation | null>>
      >()
      .mockRejectedValueOnce(new Error('fixture acknowledgement lost after reservation'))
      .mockResolvedValue({ state: 'ready', value: intent });

    await expect(
      prepareNanoHostEpochInvalidation(store, occurrence, placement, reserveHolderIntent)
    ).rejects.toThrow('acknowledgement lost');
    await expect(
      prepareNanoHostEpochInvalidation(store, occurrence, placement, reserveHolderIntent)
    ).resolves.toEqual({ state: 'ready', value: intent });
    expect(reserveHolderIntent.mock.calls).toEqual([[placement], [placement]]);
    expect(store.beginEpochRetirement.mock.calls).toEqual([[placement], [placement]]);
  });

  it('distinguishes an incomplete reservation from a proved empty holder set', async () => {
    const store = {
      beginEpochRetirement: vi.fn(
        async (_placement: typeof placement) => ({ state: 'ready', value: undefined }) as const
      ),
      readEpochInvalidation: vi.fn(async () => ({ state: 'ready', value: null }) as const),
    };
    await expect(
      prepareNanoHostEpochInvalidation(store, occurrence, placement, async () => ({
        state: 'ready',
        value: null,
      }))
    ).resolves.toEqual({
      state: 'unavailable',
      owner: 'control-kernel',
      reason: 'recovery-required',
    });
    const emptyTarget = { ...target, holderReceiptIds: [] };
    const emptyIntent = {
      ...intent,
      target: emptyTarget,
      inputDigest: sha256CanonicalJson(emptyTarget),
    };
    await expect(
      prepareNanoHostEpochInvalidation(store, occurrence, placement, async () => ({
        state: 'ready',
        value: emptyIntent,
      }))
    ).resolves.toEqual({ state: 'ready', value: emptyIntent });
  });

  it('inspects a committed fence after acknowledgement loss without sending it twice', async () => {
    const fences: NanoHostEpochInvalidation[] = [];
    const settled: NanoHostEpochReceipt[] = [];
    const store = {
      stageEpochInvalidation: async () => ({ state: 'ready', value: undefined }) as const,
      settleEpochInvalidation: async (value: NanoHostEpochReceipt) => {
        settled.push(value);
        return { state: 'ready', value: undefined } as const;
      },
    };
    const earlierGeneration = '7';
    const earlierOccurrence = vaultEpochFenceOccurrence({
      ...placement,
      generation: earlierGeneration,
    });
    const earlierReceipt: NanoHostEpochReceipt = {
      ...receipt,
      receiptDigest: 'e'.repeat(64),
      intent: {
        ...intent,
        ...earlierOccurrence,
        requestId: storageRequestId(earlierOccurrence),
        expectedGeneration: earlierGeneration,
      },
    };
    let originalInspections = 0;
    const kernel = {
      inspectNanoHostEpochFence: async (query: NanoHostEpochInvalidation) => {
        if (query.requestId === earlierReceipt.intent.requestId) {
          return {
            state: 'ready' as const,
            value: { state: 'settled' as const, receipt: earlierReceipt },
          };
        }
        if (query.requestId !== intent.requestId) return absent;
        originalInspections += 1;
        if (originalInspections === 1) return absent;
        if (originalInspections === 2) {
          return {
            state: 'ready' as const,
            value: { state: 'settled' as const, receipt: earlierReceipt },
          };
        }
        return committed;
      },
      fenceNanoHostEpoch: async (next: NanoHostEpochInvalidation) => {
        fences.push(structuredClone(next));
        throw new Error('fixture acknowledgement lost after commit');
      },
    };
    await expect(fenceNanoHostEpochBeforeSuccessor(store, kernel, intent)).rejects.toThrow(
      'acknowledgement lost'
    );
    expect(fences).toEqual([intent]);
    expect(settled).toEqual([]);

    await expect(fenceNanoHostEpochBeforeSuccessor(store, kernel, intent)).resolves.toEqual({
      state: 'ready',
      value: { state: 'conflict' },
    });
    expect(fences).toEqual([intent]);
    expect(settled).toEqual([]);

    await expect(fenceNanoHostEpochBeforeSuccessor(store, kernel, intent)).resolves.toEqual(
      committed
    );
    expect(fences).toEqual([intent]);
    expect(settled).toEqual([receipt]);
  });

  it('keeps successor readiness held for an incomplete holder receipt', async () => {
    const store = {
      stageEpochInvalidation: vi.fn(async () => ({ state: 'ready', value: undefined }) as const),
      settleEpochInvalidation: vi.fn(async () => ({ state: 'ready', value: undefined }) as const),
    };
    const partial = {
      ...receipt,
      result: { fencedHolderReceiptIds: ['holder-a'] },
    };
    const kernel = {
      inspectNanoHostEpochFence: vi.fn(async () => absent),
      fenceNanoHostEpoch: vi.fn(
        async () => ({ state: 'ready', value: { state: 'settled', receipt: partial } }) as const
      ),
    };
    await expect(fenceNanoHostEpochBeforeSuccessor(store, kernel, intent)).resolves.toEqual({
      state: 'ready',
      value: { state: 'conflict' },
    });
    expect(store.settleEpochInvalidation).not.toHaveBeenCalled();
  });
});

describe('native no-Turn epoch fence', () => {
  it.each([
    ['sequential', 'H1/P1: replays the exact applied fence before successor readiness'],
    ['paused-generation', 'rejects a paused allocation after another generation is fenced'],
    ['paused-no-fence', 'rejects a paused allocation when its original absent fence changes'],
    ['core-ack-loss', 'keeps the intervening successor ready after the original Core ACK is lost'],
    ['native-ack-loss', 'returns the exact committed allocation after the native ACK is lost'],
    [
      'covered-close-ack-loss',
      'P1: boot does not close the Epoch and an exact close survives Native ACK loss',
    ],
    [
      'physical-epoch-history',
      'retains g2 closure and its distinct successor through a third Epoch',
    ],
  ])('%s: %s', async (scenario) => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-nanohost-epoch-fence-'));
    const databasePath = join(root, 'state.sqlite');
    const sqlite = new Database(databasePath);
    try {
      try {
        migrate(drizzle(sqlite), {
          migrationsFolder: fileURLToPath(
            new URL('../../drizzle/extensions/nanohost/', import.meta.url)
          ),
        });
        sqlite
          .prepare(`INSERT INTO nanohost_runtime_targets
            (target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
              ready, fresh_empty, physical_epoch, observed_at, slot_count, lifecycle_state)
            VALUES (?, 'fixture-identity', ?, 8, 1, 1, 1, ?, '2026-11-20T00:00:00.000Z', 1, 'Online')`)
          .run(intent.target.runtimeTargetId, intent.deploymentId, intent.target.physicalEpoch);
        sqlite
          .prepare(
            'INSERT INTO nanohost_physical_epochs (deployment_id,runtime_target_id,physical_epoch) VALUES (?,?,?)'
          )
          .run(intent.deploymentId, intent.target.runtimeTargetId, intent.target.physicalEpoch);
      } finally {
        sqlite.close();
      }

      const require = createRequire(import.meta.url);
      const worker = new Worker(
        `
        const assert = require('node:assert/strict');
        const { workerData } = require('node:worker_threads');
        (async () => {
          const Database = require(workerData.sqlite);
          const {
            applyNanoHostRuntimeTargetMutation, beginNanoHostEpochRetirement, readNanoHostEpochInvalidation,
            inspectNanoHostRuntimeTargetTransition, prepareNanoHostRuntimeTargetTransition,
            readPendingNanoHostEpochRetirement, readClosedNanoHostEpochCoverage,
            settleNanoHostEpochInvalidation, stageNanoHostEpochInvalidation,
            verifyNanoHostRetiringPlacement, verifyNanoHostStagedEpochInvalidation,
          } = await import(workerData.fenceModule);
          const {CONTROL_RECEIPT_WRITERS}=await import(new URL('./receipt-table-writes.js',workerData.fenceModule));
          const { sha256CanonicalJson } = await import(workerData.digestModule);
          const { transitionNanoHostRuntimeTarget, vaultEpochFenceOccurrence, readNanoHostPhysicalEpochHistory } = await import(workerData.relayModule);
          const { storageRequestId } = await import(workerData.ownerModule);
          const { placement, intent, receipt, databasePath, scenario } = workerData;
          const allocation = {
            kind: 'allocate', targetId: intent.target.runtimeTargetId,
            deploymentId: intent.deploymentId, identityId: 'fixture-identity',
            observedAt: '2026-11-20T00:00:01.000Z',
          };
          let db = new Database(databasePath, { fileMustExist: true });
          const observe = read => {
            const reader = new Database(databasePath, { fileMustExist: true, readonly: true });
            try { return read(reader); } finally { reader.close(); }
          };
          const write = (callback, writer = db) => writer.transaction(callback).immediate();
          let occurrence = 0;
          const capture = (input, id = 'fixture-' + (++occurrence)) =>
            observe(reader => prepareNanoHostRuntimeTargetTransition(reader, input, id));
          const mutate = (original, writer = db) =>
            write(() => applyNanoHostRuntimeTargetMutation(writer, original, CONTROL_RECEIPT_WRITERS), writer);
          const begin = (value = placement, writer = db) =>
            write(() => beginNanoHostEpochRetirement(writer, value), writer);
          const stage = (value = intent, writer = db) =>
            write(() => stageNanoHostEpochInvalidation(writer, value), writer);
          const settle = (value, writer = db) =>
            write(() => settleNanoHostEpochInvalidation(writer, value), writer);
          const ready = value => ({ state: 'ready', value });
          const unavailable = { state: 'unavailable', owner: 'control-kernel', reason: 'recovery-required' };
          const storeFor = (writer = () => db) => ({
            inspectRuntimeTargetTransition: async original => observe(
              reader => inspectNanoHostRuntimeTargetTransition(reader, original),
            ),
            readEpochInvalidation: async id => ready(observe(
              reader => readNanoHostEpochInvalidation(reader, id),
            )),
            beginEpochRetirement: async value => ready(begin(value, writer())),
            stageEpochInvalidation: async value => ready(stage(value, writer())),
            settleEpochInvalidation: async value => ready(settle(value, writer())),
            mutateRuntimeTarget: async original => mutate(original, writer()),
          });
          const store = storeFor();
          const withIndependentWriter = async callback => {
            const competingDb = new Database(databasePath, { fileMustExist: true });
            try {
              return await callback(storeFor(() => competingDb));
            } finally {
              competingDb.close();
            }
          };
          let reserved = false;
          let originalReceipt = null;
          let reservations = 0;
          let decisions = 0;
          const kernel = {
            reserveHolderIntent: async value => {
              reservations++;
              assert.deepEqual(value, placement);
              assert.equal(observe(reader => verifyNanoHostRetiringPlacement(reader, value)), true);
              assert.equal(observe(reader => verifyNanoHostStagedEpochInvalidation(reader, intent)), false);
              reserved = true;
              return ready(intent);
            },
            inspectNanoHostEpochFence: async value => {
              assert.deepEqual(value, intent);
              return ready(originalReceipt
                ? { state: 'settled', receipt: originalReceipt }
                : { state: 'absent' });
            },
            fenceNanoHostEpoch: async value => {
              assert.deepEqual(value, intent);
              if (!reserved) return ready({ state: 'unknown' });
              assert.equal(observe(reader => verifyNanoHostStagedEpochInvalidation(reader, value)), true);
              decisions++;
              originalReceipt = receipt;
              throw new Error('Core fence acknowledgement lost');
            },
          };
          const transition = original => transitionNanoHostRuntimeTarget(store, kernel, original);
          const makeReady = generation => ({
            ...allocation, kind: 'ready', connectionGeneration: generation, predecessorFenced: true,
            ready: true, freshEmpty: true, physicalEpoch: '${EPOCH_E}',
            receiptStoreId: 'b'.repeat(64),
          });
          const reopen = () => {
            db.close();
            db = new Database(databasePath, { fileMustExist: true });
          };
          const row = () => observe(reader => reader.prepare(
            'SELECT * FROM nanohost_runtime_targets',
          ).get());
          const recoveryRequired = { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
          const exerciseRace = async () => {
            const receipts = new Map();
            const coreDecisions = [];
            const coreInspections = [];
            let loseCoreAck = scenario === 'core-ack-loss';
            const decidingCore = {
              reserveHolderIntent: async retiring => {
                assert.equal(observe(reader => verifyNanoHostRetiringPlacement(reader, retiring)), true);
                if (retiring.generation === placement.generation &&
                    retiring.physicalEpoch === placement.physicalEpoch) return ready(intent);
                const occurrence = vaultEpochFenceOccurrence(retiring);
                const target = {
                  runtimeTargetId: retiring.runtimeTargetId,
                  physicalEpoch: retiring.physicalEpoch,
                  holderReceiptIds: [],
                };
                return ready({
                  ...occurrence, requestId: storageRequestId(occurrence),
                  expectedGeneration: retiring.generation, inputDigest: sha256CanonicalJson(target), target,
                });
              },
              inspectNanoHostEpochFence: async value => {
                coreInspections.push(value.requestId);
                const receipt = receipts.get(value.requestId);
                return ready(receipt ? { state: 'settled', receipt } : { state: 'absent' });
              },
              fenceNanoHostEpoch: async value => {
                assert.equal(observe(reader => verifyNanoHostStagedEpochInvalidation(reader, value)), true);
                coreDecisions.push(value.requestId);
                const committed = {
                  intent: value, receiptDigest: receipt.receiptDigest, disposition: 'applied',
                  result: { fencedHolderReceiptIds: value.target.holderReceiptIds },
                };
                receipts.set(value.requestId, committed);
                if (loseCoreAck) {
                  loseCoreAck = false;
                  throw new Error('Core fence acknowledgement lost');
                }
                return ready({ state: 'settled', receipt: committed });
              },
            };
            const run = (original, owner = store) =>
              transitionNanoHostRuntimeTarget(owner, decidingCore, original);
            const close = generation => ({
              kind: 'close', targetId: allocation.targetId, closedGeneration: generation,
              authoritativeGeneration: null, observedAt: allocation.observedAt,
            });

            if (scenario === 'paused-generation' || scenario === 'paused-no-fence') {
              const delayedOriginal = capture(allocation);
              assert.equal(delayedOriginal.predecessor.generation, 8);
              assert.equal(delayedOriginal.predecessor.fence, null);
              const delay = Promise.withResolvers();
              const entered = Promise.withResolvers();
              const delayed = run(delayedOriginal, {
                ...store,
                mutateRuntimeTarget: async original => {
                  entered.resolve();
                  await delay.promise;
                  return mutate(original);
                },
              });
              await Promise.race([entered.promise, delayed.then(
                () => { throw new Error('Allocation settled before entering the paused writer'); },
              )]);
              try {
                const expectedGeneration = scenario === 'paused-generation' ? 9 : 8;
                await withIndependentWriter(async competingStore => {
                  if (scenario === 'paused-generation') {
                    assert.equal((await run(capture(allocation), competingStore)).value.connectionGeneration, 9);
                    assert.equal((await run(capture(makeReady(9)), competingStore)).value.ready, true);
                    assert.equal((await run(capture(close(9)), competingStore)).value.ready, false);
                  } else {
                    const expired = capture({
                      kind: 'lease-expired', targetId: allocation.targetId,
                      observedAt: '2026-11-20T00:10:00.000Z',
                    });
                    assert.deepEqual(expired.retirement, placement);
                    assert.equal((await run(expired, competingStore)).value.ready, false);
                  }
                });
                reopen();
                const before = row();
                const latestFence = JSON.parse(before.vault_epoch_fence_json);
                assert.equal(latestFence.placement.generation, String(expectedGeneration));
                if (scenario === 'paused-generation') {
                  assert.equal(latestFence.receipt.disposition, 'applied');
                  assert.equal(latestFence.receipt.intent.expectedGeneration, String(expectedGeneration));
                  assert.equal(observe(reader => readNanoHostPhysicalEpochHistory(reader, {
                    ...placement, physicalEpoch: '${EPOCH_E}',
                  })).closedUpToGeneration, expectedGeneration);
                } else {
                  assert.equal(latestFence.receipt, null);
                }
                delay.resolve();
                const result = await delayed;
                assert.equal(row().connection_generation, expectedGeneration, 'paused writer changed the generation');
                assert.deepEqual(result, recoveryRequired);
                assert.deepEqual(row(), before);
              } finally {
                delay.resolve();
                await delayed.catch(() => undefined);
              }
              return;
            }

            // A successor transport alone does not retire an Online Epoch.
            begin();
            const original = capture(allocation);
            if (scenario === 'core-ack-loss') {
              await assert.rejects(run(original), /Core fence acknowledgement lost/);
              reopen();
              // The replacement has identical allocation bytes and a different occurrence.
              await withIndependentWriter(async competingStore => {
                assert.equal((await run(capture(allocation), competingStore)).value.connectionGeneration, 9);
                assert.equal((await run(capture(makeReady(9)), competingStore)).value.ready, true);
              });
              const before = row();
              const observed = coreInspections.slice();
              assert.deepEqual(await run(original), recoveryRequired);
              assert.deepEqual(coreDecisions, [intent.requestId]);
              assert.deepEqual(coreInspections, observed);
              assert.equal(row().connection_generation, 9);
              assert.equal(row().ready, 1);
              assert.deepEqual(row(), before);
              return;
            }

            let committed;
            await assert.rejects(run(original, {
              ...store,
              mutateRuntimeTarget: async value => {
                committed = mutate(value);
                assert.equal(committed.state, 'ready');
                assert.equal(committed.value.connectionGeneration, 9);
                throw new Error('Native allocation acknowledgement lost');
              },
            }), /Native allocation acknowledgement lost/);
            reopen();
            const before = row();
            const observed = coreInspections.slice();
            assert.deepEqual(await run(original), committed);
            assert.deepEqual(coreDecisions, [intent.requestId]);
            assert.deepEqual(coreInspections, observed);
            assert.equal(row().connection_generation, 9);
            assert.deepEqual(row(), before);
            assert.deepEqual(await run({
              ...original, input: { ...original.input, observedAt: '2026-11-21T00:00:00.000Z' },
            }), recoveryRequired);
            assert.deepEqual(row(), before);
          };
          try {
            if (scenario === 'physical-epoch-history') {
              const host = subject => observe(reader => readNanoHostPhysicalEpochHistory(reader, subject));
              const closedThrough = subject => host(subject).closedUpToGeneration;
              const epoch2 = { ...placement, physicalEpoch: '${EPOCH_E}', generation: '10' };
              const epoch3 = 'hepoch_019af584-0003-7abc-8123-456789abcdef';
              const close = closedGeneration => capture({ kind: 'close', targetId: allocation.targetId,
                closedGeneration, authoritativeGeneration: null, observedAt: allocation.observedAt });
              const emptyReceipt = (subject, original = subject) => {
                const occurrence = vaultEpochFenceOccurrence(original);
                const target = { runtimeTargetId: subject.runtimeTargetId, physicalEpoch: subject.physicalEpoch, holderReceiptIds: [] };
                return {
                  intent: { ...occurrence, requestId: storageRequestId(occurrence), expectedGeneration: original.generation,
                    target, inputDigest: sha256CanonicalJson(target) },
                  disposition: 'applied', result: { fencedHolderReceiptIds: [] }, receiptDigest: '1'.repeat(64),
                };
              };
              const holderReceipt = emptyReceipt(placement);
              assert.equal(closedThrough(placement), 0);
              assert.throws(() => close(9), /exceeds durable high-water/);
              assert.equal(mutate(close(7)).state, 'ready');
              assert.equal(closedThrough(placement), 0);
              begin();
              assert.equal(closedThrough(placement), 0);
              const first = close(8);
              const originalRow = row();
              assert.throws(() => write(() => {
                applyNanoHostRuntimeTargetMutation(db, first, CONTROL_RECEIPT_WRITERS);
                throw new Error('cut before commit');
              }), /cut before commit/);
              reopen();
              assert.deepEqual(row(), originalRow);
              assert.equal(closedThrough(placement), 0);
              const ack = mutate(first);
              reopen();
              assert.deepEqual(mutate(first), ack);
              assert.equal(closedThrough(placement), 8);
              stage(holderReceipt.intent); settle(holderReceipt);
              assert.equal(mutate(capture(allocation)).value.connectionGeneration, 9);
              assert.equal(closedThrough(placement), 8);
              assert.equal(mutate(capture({ ...makeReady(9), physicalEpoch: placement.physicalEpoch })).value.ready, true);
              assert.equal(host(placement).fencedByEpoch, null);
              const closing = { ...placement, generation: '9' };
              begin(closing);
              write(() => settleNanoHostEpochInvalidation(db, holderReceipt, closing));
              assert.equal(mutate(capture(allocation)).value.connectionGeneration, 10);
              assert.equal(closedThrough(placement), 8);
              // The exact old connection closes after allocation but before successor readiness.
              assert.equal(mutate(close(9)).value.ready, false);
              assert.equal(closedThrough(placement), 9);
              assert.equal(mutate(capture(makeReady(10))).value.ready, true);
              const qualified = host(placement);
              assert.equal(qualified.closedUpToGeneration, 9);
              assert.equal(qualified.fencedByEpoch, epoch2.physicalEpoch);
              assert.match(qualified.fenceProofRef, /^[0-9a-f]{64}$/);
              assert.notEqual(qualified.fenceProofRef, holderReceipt.receiptDigest);
              assert.throws(() => mutate(capture({ ...makeReady(10), physicalEpoch: epoch3 })), /physical Epoch changed/);
              assert.deepEqual(host(placement), qualified);
              assert.equal(host({ ...placement, runtimeTargetId: 'foreign' }), null);
              assert.equal(host({ ...placement, deploymentId: 'foreign' }), null);
              assert.equal(closedThrough(epoch2), 0);
              assert.equal(mutate(close(10)).value.ready, false);
              assert.equal(mutate(capture(allocation)).value.connectionGeneration, 11);
              const thirdEpochReadiness = capture({ ...makeReady(11), physicalEpoch: epoch3 });
              assert.deepEqual(thirdEpochReadiness.retirement, { ...epoch2, generation: '11' });
              begin(thirdEpochReadiness.retirement);
              const next = emptyReceipt(thirdEpochReadiness.retirement);
              stage(next.intent); settle(next);
              assert.equal(mutate(thirdEpochReadiness).value.ready, true);
              reopen();
              assert.deepEqual(host(placement), qualified);
              assert.equal(host(epoch2).fencedByEpoch, epoch3);
              db.pragma('foreign_keys = ON');
              db.prepare('DELETE FROM nanohost_runtime_targets WHERE target_id=?').run(placement.runtimeTargetId);
              assert.equal(host(placement), null);
              assert.equal(host(epoch2), null);
              return;
            }
            if (scenario === 'covered-close-ack-loss') {
              // Start with an exact, already-applied old fence, and authenticate readiness at h.
              begin();
              const allocate = capture(allocation);
              stage(); settle(receipt);
              assert.equal(mutate(allocate).value.connectionGeneration, 9);
              const sameReady = generation => ({ ...makeReady(generation), physicalEpoch: placement.physicalEpoch });
              assert.equal(mutate(capture(sameReady(9))).value.ready, true);
              const restart = capture({ kind: 'restart', observedAt: allocation.observedAt });
              const closing = { ...placement, generation: '9' };
              // Core boot resets carriage, not the original physical placement (H1/P1).
              assert.equal(restart.retirement, null);
              const close = { kind: 'covered-close', placement: closing, receipt };
              let loseAck = true;
              const admitted = {
                ...store,
                readCoveredRetirement: async value => ready(observe(reader => readClosedNanoHostEpochCoverage(reader, value))),
                settleCoveredRetirement: async value => {
                  write(() => settleNanoHostEpochInvalidation(db, value.receipt, value.placement));
                  if (loseAck) { loseAck = false; throw new Error('Covered Native acknowledgement lost'); }
                  return ready();
                },
              };
              const readKeys = [];
              const core = {
                reserveHolderIntent: async value => {
                  reservations++;
                  assert.deepEqual(value, closing);
                  assert.equal(observe(reader => verifyNanoHostRetiringPlacement(reader, closing)), true);
                  assert.throws(() => settle(receipt), /no exact original intent/);
                  return ready(close);
                },
                inspectNanoHostEpochFence: async value => {
                  readKeys.push(value.requestId);
                  assert.deepEqual(value, intent);
                  return ready({ state: 'settled', receipt });
                },
                fenceNanoHostEpoch: () => { throw new Error('Covered close must not post a fence'); },
              };
              const run = original => transitionNanoHostRuntimeTarget(admitted, core, original);
              const beforeBoot = observe(reader => readNanoHostPhysicalEpochHistory(reader, closing));
              assert.equal((await run(restart)).value.ready, false);
              assert.equal(row().physical_epoch, closing.physicalEpoch);
              assert.deepEqual(observe(reader => readNanoHostPhysicalEpochHistory(reader, closing)), beforeBoot);
              assert.deepEqual(readKeys, []);
              const expired = capture({
                kind: 'lease-expired', targetId: closing.runtimeTargetId,
                observedAt: '2026-08-10T00:10:00.000Z',
              });
              assert.deepEqual(expired.retirement, closing);
              assert.equal((await run(expired)).value.ready, false);
              const nextAllocation = capture(allocation);
              await assert.rejects(run(nextAllocation), /Covered Native acknowledgement lost/);
              reopen();
              assert.equal(row().ready, 0);
              assert.deepEqual(observe(reader => readClosedNanoHostEpochCoverage(reader, closing)), close);
              assert.throws(() => capture(sameReady(9)), /RuntimeTarget generation cannot become ready/);
              const nextBoot = capture({ kind: 'restart', observedAt: '2026-08-10T00:11:00.000Z' });
              assert.equal(nextBoot.retirement, null);
              assert.equal((await run(nextBoot)).value.ready, false);
              assert.equal((await run(nextAllocation)).value.connectionGeneration, 10);
              assert.equal((await run(capture(sameReady(10)))).value.ready, true);
              assert.equal(reservations, 1);
              assert.deepEqual(readKeys, [intent.requestId, intent.requestId, intent.requestId]);
              return;
            }
            if (scenario !== 'sequential') {
              await exerciseRace();
              return;
            }
            // Capture the successor after H1, then cut before H1 commits. The allocation
            // must refuse the unretired target until the owner commits that same placement.
            db.exec('SAVEPOINT before_retirement');
            begin();
            const original = prepareNanoHostRuntimeTargetTransition(db, allocation, 'fixture-' + (++occurrence));
            db.exec('ROLLBACK TO before_retirement; RELEASE before_retirement');
            assert.deepEqual(original.retirement, placement);
            assert.equal(verifyNanoHostRetiringPlacement(db, placement), false);
            assert.throws(() => capture({
              ...allocation, identityId: 'wrong-identity',
            }), /identity or deployment conflicts/);
            assert.equal(capture({
              kind: 'close', targetId: allocation.targetId, closedGeneration: 7,
              authoritativeGeneration: 8, observedAt: allocation.observedAt,
            }).retirement, null);
            assert.equal(capture({
              kind: 'restart', observedAt: allocation.observedAt,
            }).retirement, null);
            assert.deepEqual(mutate(original), recoveryRequired);
            assert.throws(stage, /no exact retiring placement/);
            begin();
            assert.equal(db.prepare('SELECT ready FROM nanohost_runtime_targets').pluck().get(), 0);
            db.close();
            db = new Database(databasePath, { fileMustExist: true });
            assert.equal(db.prepare('SELECT physical_epoch FROM nanohost_runtime_targets').pluck().get(), null);
            db.prepare("UPDATE nanohost_runtime_targets SET ready = 1, lifecycle_state = 'Online'").run();
            assert.throws(() => readPendingNanoHostEpochRetirement(db), /contradicts the current target/);
            db.prepare("UPDATE nanohost_runtime_targets SET ready = 0, lifecycle_state = 'Unreachable'").run();
            assert.deepEqual(readPendingNanoHostEpochRetirement(db), placement);
            assert.equal(readNanoHostEpochInvalidation(db, intent.requestId), null);
            assert.equal(verifyNanoHostRetiringPlacement(db, { ...placement, generation: '9' }), false);
            assert.throws(() => mutate(original), /no applied Vault receipt/);
            begin();
            await assert.rejects(transition(original), /Core fence acknowledgement lost/);
            db.close();
            db = new Database(databasePath, { fileMustExist: true });
            assert.deepEqual(readPendingNanoHostEpochRetirement(db), placement);
            assert.deepEqual(readNanoHostEpochInvalidation(db, intent.requestId), intent);
            assert.equal(verifyNanoHostStagedEpochInvalidation(db, {
              ...intent, target: { ...intent.target, holderReceiptIds: ['holder-a'] },
            }), false);
            stage();
            assert.throws(() => mutate(original), /no applied Vault receipt/);
            assert.throws(() => settle({
              ...receipt, result: { fencedHolderReceiptIds: ['holder-a'] },
            }), /no exact original intent/);
            assert.throws(() => mutate(original), /no applied Vault receipt/);
            assert.throws(() => capture(makeReady(8)), /generation cannot become ready/);
            assert.equal((await transition(original)).value.connectionGeneration, 9);
            assert.equal(reservations, 1);
            assert.equal(decisions, 1);
            assert.equal(readPendingNanoHostEpochRetirement(db), null);
            settle(receipt);
            const successorReadiness = capture(makeReady(9));
            db.close();
            db = new Database(databasePath, { fileMustExist: true });
            reserved = false;
            originalReceipt = null;
            assert.deepEqual(await transition(successorReadiness), unavailable);
            assert.equal(db.prepare('SELECT ready FROM nanohost_runtime_targets').pluck().get(), 0);
            originalReceipt = receipt;
            assert.equal((await transition(successorReadiness)).value.ready, true);
            assert.equal(reservations, 1);
            assert.equal(decisions, 1);
          } finally {
            db.close();
          }
        })().catch(error => { process.nextTick(() => { throw error; }); });
        `,
        {
          eval: true,
          workerData: {
            databasePath,
            scenario,
            placement,
            intent,
            receipt,
            sqlite: require.resolve('better-sqlite3'),
            fenceModule: new URL(
              '../../dist/storage/nanohost-epoch-invalidation-native.js',
              import.meta.url
            ).href,
            digestModule: import.meta.resolve('@openkit/protocol/digest'),
            ownerModule: new URL('../../dist/storage/storage-owner.js', import.meta.url).href,
            relayModule: new URL(
              '../../dist/storage/nanohost-epoch-invalidation.js',
              import.meta.url
            ).href,
          },
        }
      );
      try {
        await new Promise<void>((resolve, reject) => {
          worker.once('error', reject);
          worker.once('exit', (code) =>
            code === 0 ? resolve() : reject(new Error(`NanoHost epoch fixture exited ${code}.`))
          );
        });
      } finally {
        await worker.terminate();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('S4P W7 — requires distinct physical Epoch plus exact applied receipt across Native/Core cuts and preserves proof after a further same-Epoch reconnect', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-s4p-w7-epoch-'));
    const databasePath = join(root, 'state.sqlite');
    const sqlite = new Database(databasePath);
    try {
      const deploymentId = 'dep-s4p-w7';
      const oldEpoch = EPOCH_B;
      const nextEpoch = EPOCH_E;
      try {
        migrate(drizzle(sqlite), {
          migrationsFolder: fileURLToPath(
            new URL('../../drizzle/extensions/nanohost/', import.meta.url)
          ),
        });
        sqlite
          .prepare(`INSERT INTO nanohost_runtime_targets
            (target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
              ready, fresh_empty, physical_epoch, observed_at, slot_count, lifecycle_state)
            VALUES (?, 'id-w7', ?, 1, 1, 1, 1, ?, '2026-10-20T00:00:00.000Z', 1, 'Online')`)
          .run('target-s4p-w7', deploymentId, oldEpoch);
      } finally {
        sqlite.close();
      }
      const require = createRequire(import.meta.url);
      const placementGen1 = {
        deploymentId,
        runtimeTargetId: 'target-s4p-w7',
        physicalEpoch: oldEpoch,
        generation: '1',
      };
      const occurrence1 = vaultEpochFenceOccurrence(placementGen1);
      const target1 = {
        runtimeTargetId: placementGen1.runtimeTargetId,
        physicalEpoch: placementGen1.physicalEpoch,
        holderReceiptIds: ['holder-w7'],
      };
      const intent1 = {
        ...occurrence1,
        target: target1,
        requestId: storageRequestId(occurrence1),
        expectedGeneration: placementGen1.generation,
        inputDigest: sha256CanonicalJson(target1),
      };
      const receipt1 = {
        intent: intent1,
        receiptDigest: sha256CanonicalJson({
          intent: intent1,
          result: { fencedHolderReceiptIds: ['holder-w7'] },
        }),
        disposition: 'applied' as const,
        result: { fencedHolderReceiptIds: ['holder-w7'] },
      };
      const worker = new Worker(
        `
        const assert = require('node:assert/strict');
        const { workerData } = require('node:worker_threads');
        const Database = require(workerData.sqlite);
        (async () => {
          const {
            applyNanoHostRuntimeTargetMutation,
            beginNanoHostEpochRetirement,
            inspectNanoHostRuntimeTargetTransition,
            prepareNanoHostRuntimeTargetTransition,
            readNanoHostEpochInvalidation,
            readPendingNanoHostEpochRetirement,
            settleNanoHostEpochInvalidation,
            stageNanoHostEpochInvalidation,
          } = await import(workerData.fenceModule);
          const {CONTROL_RECEIPT_WRITERS}=await import(new URL('./receipt-table-writes.js',workerData.fenceModule));
          const { placementGen1, intent1, receipt1, oldEpoch, nextEpoch, receiptStoreId } = workerData;
          let db = new Database(workerData.databasePath, { fileMustExist: true });
          const reopen = () => {
            db.close();
            db = new Database(workerData.databasePath, { fileMustExist: true });
          };
          const write = (fn) => db.transaction(() => fn())();
          let occSeq = 0;
          const capture = (raw) =>
            prepareNanoHostRuntimeTargetTransition(db, raw, 'w7-occ-' + String(++occSeq));
          const mutate = (prepared) => write(() => applyNanoHostRuntimeTargetMutation(db, prepared, CONTROL_RECEIPT_WRITERS));
          const makeReady = (generation, physicalEpoch, observedAt) => ({
            kind: 'ready',
            targetId: placementGen1.runtimeTargetId,
            identityId: 'id-w7',
            deploymentId: placementGen1.deploymentId,
            connectionGeneration: generation,
            predecessorFenced: true,
            ready: true,
            freshEmpty: true,
            physicalEpoch,
            receiptStoreId,
            observedAt,
          });
          const readTargetRow = () =>
            db
              .prepare(
                'SELECT connection_generation AS generation, ready, physical_epoch AS physicalEpoch FROM nanohost_runtime_targets WHERE target_id = ?'
              )
              .get(placementGen1.runtimeTargetId);
          try {
            // 1. Stale/same-Epoch close with authoritativeGeneration=1 yields NO retirement and NO physical absence proof.
            const sameEpochClose = capture({
              kind: 'close',
              targetId: placementGen1.runtimeTargetId,
              closedGeneration: 0,
              authoritativeGeneration: 1,
              observedAt: '2026-10-20T00:01:00.000Z',
            });
            assert.equal(sameEpochClose.retirement, null);
            assert.equal(mutate(sameEpochClose).state, 'ready');
            assert.deepEqual(readTargetRow(), { generation: 1, ready: 1, physicalEpoch: oldEpoch });

            // 2. Allocating successor generation 2 requires retiring placementGen1; without applied receipt it stays held across reopen.
            const alloc2Raw = {
              kind: 'allocate',
              targetId: placementGen1.runtimeTargetId,
              identityId: 'id-w7',
              deploymentId: placementGen1.deploymentId,
              observedAt: '2026-10-20T00:02:00.000Z',
            };
            // Lose the H1 commit under the captured allocation, not the physical Epoch on reconnect.
            db.exec('SAVEPOINT before_retirement');
            write(() => beginNanoHostEpochRetirement(db, placementGen1));
            const alloc2Prepared = capture(alloc2Raw);
            db.exec('ROLLBACK TO before_retirement; RELEASE before_retirement');
            assert.deepEqual(alloc2Prepared.retirement, placementGen1);
            assert.equal(mutate(alloc2Prepared).state, 'unavailable');

            // 3. Cut after Native beginRetirement -> reopen -> pending retirement survives and target is not ready.
            write(() => beginNanoHostEpochRetirement(db, placementGen1));
            reopen();
            assert.deepEqual(readPendingNanoHostEpochRetirement(db), placementGen1);
            assert.equal(readNanoHostEpochInvalidation(db, intent1.requestId), null);
            assert.equal(readTargetRow().ready, 0);
            assert.throws(() => mutate(alloc2Prepared), /no applied Vault receipt/);

            // 4. Cut after staging Core fence intent (simulating lost Core ACK) -> reopen -> staged intent survives, allocation stays held.
            write(() => stageNanoHostEpochInvalidation(db, intent1));
            reopen();
            assert.deepEqual(readPendingNanoHostEpochRetirement(db), placementGen1);
            assert.deepEqual(readNanoHostEpochInvalidation(db, intent1.requestId), intent1);
            assert.throws(() => mutate(alloc2Prepared), /no applied Vault receipt/);

            // 5. Exact applied receipt settles Native invalidation -> reopen -> gen 2 allocation and readiness on distinct nextEpoch succeed.
            write(() => settleNanoHostEpochInvalidation(db, receipt1));
            assert.equal(readPendingNanoHostEpochRetirement(db), null);
            reopen();
            assert.equal(mutate(alloc2Prepared).state, 'ready');
            assert.equal(readTargetRow().generation, 2);
            const gen2ReadyRaw = makeReady(2, nextEpoch, '2026-10-20T00:02:01.000Z');
            assert.equal(mutate(capture(gen2ReadyRaw)).state, 'ready');
            assert.deepEqual(readTargetRow(), { generation: 2, ready: 1, physicalEpoch: nextEpoch });

            // 6. Further same-Epoch reconnect (stale close on gen 2) keeps the exact applied receipt findable across reopen.
            const furtherSameEpoch = capture({
              kind: 'close',
              targetId: placementGen1.runtimeTargetId,
              closedGeneration: 1,
              authoritativeGeneration: 2,
              observedAt: '2026-10-20T00:03:00.000Z',
            });
            assert.equal(furtherSameEpoch.retirement, null);
            assert.equal(mutate(furtherSameEpoch).state, 'ready');
            reopen();
            assert.deepEqual(readNanoHostEpochInvalidation(db, intent1.requestId), intent1);
          } finally {
            db.close();
          }
        })().catch((error) => {
          process.nextTick(() => {
            throw error;
          });
        });
        `,
        {
          eval: true,
          workerData: {
            databasePath,
            placementGen1,
            intent1,
            receipt1,
            oldEpoch,
            nextEpoch,
            receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
            sqlite: require.resolve('better-sqlite3'),
            fenceModule: new URL(
              '../../dist/storage/nanohost-epoch-invalidation-native.js',
              import.meta.url
            ).href,
          },
        }
      );
      try {
        await new Promise<void>((resolve, reject) => {
          worker.once('error', reject);
          worker.once('exit', (code) =>
            code === 0 ? resolve() : reject(new Error(`W7 epoch worker exited ${code}.`))
          );
        });
      } finally {
        await worker.terminate();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    [
      'discarded-candidate-after-predecessor',
      'S13 / P1 — discarded rotation candidate close cannot advance the retained Epoch watermark or successor coverage',
    ],
    [
      'skipped-allocation-before-predecessor',
      'S13 / P1 — exact ready predecessor close across skipped candidate allocation advances watermark to 1',
    ],
  ])('%s: %s', async (interleaving) => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-nanohost-discarded-candidate-'));
    const databasePath = join(root, 'state.sqlite');
    const sqlite = new Database(databasePath);
    try {
      migrate(drizzle(sqlite), {
        migrationsFolder: fileURLToPath(
          new URL('../../drizzle/extensions/nanohost/', import.meta.url)
        ),
      });
    } finally {
      sqlite.close();
    }
    const require = createRequire(import.meta.url);
    const worker = new Worker(
      `
      const assert = require('node:assert/strict');
      const { once } = require('node:events');
      const http2 = require('node:http2');
      const { workerData } = require('node:worker_threads');
      const Database = require(workerData.sqlite);
      (async () => {
        const {
          applyNanoHostRuntimeTargetMutation,
          beginNanoHostEpochRetirement,
          prepareNanoHostRuntimeTargetTransition,
          settleNanoHostEpochInvalidation,
          stageNanoHostEpochInvalidation,
        } = await import(workerData.fenceModule);
          const {CONTROL_RECEIPT_WRITERS}=await import(new URL('./receipt-table-writes.js',workerData.fenceModule));
        const { readNanoHostPhysicalEpochHistory, vaultEpochFenceOccurrence } = await import(
          workerData.relayModule
        );
        const {
          createNanoHostTransportSessionAuthority,
          readNanoHostPhysicalConnectionContext,
        } = await import(workerData.sessionModule);
        const { readAppliedNanoHostPhysicalEpochFence } = await import(workerData.recordsModule);
        const { sha256CanonicalJson } = await import(workerData.digestModule);
        const { storageRequestId } = await import(workerData.ownerModule);
        const { databasePath, interleaving, originEpoch, successorEpoch, receiptStoreId } =
          workerData;
        const targetId = 'target-overlap-' + interleaving;
        const deploymentId = 'dep-overlap-' + interleaving;
        const originSubject = {
          deploymentId,
          runtimeTargetId: targetId,
          physicalEpoch: originEpoch,
        };
        let db = new Database(databasePath, { fileMustExist: true });
        const observe = (read) => {
          const reader = new Database(databasePath, { fileMustExist: true, readonly: true });
          try {
            return read(reader);
          } finally {
            reader.close();
          }
        };
        const write = (fn) => db.transaction(fn).immediate();
        let occSeq = 0;
        const capture = (raw) =>
          observe((reader) =>
            prepareNanoHostRuntimeTargetTransition(reader, raw, 'overlap-occ-' + String(++occSeq))
          );
        const mutate = (prepared) =>
          write(() => applyNanoHostRuntimeTargetMutation(db, prepared, CONTROL_RECEIPT_WRITERS));
        const reopen = () => {
          db.close();
          db = new Database(databasePath, { fileMustExist: true });
        };
        const watermark = () =>
          observe((reader) => readNanoHostPhysicalEpochHistory(reader, originSubject))
            ?.closedUpToGeneration ?? null;
        const authority = createNanoHostTransportSessionAuthority();
        let tick = 0;
        const nextTimestamp = () =>
          '2026-12-13T00:00:' + String(++tick).padStart(2, '0') + '.000Z';
        let captureSession = null;
        const server = http2.createServer((request, response) => {
          const physical = readNanoHostPhysicalConnectionContext(request);
          assert.ok(physical, 'expected real native HTTP/2 session context');
          captureSession?.(physical);
          captureSession = null;
          response.end();
        });
        const clients = [];
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        const origin = 'http://127.0.0.1:' + String(address.port);
        const allocateAndAdmit = async (expectedGeneration, expectedRole) => {
          const allocation = mutate(
            capture({
              kind: 'allocate',
              targetId,
              identityId: targetId,
              deploymentId,
              observedAt: nextTimestamp(),
            })
          );
          assert.equal(allocation.state, 'ready');
          assert.equal(allocation.value.connectionGeneration, expectedGeneration);
          const captured = new Promise((resolve) => {
            captureSession = resolve;
          });
          const client = http2.connect(origin);
          clients.push(client);
          await once(client, 'connect');
          const req = client.request({ ':path': '/admit/' + String(expectedGeneration) });
          req.resume();
          req.end();
          const physical = await captured;
          await once(req, 'end');
          const admission = authority.admit({
            identityId: targetId,
            connectionGeneration: expectedGeneration,
            physicalConnection: physical,
            onClose: (result) => {
              if (!db.open) return;
              assert.equal(result.identityId, targetId);
              const closed = mutate(
                capture({
                  kind: 'close',
                  targetId,
                  closedGeneration: result.closedGeneration,
                  authoritativeGeneration: result.authoritativeGeneration,
                  observedAt: nextTimestamp(),
                })
              );
              assert.equal(closed.state, 'ready');
            },
          });
          assert.equal(admission.role, expectedRole);
          const connectionId = authority.connectionId(physical);
          assert.ok(connectionId);
          return { client, physical, connectionId };
        };
        const disconnect = async ({ client, physical }) => {
          const closed = new Promise((resolve) => {
            physical.prependOnceListener('close', resolve);
          });
          client.destroy();
          await closed;
          return await authority.closePhysicalConnection(physical);
        };
        const settleRetirement = (retiring) => {
          write(() => beginNanoHostEpochRetirement(db, retiring));
          const occ = vaultEpochFenceOccurrence(retiring);
          const targetPayload = {
            runtimeTargetId: retiring.runtimeTargetId,
            physicalEpoch: retiring.physicalEpoch,
            holderReceiptIds: [],
          };
          const fenceIntent = {
            ...occ,
            requestId: storageRequestId(occ),
            expectedGeneration: retiring.generation,
            inputDigest: sha256CanonicalJson(targetPayload),
            target: targetPayload,
          };
          const fenceReceipt = {
            intent: fenceIntent,
            disposition: 'applied',
            result: { fencedHolderReceiptIds: [] },
            receiptDigest: '2'.repeat(64),
          };
          write(() => stageNanoHostEpochInvalidation(db, fenceIntent));
          write(() => settleNanoHostEpochInvalidation(db, fenceReceipt));
        };
        try {
          const conn1 = await allocateAndAdmit(1, 'authoritative');
          const ready1 = mutate(
            capture({
              kind: 'ready',
              targetId,
              identityId: targetId,
              deploymentId,
              connectionGeneration: 1,
              predecessorFenced: true,
              ready: true,
              freshEmpty: true,
              physicalEpoch: originEpoch,
              receiptStoreId,
              observedAt: nextTimestamp(),
            })
          );
          assert.equal(ready1.state, 'ready');
          assert.equal(ready1.value.ready, true);
          assert.equal(watermark(), 0);

          const conn2 = await allocateAndAdmit(2, 'candidate');
          assert.equal(watermark(), 0);

          if (interleaving === 'discarded-candidate-after-predecessor') {
            authority.discardPendingSuccessor(targetId);
            const conn3 = await allocateAndAdmit(3, 'candidate');
            assert.equal(watermark(), 0);

            const close1 = await disconnect(conn1);
            assert.deepEqual(close1, {
              identityId: targetId,
              closedGeneration: 1,
              connectionId: conn1.connectionId,
              originalOccurrenceKey: 'session-close:' + targetId + ':1:' + conn1.connectionId,
              authoritativeGeneration: 3,
            });
            assert.equal(watermark(), 1);
            assert.equal(authority.mayCarryWork(conn3.physical), true);

            const close2 = await disconnect(conn2);
            assert.deepEqual(close2, {
              identityId: targetId,
              closedGeneration: 2,
              connectionId: conn2.connectionId,
              originalOccurrenceKey: 'session-close:' + targetId + ':2:' + conn2.connectionId,
              authoritativeGeneration: 3,
            });
            assert.equal(watermark(), 1);
          } else {
            const close2 = await disconnect(conn2);
            assert.deepEqual(close2, {
              identityId: targetId,
              closedGeneration: 2,
              connectionId: conn2.connectionId,
              originalOccurrenceKey: 'session-close:' + targetId + ':2:' + conn2.connectionId,
              authoritativeGeneration: 1,
            });
            assert.equal(watermark(), 0);

            const conn3 = await allocateAndAdmit(3, 'candidate');
            assert.equal(watermark(), 0);

            const close1 = await disconnect(conn1);
            assert.deepEqual(close1, {
              identityId: targetId,
              closedGeneration: 1,
              connectionId: conn1.connectionId,
              originalOccurrenceKey: 'session-close:' + targetId + ':1:' + conn1.connectionId,
              authoritativeGeneration: 3,
            });
            assert.equal(watermark(), 1);
            assert.equal(authority.mayCarryWork(conn3.physical), true);
          }

          const ready3Prepared = capture({
            kind: 'ready',
            targetId,
            identityId: targetId,
            deploymentId,
            connectionGeneration: 3,
            predecessorFenced: true,
            ready: true,
            freshEmpty: true,
            physicalEpoch: successorEpoch,
            receiptStoreId,
            observedAt: nextTimestamp(),
          });
          assert.deepEqual(ready3Prepared.retirement, {
            ...originSubject,
            generation: '3',
          });
          settleRetirement(ready3Prepared.retirement);
          const ready3 = mutate(ready3Prepared);
          assert.equal(ready3.state, 'ready');
          assert.equal(ready3.value.ready, true);

          reopen();
          const expectedProof = sha256CanonicalJson({
            original: { ...originSubject, generation: '1' },
            placement: {
              deploymentId,
              runtimeTargetId: targetId,
              physicalEpoch: successorEpoch,
            },
            connectionGeneration: 3,
            receiptStoreId,
          });
          const history = observe((reader) =>
            readNanoHostPhysicalEpochHistory(reader, originSubject)
          );
          assert.deepEqual(history, {
            closedUpToGeneration: 1,
            fencedByEpoch: successorEpoch,
            fenceProofRef: expectedProof,
          });
          const appliedGen1 = observe((reader) =>
            readAppliedNanoHostPhysicalEpochFence(
              { ...originSubject, minimumGeneration: 1 },
              null,
              reader
            )
          );
          assert.deepEqual(appliedGen1, {
            receipt: { receiptDigest: 'sha256:' + expectedProof },
            coveredGeneration: 1,
            fencedByEpoch: successorEpoch,
          });
          const appliedGen2 = observe((reader) =>
            readAppliedNanoHostPhysicalEpochFence(
              { ...originSubject, minimumGeneration: 2 },
              null,
              reader
            )
          );
          assert.equal(appliedGen2, null);
        } finally {
          for (const client of clients) {
            if (!client.destroyed) client.destroy();
          }
          await new Promise((resolve) => server.close(() => resolve()));
          db.close();
        }
      })().catch((error) => {
        process.nextTick(() => {
          throw error;
        });
      });
      `,
      {
        eval: true,
        workerData: {
          databasePath,
          interleaving,
          originEpoch: EPOCH_B,
          successorEpoch: EPOCH_E,
          receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
          sqlite: require.resolve('better-sqlite3'),
          fenceModule: new URL(
            '../../dist/storage/nanohost-epoch-invalidation-native.js',
            import.meta.url
          ).href,
          relayModule: new URL('../../dist/storage/nanohost-epoch-invalidation.js', import.meta.url)
            .href,
          sessionModule: new URL('../../dist/auth/nanohost-transport-session.js', import.meta.url)
            .href,
          recordsModule: new URL('../../dist/storage/command-request-records.js', import.meta.url)
            .href,
          digestModule: import.meta.resolve('@openkit/protocol/digest'),
          ownerModule: new URL('../../dist/storage/storage-owner.js', import.meta.url).href,
        },
      }
    );
    try {
      await new Promise<void>((resolve, reject) => {
        worker.once('error', reject);
        worker.once('exit', (code) =>
          code === 0 ? resolve() : reject(new Error(`Overlap epoch worker exited ${code}.`))
        );
      });
    } finally {
      await worker.terminate();
    }
  });
});

// TARGET-FREEZE-1211 D1/H1: Core restart detaches the transport without retiring an Online Host.
function seedReadySandbox(
  path: string,
  epoch: string,
  fixture?: { id: string; binding: string; integration: string }
) {
  const id = fixture?.id ?? allocateEntityId('sbxi');
  const native = new Database(path, { fileMustExist: true });
  try {
    expect(
      native
        .prepare(`INSERT INTO sandbox_runtime_records (
    sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
    sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest, environment_class,
    max_open_sessions, max_harnesses, max_active_turns, lifecycle_state, health_state,
    drain_state, cleanup_state, created_at, updated_at, idle_expires_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, 'shared-worker',
    2, 2, 1, 'open', 'ready', 'accepting', 'clean', ?, ?, ?)`)
        .run(
          id,
          nanoHostTarget.targetId,
          epoch,
          fixture?.binding ?? `binding-${id}`,
          fixture?.integration ?? `integration-${id}`,
          'd'.repeat(64),
          `sha256:${'c'.repeat(64)}`,
          nanoHostReady.observedAt,
          nanoHostReady.observedAt,
          '2026-11-21T00:05:00.000Z'
        ).changes
    ).toBe(1);
  } finally {
    native.close();
  }
  return id;
}

function observeRestart(path: string, epoch: string, id: string) {
  const read = () => {
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      return {
        host: db
          .prepare(
            'SELECT physical_epoch,lifecycle_state,ready,reattach_pending FROM nanohost_runtime_targets WHERE target_id=?'
          )
          .get(nanoHostTarget.targetId),
        sandbox: db
          .prepare('SELECT * FROM sandbox_runtime_records WHERE sandbox_runtime_id=?')
          .get(id),
      };
    } finally {
      db.close();
    }
  };
  const before = read();
  const online = { physical_epoch: epoch, lifecycle_state: 'Online' };
  expect(before.host).toMatchObject({ ...online, ready: 1 });
  expect(before.sandbox).toMatchObject({
    lifecycle_state: 'open',
    origin_physical_epoch: epoch,
    runtime_target_id: nanoHostTarget.targetId,
  });
  return () =>
    expect(read()).toEqual({
      host: { ...online, ready: 0, reattach_pending: 1 },
      sandbox: before.sandbox,
    });
}

describe('NanoHost owner worker epoch invalidation', () => {
  it('keeps the Online Host and Sandbox without a fence receipt on Core-only restart', async () => {
    const f = await nanoHostWorkerFixture();
    const core = openCoreReadDb(f.root);
    try {
      const kernel = f.writer.nanoHostEpochKernel(core);
      const deploymentId = readDataRootLayoutMarker(f.root).deploymentId;
      const allocation = await prepareNanoHostTarget(f.owner, { ...nanoHostTarget, deploymentId });
      await expect(f.owner.transitionRuntimeTarget(kernel, allocation)).resolves.toMatchObject({
        state: 'ready',
        value: { connectionGeneration: 1, ready: false },
      });
      const readiness = await prepareNanoHostTarget(f.owner, { ...nanoHostReady, deploymentId });
      await expect(f.owner.transitionRuntimeTarget(kernel, readiness)).resolves.toMatchObject({
        state: 'ready',
        value: { connectionGeneration: 1, ready: true },
      });

      const placement = { ...nanoHostPlacement, deploymentId };
      await expect(kernel.reserveHolderIntent(placement)).resolves.toEqual(nanoHostKernelHeld);

      const id = seedReadySandbox(f.path, nanoHostReady.physicalEpoch);
      const assertUnchanged = observeRestart(f.path, nanoHostReady.physicalEpoch, id);
      const restart = await prepareNanoHostTarget(f.owner, {
        kind: 'restart',
        observedAt: '2026-11-21T00:00:01.000Z',
      });
      expect(restart.retirement).toBeNull();
      const reserveHolderIntent = vi.fn(kernel.reserveHolderIntent);
      const checked = { ...kernel, reserveHolderIntent };
      const closed = await f.owner.transitionRuntimeTarget(checked, restart);
      expect(closed).toMatchObject({ state: 'ready', value: { ready: false } });
      assertUnchanged();
      await expect(f.owner.transitionRuntimeTarget(checked, restart)).resolves.toEqual(closed);
      assertUnchanged();
      expect(reserveHolderIntent).not.toHaveBeenCalled();
      const requestId = storageRequestId(vaultEpochFenceOccurrence(placement));
      expect(await f.owner.readEpochInvalidation(requestId)).toEqual({
        state: 'ready',
        value: null,
      });
      await f.writer.closeServerOwner(f.root, 'nanohost');
      expect(
        core.sqlite
          .prepare(
            "SELECT count(*) FROM idempotency_requests WHERE command_name='fence-vault-epoch'"
          )
          .pluck()
          .get()
      ).toBe(0);
    } finally {
      core.sqlite.close();
    }
  });

  it.each([
    'same Epoch',
    'new Epoch',
    'foreign holder',
    'covered pending',
    'covered active',
    'overlap',
  ] as const)(
    'applies the real restart twice (%s)',
    async (cut) => {
      const f = await nanoHostWorkerFixture();
      const core = openCoreReadDb(f.root);
      try {
        const kernel = f.writer.nanoHostEpochKernel(core);
        const deploymentId = readDataRootLayoutMarker(f.root).deploymentId;
        const target = { ...nanoHostTarget, deploymentId };
        const first = { ...nanoHostReady, deploymentId };
        const second = {
          ...first,
          observedAt: '2026-11-21T00:05:02.000Z',
          connectionGeneration: 2,
          physicalEpoch:
            cut === 'new Epoch'
              ? 'hepoch_019af584-0001-7abc-8123-456789abcdef'
              : first.physicalEpoch,
        };
        let owner = f.owner;
        const transition = async (input: ControlRuntimeTargetInput) =>
          owner.transitionRuntimeTarget(kernel, await prepareNanoHostTarget(owner, input));
        const restart = async (epoch: string, sandboxId: string, observedAt: string) => {
          const assertUnchanged = observeRestart(f.path, epoch, sandboxId);
          await f.writer.closeServerOwner(f.root, 'nanohost');
          const reopened = await f.writer.bindNanoHostOwner(f.root, nanoHostReaders, f.serving);
          if (reopened.state !== 'ready') throw new Error('Expected the reopened Native owner.');
          owner = reopened.value;
          const prepared = await prepareNanoHostTarget(owner, { kind: 'restart', observedAt });
          expect(prepared.retirement).toBeNull();
          const result = await owner.transitionRuntimeTarget(kernel, prepared);
          assertUnchanged();
          return result;
        };
        const snapshots = () =>
          core.sqlite
            .prepare(`SELECT request_key, response_json FROM idempotency_requests
          WHERE command_name='fence-vault-epoch' ORDER BY request_key`)
            .all();
        const original = { ...nanoHostPlacement, deploymentId };
        const originalHolder = allocateEntityId('vault');
        const writerAt = (
          holder: string,
          state: 'pending' | 'active' | 'fenced',
          generation: string
        ) =>
          JSON.stringify({
            schemaVersion: 1,
            mode: 'gateway',
            generation: 1,
            holder,
            state,
            placement: { ...original, generation },
          });
        const fixtureCore = <T>(apply: (db: ReturnType<typeof openCoreDb>) => T): T => {
          const writable = openCoreDb(f.root);
          try {
            return writable.sqlite.transaction(() => apply(writable)).immediate();
          } finally {
            writable.sqlite.close();
          }
        };
        const insertWriter = (id: string, json: string) =>
          fixtureCore(
            (db) =>
              db.sqlite
                .prepare(`INSERT INTO vault_references
            (reference_id, owner_scope, display_name, secret_kind, backend_kind, status, current_version, created_at, updated_at, credential_writer_json)
            VALUES (?, 'server', 'Epoch fixture holder', 'provider-api-key', 'encrypted-file', 'active', 1, ?, ?, ?)`)
                .run(id, first.observedAt, first.observedAt, json).changes
          );
        expect(
          insertWriter(originalHolder, writerAt('held-by-original-fence', 'pending', '1'))
        ).toBe(1);
        await expect(transition(target)).resolves.toMatchObject({ state: 'ready' });
        await expect(transition(first)).resolves.toMatchObject({
          state: 'ready',
          value: { ready: true },
        });
        const originalId = seedReadySandbox(f.path, first.physicalEpoch);
        await expect(
          restart(first.physicalEpoch, originalId, first.observedAt)
        ).resolves.toMatchObject({ state: 'ready', value: { ready: false } });
        const retained = snapshots();
        expect(retained).toHaveLength(0);
        expect(vaultEpochMayAuthorizeWriter(core, original)).toBe(false);
        expect(vaultEpochMayAuthorizeWriter(core, { ...original, generation: '2' })).toBe(false);
        if (cut === 'new Epoch') {
          // Retire the first Epoch by a real H1 trigger before admitting the replacement.
          await expect(
            transition({
              kind: 'lease-expired',
              targetId: target.targetId,
              observedAt: '2026-11-21T00:05:00.000Z',
            })
          ).resolves.toMatchObject({
            state: 'ready',
            value: { ready: false, physicalEpoch: null, connectionGeneration: 1 },
          });
        }
        await expect(
          transition({ ...target, observedAt: '2026-11-21T00:05:01.000Z' })
        ).resolves.toMatchObject({
          state: 'ready',
          value: { connectionGeneration: 2 },
        });
        const attached = { freshEmpty: false, liveSandboxes: [originalId], liveMounts: [] };
        await expect(
          transition(cut === 'new Epoch' ? second : { ...second, ...attached })
        ).resolves.toMatchObject({
          state: 'ready',
          value: { ready: true },
        });
        if (cut === 'foreign holder') {
          // An already-fenced row on another generation still belongs to the census.
          expect(
            insertWriter(
              allocateEntityId('vault'),
              writerAt('fixture-uncovered-holder', 'fenced', '7')
            )
          ).toBe(1);
        } else if (cut === 'covered pending' || cut === 'covered active') {
          const state = cut === 'covered pending' ? 'pending' : 'active';
          expect(
            fixtureCore(
              (db) =>
                db.sqlite
                  .prepare(
                    'UPDATE vault_references SET credential_writer_json=? WHERE reference_id=?'
                  )
                  .run(writerAt('held-by-original-fence', state, '1'), originalHolder).changes
            )
          ).toBe(1);
        } else if (cut === 'overlap') {
          const occurrence = vaultEpochFenceOccurrence({ ...original, generation: '2' });
          const subject = {
            runtimeTargetId: original.runtimeTargetId,
            physicalEpoch: original.physicalEpoch,
            holderReceiptIds: [],
          };
          const intent = {
            ...occurrence,
            requestId: storageRequestId(occurrence),
            expectedGeneration: '2',
            target: subject,
            inputDigest: sha256CanonicalJson(subject),
          };
          fixtureCore((db) => {
            db.sqlite
              .prepare(`INSERT INTO idempotency_requests
              (schema_version, request_key, command_name, request_id, scope_json, input_hash,
               response_kind, response_id, response_json, created_at, expires_at)
              VALUES (1, ?, 'fence-vault-epoch', ?, '{"coreId":"server"}', ?, 'storage-receipt', ?, ?, ?, NULL)`)
              .run(
                intent.requestId,
                intent.requestId,
                intent.inputDigest,
                original.runtimeTargetId,
                JSON.stringify({ state: 'reserved', intent }),
                first.observedAt
              );
            expect(readNanoHostEpochFenceRecord(db, intent.requestId)).toEqual({
              state: 'reserved',
              intent,
            });
          });
        }
        const beforeClose = snapshots();
        expect(beforeClose).toHaveLength(cut === 'new Epoch' || cut === 'overlap' ? 1 : 0);
        const currentId =
          cut === 'new Epoch' ? seedReadySandbox(f.path, second.physicalEpoch) : originalId;
        const closed = await restart(second.physicalEpoch, currentId, second.observedAt);
        expect(closed).toMatchObject({
          state: 'ready',
          value: { ready: false, connectionGeneration: 2 },
        });
        await expect(owner.readRuntimeTarget(target.targetId)).resolves.toMatchObject({
          state: 'ready',
          value: { ready: false, connectionGeneration: 2 },
        });
        expect(snapshots()).toEqual(beforeClose);
        await expect(
          transition({ ...target, observedAt: second.observedAt })
        ).resolves.toMatchObject({
          state: 'ready',
          value: { connectionGeneration: 3 },
        });
        await expect(
          transition({
            ...second,
            ...attached,
            liveSandboxes: [currentId],
            connectionGeneration: 3,
          })
        ).resolves.toMatchObject({
          state: 'ready',
          value: { ready: true },
        });
        expect(vaultEpochMayAuthorizeWriter(core, { ...original, generation: '3' })).toBe(false);
      } finally {
        core.sqlite.close();
      }
    },
    90_000
  );

  it('holds a live epoch until exact applied coverage and rejects retired storage and target generations', async () => {
    const f = await nanoHostWorkerFixture();
    const firstAllocation = await prepareNanoHostTarget(f.owner, nanoHostTarget);
    const postMessage = Worker.prototype.postMessage;
    const posted = vi.spyOn(Worker.prototype, 'postMessage');
    let first: Awaited<ReturnType<typeof f.owner.transitionRuntimeTarget>>;
    try {
      // A valid wire tuple with a different acknowledged OPEN id cannot mutate this file.
      posted.mockImplementationOnce(function (this: NativeWorker, frame: unknown) {
        if (!isCoreWriteWireCommandEnvelope(frame)) throw new Error('Missing write envelope');
        const message = postedCommand(frame);
        if (message?.operation !== 'nanohost-owner')
          throw new Error('Expected a real NanoHost owner request.');
        return postMessage.call(this, {
          ...frame,
          command: { ...message, openingRequestId: message.openingRequestId + 1 },
        });
      });
      await expect(
        f.owner.transitionRuntimeTarget(nanoHostUnknownKernel, firstAllocation)
      ).resolves.toEqual(nanoHostHeld);
      first = await f.owner.transitionRuntimeTarget(nanoHostUnknownKernel, firstAllocation);
      expect(first).toMatchObject({
        state: 'ready',
        value: { connectionGeneration: 1, ready: false },
      });
      expect(postedCommand(posted.mock.calls.at(-1)?.[0])).toMatchObject({
        operation: 'nanohost-owner',
        mutation: { kind: 'runtime-target', input: firstAllocation },
      });
      posted.mockClear();
      await expect(
        f.owner.transitionRuntimeTarget(nanoHostUnknownKernel, firstAllocation)
      ).resolves.toEqual(first);
      await expect(
        f.owner.transitionRuntimeTarget(nanoHostUnknownKernel, {
          ...firstAllocation,
          input: { ...nanoHostTarget, observedAt: '2026-11-21T00:00:01.000Z' },
        })
      ).resolves.toEqual(nanoHostHeld);
      expect(posted.mock.calls.filter(([frame]) => isCoreWriteWireCommandEnvelope(frame))).toEqual(
        []
      );
    } finally {
      posted.mockRestore();
    }
    const firstReady = await prepareNanoHostTarget(f.owner, nanoHostReady);
    await expect(
      f.owner.transitionRuntimeTarget(nanoHostUnknownKernel, firstReady)
    ).resolves.toMatchObject({
      state: 'ready',
      value: { ready: true, physicalEpoch: nanoHostPlacement.physicalEpoch },
    });
    const readinessBeforeRetirement = await prepareNanoHostTarget(f.owner, nanoHostReady);

    const expiry = await prepareNanoHostTarget(f.owner, {
      kind: 'lease-expired',
      observedAt: '2026-11-21T00:05:00.000Z',
      targetId: nanoHostTarget.targetId,
    });
    expect(expiry.retirement).toEqual(nanoHostPlacement);
    await expect(
      f.owner.transitionRuntimeTarget(nanoHostUnknownKernel, expiry)
    ).resolves.toMatchObject({
      state: 'ready',
      value: { connectionGeneration: 1, ready: false, physicalEpoch: null },
    });
    const successor = await prepareNanoHostTarget(f.owner, {
      ...nanoHostTarget,
      observedAt: '2026-11-21T00:05:01.000Z',
    });
    expect(successor.retirement).toEqual(nanoHostPlacement);
    let applied = false;
    const kernel: NanoHostRuntimeTargetEpochKernel = {
      ...nanoHostUnknownKernel,
      async reserveHolderIntent(input) {
        expect(input).toEqual(nanoHostPlacement);
        await expect(f.owner.readPendingEpochRetirement()).resolves.toEqual({
          state: 'ready',
          value: nanoHostPlacement,
        });
        return { state: 'ready', value: nanoHostIntent };
      },
      async inspectNanoHostEpochFence(input) {
        expect(input).toEqual(nanoHostIntent);
        return {
          state: 'ready',
          value: applied ? { state: 'settled', receipt: nanoHostReceipt } : { state: 'unknown' },
        };
      },
    };
    await expect(f.owner.transitionRuntimeTarget(kernel, successor)).resolves.toEqual(
      nanoHostKernelHeld
    );
    await expect(f.owner.readEpochInvalidation(nanoHostIntent.requestId)).resolves.toEqual({
      state: 'ready',
      value: nanoHostIntent,
    });
    const partialReceipt = storageReceipt(nanoHostIntent, {
      disposition: 'applied',
      result: { fencedHolderReceiptIds: ['holder-a'] },
    });
    await expect(f.owner.settleEpochInvalidation(partialReceipt)).resolves.toEqual(nanoHostHeld);
    await expect(f.owner.transitionRuntimeTarget(kernel, successor)).resolves.toEqual(
      nanoHostKernelHeld
    );
    applied = true;
    const successorResult = await f.owner.transitionRuntimeTarget(kernel, successor);
    expect(successorResult).toMatchObject({
      state: 'ready',
      value: { connectionGeneration: 2, ready: false },
    });
    await expect(
      f.owner.settleEpochInvalidation({
        ...nanoHostReceipt,
        receiptDigest: 'divergent-receipt',
      })
    ).resolves.toEqual(nanoHostHeld);
    await expect(f.owner.readPendingEpochRetirement()).resolves.toEqual({
      state: 'ready',
      value: null,
    });
    await expect(
      f.owner.transitionRuntimeTarget(kernel, readinessBeforeRetirement)
    ).resolves.toEqual(nanoHostHeld);
    await expect(f.owner.prepareRuntimeTarget(nanoHostReady, crypto.randomUUID())).resolves.toEqual(
      nanoHostHeld
    );
    await expect(f.owner.beginEpochRetirement(nanoHostPlacement)).resolves.toEqual(nanoHostHeld);

    const closing = f.writer.closeServerOwner(f.root, 'nanohost');
    expect(await f.owner.readRuntimeTarget(nanoHostTarget.targetId)).toEqual(nanoHostHeld);
    await expect(f.owner.transitionRuntimeTarget(kernel, successor)).resolves.toEqual(nanoHostHeld);
    await closing;
    const reopened = await f.writer.bindNanoHostOwner(f.root, nanoHostReaders, f.serving);
    if (reopened.state !== 'ready')
      throw new Error('Expected the retained NanoHost owner to reopen.');
    expect(await f.owner.readRuntimeTarget(nanoHostTarget.targetId)).toEqual(nanoHostHeld);
    await expect(f.owner.transitionRuntimeTarget(kernel, successor)).resolves.toEqual(nanoHostHeld);
    expect(await reopened.value.readRuntimeTarget(nanoHostTarget.targetId)).toMatchObject({
      state: 'ready',
      value: { connectionGeneration: 2, ready: false },
    });
    await expect(
      reopened.value.transitionRuntimeTarget(nanoHostUnknownKernel, successor)
    ).resolves.toEqual(successorResult);

    const successorReady = await prepareNanoHostTarget(reopened.value, {
      ...nanoHostReady,
      observedAt: '2026-11-21T00:05:02.000Z',
      connectionGeneration: 2,
      physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
    });
    await expect(
      reopened.value.transitionRuntimeTarget(kernel, successorReady)
    ).resolves.toMatchObject({ state: 'ready', value: { connectionGeneration: 2, ready: true } });
    const coreReader = new Database(f.corePath, { readonly: true, fileMustExist: true });
    try {
      const table = coreReader
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?")
        .pluck()
        .get('nanohost_runtime_targets');
      if (table !== undefined) {
        expect(
          coreReader.prepare('SELECT COUNT(*) FROM "nanohost_runtime_targets"').pluck().get()
        ).toBe(0);
      }
    } finally {
      coreReader.close();
    }
  });

  it('holds a successor when the original local settlement commits but loses its ACK', async () => {
    const workers = trackPostedWorkers();
    const f = await nanoHostWorkerFixture();
    const allocation = await prepareNanoHostTarget(f.owner, nanoHostTarget);
    await f.owner.transitionRuntimeTarget(nanoHostUnknownKernel, allocation);
    const ready = await prepareNanoHostTarget(f.owner, nanoHostReady);
    await f.owner.transitionRuntimeTarget(nanoHostUnknownKernel, ready);
    const successor = await prepareNanoHostTarget(f.owner, nanoHostTarget);
    await expect(f.owner.beginEpochRetirement(nanoHostPlacement)).resolves.toEqual(nanoHostAck);
    await expect(f.owner.stageEpochInvalidation(nanoHostIntent)).resolves.toEqual(nanoHostAck);

    const seams = getCoreWriteTestSeams();
    const pause = seams.pauseWorkerAt('after-commit-before-reply', {
      databaseKey: f.database,
      operation: 'nanohost-owner',
    });
    onTestFinished(() => pause.disarm());
    const settlement = f.owner.settleEpochInvalidation(nanoHostReceipt);
    try {
      const paused = await pause.reached;
      await expect(f.owner.readRuntimeTarget(nanoHostTarget.targetId)).resolves.toMatchObject({
        state: 'ready',
        value: { ready: false, connectionGeneration: 1 },
      });
      const read = new Database(f.path, { readonly: true, fileMustExist: true });
      try {
        const row = read
          .prepare(
            'SELECT connection_generation, vault_epoch_fence_json FROM nanohost_runtime_targets'
          )
          .get() as { connection_generation: number; vault_epoch_fence_json: string };
        expect(row.connection_generation).toBe(1);
        expect(JSON.parse(row.vault_epoch_fence_json).receipt).toEqual(nanoHostReceipt);
      } finally {
        read.close();
      }
      await workers.workerFor(paused.databaseKey, paused.commandId).terminate();
      await seams.awaitWorkerExit(paused.hostIncarnation);
    } finally {
      pause.release();
      pause.disarm();
      workers.restore();
    }
    await expect(settlement).resolves.toEqual(nanoHostHeld);
    await expect(f.owner.readEpochInvalidation(nanoHostIntent.requestId)).resolves.toEqual({
      state: 'ready',
      value: nanoHostIntent,
    });
    await expect(
      f.owner.transitionRuntimeTarget(nanoHostUnknownKernel, successor)
    ).resolves.toEqual(nanoHostHeld);
    await expect(
      f.writer.bindNanoHostOwner(f.root, nanoHostReaders, f.serving)
    ).resolves.toMatchObject({ state: 'ready' });
    await vi.waitFor(async () => expect(await f.writer.checkpoint(f.coreKey)).toBeDefined(), {
      timeout: 5000,
    });
  });
});
