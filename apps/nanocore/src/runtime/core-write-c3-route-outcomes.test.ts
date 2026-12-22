import type { Http2ServerResponse } from 'node:http2';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import { describe, expect, it, vi } from 'vitest';
import type { CoreWriteClassifiedOutcome } from '../storage/core-write-outcomes.js';
import {
  type AdmittedNanoHostTransportStorage,
  createTargetPublicationBarrier,
  NanoHostClassifiedWriteError,
} from '../storage/nanohost-transport-owner.js';
import type {
  NanoHostAdmittedOwnerPort,
  NanoHostClientPort,
} from '../storage/nanohost-transport-utils.js';
import {
  validateDesiredObjectAdmission,
  validateImageSettlementRequestId,
  validatePreparedImageAdmission,
} from './nanohost-object-exchange.js';
import { projectClassifiedRouteError } from './nanohost-session-dispatch.js';

function makeTemporaryOutcome(): CoreWriteClassifiedOutcome {
  return {
    outcomeClass: 'temporary',
    provedNotStarted: true,
    selfClearingCause: 'wal-busy-before-start',
    retryableWithinBudget: true,
    detail: 'Temporary WAL contention before transaction start.',
  };
}

function makeRefusedOutcome(): CoreWriteClassifiedOutcome {
  return {
    outcomeClass: 'refused',
    provedNotCommitted: true,
    productWritten: false,
    auditWritten: false,
    domainCode: 'nanohost_object_session_mismatch',
    message: 'Stale Host session generation.',
  };
}

function makeUnknownOutcome(): CoreWriteClassifiedOutcome {
  return {
    outcomeClass: 'unknown',
    reason: 'lost-ack',
    originalKey: {
      kind: 'host-desired-object',
      scope: 'target-1',
      key: 'a'.repeat(64),
    },
    stages: [],
    productWritten: 'unknown',
    auditWritten: 'unknown',
  };
}

