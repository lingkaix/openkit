import type { HostSandboxObjectSpec } from '@openkit/worker-protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { NanoHostEffectNotEnqueuedError } from './nanohost-effect-identity.js';

const mutateMock = vi.fn();
const readObjectMock = vi.fn();

vi.mock('../storage/nanohost-desired-objects-storage-ops.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../storage/nanohost-desired-objects-storage-ops.js')>();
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

function makeExchange() {
  const readiness = {
    targetId: 'nh_target_1',
    identityId: 'nh_target_1',
    deploymentId: 'dep_01960000-0000-7000-8000-000000000001',
    connectionGeneration: 1,
    connectionId: 'conn_1',
    physicalEpoch: PHYSICAL_EPOCH,
    receiptStoreId: 'store_1',
  };
  return createNanoHostObjectExchange({
    now: () => '2026-12-25T16:00:00.000Z',
    requireExchangeReadiness: () => readiness,
    readCurrentReadiness: () => readiness,
    readFallbackTargetId: () => readiness.targetId,
    readNativeStorage: () => undefined,
    readCoreDb: () => ({ dataRoot: '/tmp/unused-unknown-commit-test' }),
    onHealthySync: () => {},
    readSettledPreparedImage: async () => null,
    settlePreparedImage: async () => {},
    createNotEnqueuedError: (operation, objectId, message) =>
      new NanoHostEffectNotEnqueuedError(operation, objectId, message),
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
});

describe('NanoHost desired-object admission commit-certainty (S-2, A-FLT-26)', () => {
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
});
