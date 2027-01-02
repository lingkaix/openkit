import { HostDesiredObjectSchema, type HostSandboxObjectSpec } from '@openkit/worker-protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import type { AbsoluteMonotonicDeadline, MonotonicMs } from '../storage/core-write-time.js';
import { NanoHostEffectNotEnqueuedError } from './nanohost-effect-identity.js';

const mutateMock = vi.fn();
const readObjectMock = vi.fn();
const clockHook = vi.hoisted(() => ({ offsetMs: 0 }));

vi.mock('../storage/core-write-time.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../storage/core-write-time.js')>();
  return {
    ...actual,
    nowMonotonicMs: () => (actual.nowMonotonicMs() + clockHook.offsetMs) as MonotonicMs,
    deadlineFromTimeoutMs: (timeoutMs: number, nowMs?: MonotonicMs) =>
      actual.deadlineFromTimeoutMs(
        timeoutMs,
        nowMs ?? ((actual.nowMonotonicMs() + clockHook.offsetMs) as MonotonicMs)
      ),
    remainingTimeMs: (deadline: AbsoluteMonotonicDeadline, nowMs?: MonotonicMs) =>
      actual.remainingTimeMs(
        deadline,
        nowMs ?? ((actual.nowMonotonicMs() + clockHook.offsetMs) as MonotonicMs)
      ),
  };
});

vi.mock('./nanohost-desired-objects-storage-ops.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./nanohost-desired-objects-storage-ops.js')>();
  return {
    ...actual,
    mutateNanoHostDesiredObjectsOffMain: (...args: unknown[]) => mutateMock(...args),
    readNanoHostDesiredObjectOffMain: (...args: unknown[]) => readObjectMock(...args),
  };
});

import {
  createNanoHostObjectExchange,
  NanoHostObjectExchangeError,
} from './nanohost-object-exchange.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const HEX_OBJ_ID = '1'.repeat(64);
const PHYSICAL_EPOCH = 'hepoch_01960000-0000-7000-8000-000000000001';

function makeExchange(leaseEpoch = PHYSICAL_EPOCH) {
  const readiness = {
    targetId: 'nh_target_1',
    identityId: 'nh_target_1',
    deploymentId: 'dep_01960000-0000-7000-8000-000000000001',
    connectionGeneration: 1,
    connectionId: 'conn_1',
    physicalEpoch: leaseEpoch,
    receiptStoreId: 'store_1',
  };
  const leaseLoss = new AbortController();
  return createNanoHostObjectExchange({
    now: () => '2026-12-25T16:00:00.000Z',
    requireExchangeReadiness: () => readiness,
    readCurrentReadiness: () => readiness,
    readHostLease: () => ({ physicalEpoch: leaseEpoch, loss: leaseLoss.signal }),
    readFallbackTargetId: () => readiness.targetId,
    readNativeStorage: () => undefined,
    readCoreDb: () => ({ dataRoot: '/tmp/unused-unknown-commit-test' }),
    onReport: () => {},
    readSettledPreparedImage: async () => null,
    settlePreparedImage: async () => {},
  });
}

function makeSandboxSpec(): HostSandboxObjectSpec {
  const incarnationId = 'sbxi_01960000-0000-7000-8000-000000000001';
  const attemptId = 'exatt_01960000-0000-7000-8000-000000000001';
  const storageRef = 'wst_01960000-0000-7000-8000-000000000001';
  return {
    incarnationId,
    sandboxId: incarnationId,
    attemptId,
    leaseId: 'lease_1',
    packageSnapshotId: 'pkg_1',
    backendSessionId: incarnationId,
    originPhysicalEpoch: PHYSICAL_EPOCH,
    createRequestId: 'req_create_1',
    deleteRequestId: 'req_delete_1',
    imageDigest: DIGEST,
    sandboxBindingRef: 'bind_1',
    sandboxIntegrationBindingRef: 'ibind_1',
    policyIntent: {},
    storage: {
      attachmentGeneration: 1,
      layoutDigest: DIGEST,
      scopeDigest: DIGEST,
      storageRef,
      targets: [{ target: '/workspace', volumeRef: 'wsv_1' }],
    },
    createInput: { kind: 'sandbox-create' },
  };
}