describe('Core Write C3 W9 route outcome projection and S4/S5 validators', () => {
  it('projects Temporary to 503 strictly on objects-exchange when writable', async () => {
    const err = new NanoHostClassifiedWriteError(makeTemporaryOutcome());
    const exchangeResponse = await projectClassifiedRouteError('objects-exchange', err);
    expect(exchangeResponse.status).toBe(503);
    await expect(exchangeResponse.json()).resolves.toMatchObject({
      code: 'nanohost_object_exchange_temporary',
    });

    // Non-exchange routes keep existing failure and NEVER broadcast exchange 503.
    for (const route of ['effect-import-poll', 'effect-image-result', 'effect-other'] as const) {
      const otherResponse = await projectClassifiedRouteError(route, err);
      expect(otherResponse.status).toBe(409);
    }
  });

  it('projects Refused via route refusal mapper with exact domain code', async () => {
    const err = new NanoHostClassifiedWriteError(makeRefusedOutcome(), 409);
    const response = await projectClassifiedRouteError('objects-exchange', err);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: 'nanohost_object_session_mismatch',
    });
  });

  it('triggers W8 original-key readback on Unknown without inventing a new public status', async () => {
    const readbackByOriginalKey = vi.fn(async () => ({
      evidence: 'still-unknown' as const,
      reason: 'worker-alive' as const,
    }));
    const barrier = createTargetPublicationBarrier({ owner: 'test-route' });
    const v2: NanoHostAdmittedOwnerPort = {
      coreOpening: {
        kind: 'server',
        ownerId: 'server',
        databaseKey: 'core:test',
        openingGeneration: 1,
      },
      nanoHostOpening: {
        kind: 'nanohost',
        ownerId: 'nanohost',
        databaseKey: 'nanohost:test',
        openingGeneration: 1,
      },
      client: {
        reconciler: { readbackByOriginalKey },
      } as unknown as NanoHostClientPort,
      publicationBarrier: barrier,
      readCoreSnapshot: vi.fn(),
      readNanoHostSnapshot: vi.fn(),
      submitTargetClose: vi.fn(),
    };
    const storage = {
      v2,
      publicationBarrier: barrier,
    } as unknown as AdmittedNanoHostTransportStorage;

    const err = new NanoHostClassifiedWriteError(makeUnknownOutcome());
    const response = await projectClassifiedRouteError('objects-exchange', err, undefined, storage);
    expect(readbackByOriginalKey).toHaveBeenCalledOnce();
    expect(response.status).toBe(409);
  });

  it('never emits a late HTTP status when headers were sent or the H2 stream is closed', async () => {
    const close = vi.fn();
    const outgoing = {
      headersSent: true,
      destroyed: false,
      stream: { closed: false, destroyed: false, close },
    } as unknown as Http2ServerResponse;

    const err = new NanoHostClassifiedWriteError(makeTemporaryOutcome());
    const response = await projectClassifiedRouteError('objects-exchange', err, outgoing);
    expect(response).toBe(RESPONSE_ALREADY_SENT);
    expect(close).toHaveBeenCalledOnce();
  });

  it('enforces S4/S5 shared admission validation for short image IDs and immutable Sandbox origin', () => {
    expect(() => validateImageSettlementRequestId('short')).toThrow('64-character lowercase hex');
    expect(() => validateImageSettlementRequestId('a'.repeat(64))).not.toThrow();

    expect(() =>
      validateDesiredObjectAdmission({
        object: {
          id: 'short',
          kind: 'image',
          want: 'run',
          spec: { operation: 'acquire', imageReference: `sha256:${'a'.repeat(64)}` },
        },
        settlementMeta: {
          operation: 'image.acquire',
          authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
          authoredArtifactVersion: 1,
          authoredContentDigest: `sha256:${'a'.repeat(64)}`,
          inputDigest: `sha256:${'b'.repeat(64)}`,
        },
        validatePreparedImage: validatePreparedImageAdmission,
      })
    ).toThrow('64-character lowercase hex');

    const sandboxId = 'sbxi_01950000-0000-7000-8000-000000000301';
    const sandboxObj = {
      id: sandboxId,
      kind: 'sandbox' as const,
      want: 'run' as const,
      spec: {
        attemptId: 'att_01950000-0000-7000-8000-000000000301',
        backendSessionId: sandboxId,
        createRequestId: 'b'.repeat(64),
        deleteRequestId: 'c'.repeat(64),
        imageDigest: `sha256:${'a'.repeat(64)}`,
        incarnationId: sandboxId,
        leaseId: 'lease_01950000-0000-7000-8000-000000000301',
        originPhysicalEpoch: 'hepoch_01950000-0000-7000-8000-000000000001',
        packageSnapshotId: 'pkg_01950000-0000-7000-8000-000000000301',
        policyIntent: {},
        sandboxBindingRef: `sandbox-binding:${sandboxId}`,
        sandboxId,
        sandboxIntegrationBindingRef: `integration-binding:${sandboxId}`,
        storage: {
          attachmentGeneration: 1,
          layoutDigest: `sha256:${'d'.repeat(64)}`,
          scopeDigest: `sha256:${'e'.repeat(64)}`,
          storageRef: 'wst_test_1',
          targets: [{ target: '/openkit/threads', volumeRef: 'vol_test_1' }],
        },
      },
    };
    expect(() =>
      validateDesiredObjectAdmission({
        object: sandboxObj,
        originEpochId: null,
      })
    ).toThrow('immutable origin Epoch');
    expect(() =>
      validateDesiredObjectAdmission({
        object: sandboxObj,
        originEpochId: 'hepoch_01950000-0000-7000-8000-000000000002',
      })
    ).toThrow('immutable origin Epoch');
    expect(
      validateDesiredObjectAdmission({
        object: sandboxObj,
      })
    ).toEqual({ derivedOriginEpochId: 'hepoch_01950000-0000-7000-8000-000000000001' });
  });
});