beforeEach(() => {
  mutateMock.mockReset();
  readObjectMock.mockReset();
  clockHook.offsetMs = 0;
});

describe('NanoHost desired-object admission commit-certainty (S-2, A-FLT-26)', () => {
  it('reads a retained export but refuses an oversized live path before delivery or mutation', async () => {
    const exchange = makeExchange();
    const directories = Array(6).fill('界'.repeat(80)).join('/');
    const object = HostDesiredObjectSchema.parse({
      id: HEX_OBJ_ID,
      kind: 'transfer',
      want: 'run',
      spec: {
        operation: 'export',
        incarnationId: 'sbxi_01960000-0000-7000-8000-000000000001',
        sandboxId: 'sbxi_01960000-0000-7000-8000-000000000001',
        slot: 'turn-output',
        relativePath: `launch-1/outputs/${directories}/report.md`,
        presence: 'optional',
        purpose: 'artifact-submission',
        maxByteLength: 1024,
      },
    });
    if (object.kind !== 'transfer') throw new Error('Expected a transfer.');
    const beforeDelivery = vi.fn();
    await expect(
      exchange.admitTransferObject({
        operation: 'file.export',
        objectId: object.id,
        spec: object.spec,
        beforeDelivery,
      })
    ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
    expect(beforeDelivery).not.toHaveBeenCalled();
    await expect(exchange.upsertDesiredObject('nh_target_1', object)).rejects.toMatchObject({
      status: 409,
      code: 'nanohost_object_protocol_fault',
    });
    expect(mutateMock).not.toHaveBeenCalled();
  });

  it('admitSandboxObject does not return NanoHostEffectNotEnqueuedError when storage commit is unknown', async () => {
    const exchange = makeExchange();
    mutateMock.mockRejectedValueOnce(new ControlStoreWorkerError('busy', 'unknown'));

    let caught: unknown;
    try {
      await exchange.admitSandboxObject({
        targetId: 'nh_target_1',
        spec: makeSandboxSpec(),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(NanoHostObjectExchangeError);
    expect(caught).not.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
    expect((caught as NanoHostObjectExchangeError).status).toBe(503);

    // Control: definite not-committed failure still yields NanoHostEffectNotEnqueuedError.
    const abort = new AbortController();
    mutateMock.mockImplementationOnce(async () => {
      abort.abort();
      throw new ControlStoreWorkerError('busy', 'not-committed');
    });
    await expect(
      exchange.admitSandboxObject({
        targetId: 'nh_target_1',
        spec: makeSandboxSpec(),
        signal: abort.signal,
      })
    ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
  });

  it('admitImageObject keeps unknown-commit and post-commit read failures distinct from not-enqueued', async () => {
    const exchange = makeExchange();
    mutateMock.mockRejectedValueOnce(new ControlStoreWorkerError('commit-unknown', 'unknown'));

    let caughtUnknown: unknown;
    try {
      await exchange.admitImageObject({
        targetId: 'nh_target_1',
        objectId: HEX_OBJ_ID,
        operation: 'image.acquire',
        spec: { operation: 'acquire', imageReference: 'openkit/codex:latest' },
      });
    } catch (error) {
      caughtUnknown = error;
    }
    expect(caughtUnknown).toBeInstanceOf(NanoHostObjectExchangeError);
    expect(caughtUnknown).not.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
    expect((caughtUnknown as NanoHostObjectExchangeError).status).toBe(503);

    // Post-commit read failure after upsert succeeded must NEVER claim not-enqueued.
    mutateMock.mockResolvedValueOnce({ kind: 'upsert', revision: 7 });
    readObjectMock.mockRejectedValueOnce(
      new ControlStoreWorkerError('unavailable', 'not-committed')
    );
    let caughtPostRead: unknown;
    try {
      await exchange.admitImageObject({
        targetId: 'nh_target_1',
        objectId: HEX_OBJ_ID,
        operation: 'image.acquire',
        spec: { operation: 'acquire', imageReference: 'openkit/codex:latest' },
      });
    } catch (error) {
      caughtPostRead = error;
    }
    expect(caughtPostRead).toBeInstanceOf(NanoHostObjectExchangeError);
    expect(caughtPostRead).not.toBeInstanceOf(NanoHostEffectNotEnqueuedError);

    // Control: definite pre-commit failure still returns NanoHostEffectNotEnqueuedError.
    const abort = new AbortController();
    mutateMock.mockImplementationOnce(async () => {
      abort.abort();
      throw new ControlStoreWorkerError('unavailable', 'not-committed');
    });
    await expect(
      exchange.admitImageObject({
        targetId: 'nh_target_1',
        objectId: HEX_OBJ_ID,
        operation: 'image.acquire',
        spec: { operation: 'acquire', imageReference: 'openkit/codex:latest' },
        signal: abort.signal,
      })
    ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
  });

  it('N2 control: waitForImageObject returns a settled result even when a successor Epoch is already Ready (A-FLT-57)', async () => {
    const successorEpoch = 'hepoch_01960000-0000-7000-8000-000000000002';
    const exchange = makeExchange(successorEpoch);
    const baseRecord = {
      targetId: 'nh_target_1',
      objectId: HEX_OBJ_ID,
      kind: 'image' as const,
      want: 'run' as const,
      spec: { operation: 'acquire' as const, imageReference: 'openkit/codex:latest' },
      originEpochId: PHYSICAL_EPOCH,
      desiredRevision: 3,
      contactLevel: 'reported' as const,
      settlementMeta: null,
    };
    const settledRecord = {
      ...baseRecord,
      settledAt: '2026-12-25T16:00:00.000Z',
      lastStatus: {
        phase: 'succeeded' as const,
        result: { digest: DIGEST },
      },
    };
    const unsettledRecord = {
      ...baseRecord,
      settledAt: null,
      lastStatus: {
        phase: 'attempting' as const,
        step: 'acquire',
      },
    };

    // Case A: Host already settled the image on Epoch 1 before resume starts while Epoch 2 is Ready.
    readObjectMock.mockResolvedValueOnce(settledRecord);
    const directResult = await exchange.waitForImageObject({
      targetId: 'nh_target_1',
      objectId: HEX_OBJ_ID,
      requireDurableSettlement: true,
      observeHostLoss: true,
    });
    expect(directResult).toEqual({ digest: DIGEST });

    // Case B: Initial read sees Epoch 1 unsettled while Epoch 2 is Ready (originLost=true),
    // and the post-originLost durable re-check observes the racing settlement and returns it.
    readObjectMock.mockResolvedValueOnce(unsettledRecord).mockResolvedValueOnce(settledRecord);
    const racedResult = await exchange.waitForImageObject({
      targetId: 'nh_target_1',
      objectId: HEX_OBJ_ID,
      requireDurableSettlement: true,
      observeHostLoss: true,
    });
    expect(racedResult).toEqual({ digest: DIGEST });

    // Case C: Both reads see Epoch 1 unsettled while Epoch 2 is Ready -> 409 recovery_required.
    readObjectMock.mockResolvedValueOnce(unsettledRecord).mockResolvedValueOnce(unsettledRecord);
    await expect(
      exchange.waitForImageObject({
        targetId: 'nh_target_1',
        objectId: HEX_OBJ_ID,
        requireDurableSettlement: true,
        observeHostLoss: true,
      })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
  });

  it('runTransferObject keeps the original frozen Host connection, target, and monotonic deadline across capacity retries', async () => {
    const makeMutableExchange = (initial: {
      targetId: string;
      connectionGeneration: number;
      connectionId: string;
    }) => {
      let currentReadiness = {
        targetId: initial.targetId,
        identityId: initial.targetId,
        deploymentId: 'dep_01960000-0000-7000-8000-000000000001',
        connectionGeneration: initial.connectionGeneration,
        connectionId: initial.connectionId,
        physicalEpoch: PHYSICAL_EPOCH,
        receiptStoreId: 'store_1',
      };
      const leaseLoss = new AbortController();
      const exchange = createNanoHostObjectExchange({
        now: () => '2026-12-26T16:00:00.000Z',
        requireExchangeReadiness: () => currentReadiness,
        readCurrentReadiness: () => currentReadiness,
        readHostLease: () => ({
          physicalEpoch: currentReadiness.physicalEpoch,
          loss: leaseLoss.signal,
        }),
        readFallbackTargetId: () => currentReadiness.targetId,
        readNativeStorage: () => undefined,
        readCoreDb: () => ({ dataRoot: '/tmp/unused-unknown-commit-test' }),
        onReport: () => {},
        readSettledPreparedImage: async () => null,
        settlePreparedImage: async () => {},
      });
      return {
        exchange,
        getReadiness: () => currentReadiness,
        setReadiness: (next: Partial<typeof currentReadiness>) => {
          currentReadiness = { ...currentReadiness, ...next };
        },
      };
    };

    const makeImportRequest = (objectId: string, bodyText = 'original-import-payload') => {
      const body = Buffer.from(bodyText, 'utf8');
      return {
        objectId,
        operation: 'reference.import' as const,
        spec: {
          operation: 'import' as const,
          incarnationId: 'sbxi_01960000-0000-7000-8000-000000000001',
          sandboxId: 'sbxi_01960000-0000-7000-8000-000000000001',
          attachmentGeneration: 1,
          slot: 'context' as const,
          relativePath: 'file.txt',
          entryKind: 'file' as const,
          byteLength: body.byteLength,
          sha256: DIGEST,
        },
        importPayload: {
          entryKind: 'file' as const,
          byteLength: body.byteLength,
          sha256: DIGEST,
          body,
        },
      };
    };

    const snapshotBytesRefusal = () =>
      new StorageOperationRefusalError('nanohost_object_set_bound_exceeded', {
        owner: 'Hosts',
        check: 'snapshot-bytes-full',
        stage: 'upsert',
      });

    // 1. Replacement connection (gen 1 -> gen 2, same Epoch/target/receiptStore) during wait MUST
    //    keep the original gen 1 pin and refuse rather than admitting on gen 2.
    {
      mutateMock.mockReset();
      readObjectMock.mockReset();
      const env = makeMutableExchange({
        targetId: 'nh_target_a',
        connectionGeneration: 1,
        connectionId: 'conn_1',
      });
      const observedPins: Array<{
        targetId: string | undefined;
        connectionGeneration: number | undefined;
        connectionId: string | undefined;
      }> = [];
      mutateMock.mockImplementation(
        async (
          _dataRoot: unknown,
          input: {
            mutation: { targetId?: string };
            pinnedReady: {
              targetId: string;
              connectionGeneration: number;
              connectionId?: string;
            } | null;
          }
        ) => {
          observedPins.push({
            targetId: input.mutation.targetId,
            connectionGeneration: input.pinnedReady?.connectionGeneration,
            connectionId: input.pinnedReady?.connectionId,
          });
          if (observedPins.length === 1) {
            env.setReadiness({ connectionGeneration: 2, connectionId: 'conn_2' });
            throw snapshotBytesRefusal();
          }
          const cur = env.getReadiness();
          if (
            !input.pinnedReady ||
            input.pinnedReady.targetId !== cur.targetId ||
            input.pinnedReady.connectionGeneration !== cur.connectionGeneration ||
            input.pinnedReady.connectionId !== cur.connectionId
          ) {
            throw new StorageOperationRefusalError('nanohost_object_session_mismatch', {
              owner: 'Hosts',
              check: 'connection_mismatch',
              stage: 'upsert',
            });
          }
          return { kind: 'upsert', revision: 2 };
        }
      );
      const req = makeImportRequest('2'.repeat(64));
      readObjectMock.mockResolvedValue({
        targetId: 'nh_target_a',
        objectId: req.objectId,
        kind: 'transfer',
        want: 'run',
        spec: req.spec,
        originEpochId: PHYSICAL_EPOCH,
        desiredRevision: 2,
        contactLevel: 'reported',
        settledAt: '2026-12-26T16:00:01.000Z',
        settlementMeta: null,
        lastStatus: { phase: 'succeeded', result: { ok: true } },
      });
      await expect(env.exchange.runTransferObject(req)).rejects.toMatchObject({
        status: 409,
        code: 'nanohost_object_session_mismatch',
      });
      expect(observedPins).toHaveLength(2);
      expect(observedPins[0]).toEqual({
        targetId: 'nh_target_a',
        connectionGeneration: 1,
        connectionId: 'conn_1',
      });
      expect(observedPins[1]).toEqual({
        targetId: 'nh_target_a',
        connectionGeneration: 1,
        connectionId: 'conn_1',
      });
      expect(req.importPayload.body.every((b) => b === 0)).toBe(true);
    }

    // 2. Target replacement (A -> B, omitted targetId) during wait MUST keep target A and refuse
    //    rather than admitting on target B.
    {
      mutateMock.mockReset();
      readObjectMock.mockReset();
      const env = makeMutableExchange({
        targetId: 'nh_target_a',
        connectionGeneration: 1,
        connectionId: 'conn_a',
      });
      const observedTargets: Array<{
        mutationTarget: string | undefined;
        pinnedTarget: string | undefined;
      }> = [];
      mutateMock.mockImplementation(
        async (
          _dataRoot: unknown,
          input: { mutation: { targetId?: string }; pinnedReady: { targetId: string } | null }
        ) => {
          observedTargets.push({
            mutationTarget: input.mutation.targetId,
            pinnedTarget: input.pinnedReady?.targetId,
          });
          if (observedTargets.length === 1) {
            env.setReadiness({
              targetId: 'nh_target_b',
              identityId: 'nh_target_b',
              connectionId: 'conn_b',
            });
            throw snapshotBytesRefusal();
          }
          if (
            input.mutation.targetId !== env.getReadiness().targetId ||
            input.pinnedReady?.targetId !== env.getReadiness().targetId
          ) {
            throw new StorageOperationRefusalError('nanohost_object_session_mismatch', {
              owner: 'Hosts',
              check: 'target_mismatch',
              stage: 'upsert',
            });
          }
          return { kind: 'upsert', revision: 2 };
        }
      );
      const reqTarget = makeImportRequest('3'.repeat(64));
      readObjectMock.mockResolvedValue({
        targetId: 'nh_target_b',
        objectId: reqTarget.objectId,
        kind: 'transfer',
        want: 'run',
        spec: reqTarget.spec,
        originEpochId: PHYSICAL_EPOCH,
        desiredRevision: 2,
        contactLevel: 'reported',
        settledAt: '2026-12-26T16:00:01.000Z',
        settlementMeta: null,
        lastStatus: { phase: 'succeeded', result: { ok: true } },
      });
      await expect(env.exchange.runTransferObject(reqTarget)).rejects.toMatchObject({
        status: 409,
        code: 'nanohost_object_session_mismatch',
      });
      expect(observedTargets).toEqual([
        { mutationTarget: 'nh_target_a', pinnedTarget: 'nh_target_a' },
        { mutationTarget: 'nh_target_a', pinnedTarget: 'nh_target_a' },
      ]);
    }

    // 3. Omitted deliveryDeadlineUnixMs keeps the single original 15 s monotonic allowance across
    //    retries: advancing 16 s refuses without a second write or second 15 s reset; advancing 6 s
    //    retains the strictly smaller remaining budget on retry and completes with intact payload bytes.
    {
      mutateMock.mockReset();
      readObjectMock.mockReset();
      clockHook.offsetMs = 0;
      const env = makeMutableExchange({
        targetId: 'nh_target_a',
        connectionGeneration: 1,
        connectionId: 'conn_1',
      });
      mutateMock.mockImplementationOnce(async () => {
        clockHook.offsetMs += 16_000;
        throw snapshotBytesRefusal();
      });
      await expect(
        env.exchange.runTransferObject(makeImportRequest('4'.repeat(64)))
      ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
      expect(mutateMock).toHaveBeenCalledTimes(1);

      // Control within original 15 s budget: advancing 6 s passes remaining <= 9,500 ms to attempt 2,
      // runs beforeDelivery on each attempt, preserves independent payload bytes, and clears caller body.
      mutateMock.mockReset();
      readObjectMock.mockReset();
      clockHook.offsetMs = 0;
      const objectId = '5'.repeat(64);
      const observedTimeouts: Array<number | undefined> = [];
      let beforeDeliveryCalls = 0;
      let streamedOnAttempt2: Buffer | null = null;
      const req = {
        ...makeImportRequest(objectId, 'untouched-retry-bytes'),
        beforeDelivery: async () => {
          beforeDeliveryCalls += 1;
        },
      };
      const expectedBytes = Buffer.from('untouched-retry-bytes', 'utf8');
      mutateMock.mockImplementation(
        async (_dataRoot: unknown, _input: unknown, opts: { timeoutMs?: number }) => {
          observedTimeouts.push(opts?.timeoutMs);
          if (observedTimeouts.length === 1) {
            clockHook.offsetMs += 6_000;
            throw snapshotBytesRefusal();
          }
          await env.exchange.fetchTransferImportBytes(
            {},
            new Request('http://nanohost.local/transfer/import-bytes', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ objectId }),
            }),
            () => {},
            async (stream, commit) => {
              let ok = false;
              await commit(() => {
                if (stream.payload.body) streamedOnAttempt2 = Buffer.from(stream.payload.body);
                ok = true;
              });
              return ok;
            }
          );
          return { kind: 'upsert', revision: 4 };
        }
      );
      readObjectMock
        .mockResolvedValueOnce({
          targetId: 'nh_target_a',
          objectId,
          kind: 'transfer',
          want: 'run',
          spec: req.spec,
          originEpochId: PHYSICAL_EPOCH,
          desiredRevision: 4,
          contactLevel: 'reported',
          settledAt: null,
          settlementMeta: null,
          lastStatus: { phase: 'attempting' },
        })
        .mockResolvedValue({
          targetId: 'nh_target_a',
          objectId,
          kind: 'transfer',
          want: 'run',
          spec: req.spec,
          originEpochId: PHYSICAL_EPOCH,
          desiredRevision: 4,
          contactLevel: 'reported',
          settledAt: '2026-12-26T16:00:01.000Z',
          settlementMeta: null,
          lastStatus: { phase: 'succeeded', result: { ok: true } },
        });
      const result = await env.exchange.runTransferObject(req);
      expect(result).toEqual({ ok: true });
      expect(observedTimeouts).toHaveLength(2);
      expect(observedTimeouts[0]).toBeGreaterThan(10_000);
      expect(observedTimeouts[1]).toBeGreaterThan(0);
      expect(observedTimeouts[1]).toBeLessThanOrEqual(9_500);
      expect(observedTimeouts[1]!).toBeLessThan(observedTimeouts[0]!);
      // Called on attempt 1 admission, attempt 2 admission, and live byte streaming.
      expect(beforeDeliveryCalls).toBe(3);
      expect(streamedOnAttempt2).not.toBeNull();
      expect(streamedOnAttempt2!.equals(expectedBytes)).toBe(true);
      expect(req.importPayload.body.every((b) => b === 0)).toBe(true);
    }
  });
});
