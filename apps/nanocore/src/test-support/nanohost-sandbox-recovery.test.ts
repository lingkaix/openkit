import { describe, expect, it } from 'vitest';
import { deriveNanoHostSandboxDeleteRequestId } from '../runtime/nanohost-effect-identity.js';
import type { NanoHostObjectExchange } from '../runtime/nanohost-object-exchange.js';
import {
  executeTurnSandboxObject,
  recoverTurnSandboxCleanup,
} from '../runtime/nanohost-sandbox-objects.js';
import type { NanoHostSessionEffectRequest } from '../runtime/nanohost-session-dispatch.js';
import { nanoHostObjectExchangeFromEffects } from './nanohost-object-adapter.js';
import { createModeledNanoHostObjectExchange } from './stock-nanohost-peer.js';

type FactoryKind = 'adapter' | 'modeled';
type CleanupOperation = 'bridge.close' | 'sandbox.delete';
type EffectOverride = (
  request: NanoHostSessionEffectRequest,
  fallback: () => unknown
) => unknown | Promise<unknown>;

const PHYSICAL_EPOCH = 'hepoch_00000000-0000-7000-8000-000000000000';
const PACKAGE_SNAPSHOT_ID = 'package-snapshot-recovery-test';
const ATTEMPT_ID = 'attempt_00000000-0000-7000-8000-000000000010';
/** Each Sandbox admission resolves its own open scheduler attempt by id. */
function attemptIdFor(incarnationId: string) {
  return `attempt_${incarnationId.slice('sbxi_'.length)}`;
}
const IMAGE_DIGEST = `sha256:${'a'.repeat(64)}`;
const LAYOUT_DIGEST = `sha256:${'b'.repeat(64)}`;
const SCOPE_DIGEST = `sha256:${'c'.repeat(64)}`;
const SANDBOX_ONE = 'sbxi_00000000-0000-7000-8000-000000000001';
const SANDBOX_TWO = 'sbxi_00000000-0000-7000-8000-000000000002';
const OTHER_INCARNATION = 'sbxi_00000000-0000-7000-8000-000000000003';
const CLEANUP_OPERATIONS = ['bridge.close', 'sandbox.delete'] as const;

function projectedCleanupResult(
  incarnationId: string,
  operation: CleanupOperation
): Record<string, unknown> {
  if (operation === 'bridge.close') return { sandboxId: incarnationId, state: 'closed' };
  return {
    state: 'deleted',
    proofKind: 'exact',
    sandboxId: incarnationId,
    incarnationId,
    originPhysicalEpoch: PHYSICAL_EPOCH,
    observingPhysicalEpoch: PHYSICAL_EPOCH,
  };
}

function defaultEffectResult(request: NanoHostSessionEffectRequest): unknown {
  const incarnationId =
    typeof request.input.incarnationId === 'string' ? request.input.incarnationId : SANDBOX_ONE;
  if (request.kind === 'bridge.close') return projectedCleanupResult(incarnationId, 'bridge.close');
  if (request.kind === 'sandbox.delete')
    return projectedCleanupResult(incarnationId, 'sandbox.delete');
  if (request.kind === 'sandbox.create') return { sandboxId: incarnationId, state: 'created' };
  if (request.kind === 'bridge.open')
    return { accepted: true, integrationReady: true, state: 'open' };
  if (request.kind === 'image.inspect')
    return { digest: request.input.imageDigest, state: 'inspected' };
  return { state: 'ok' };
}

function createHarness(factory: FactoryKind, override?: EffectOverride) {
  const counts = new Map<string, number>();
  const effect = async (request: NanoHostSessionEffectRequest) => {
    const incarnationId =
      typeof request.input.incarnationId === 'string' ? request.input.incarnationId : '<none>';
    const key = `${request.kind}:${incarnationId}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    const fallback = () => defaultEffectResult(request);
    if (override) return override(request, fallback);
    return fallback();
  };
  const exchange =
    factory === 'adapter'
      ? nanoHostObjectExchangeFromEffects(effect)
      : createModeledNanoHostObjectExchange({ effect });
  return {
    exchange,
    countEffect(kind: CleanupOperation, incarnationId: string) {
      return counts.get(`${kind}:${incarnationId}`) ?? 0;
    },
  };
}

function createCarriage(incarnationId: string): Record<string, unknown> {
  return {
    sandboxId: incarnationId,
    incarnationId,
    backendSessionId: incarnationId,
    imageDigest: IMAGE_DIGEST,
    policyIntent: {},
    storage: {
      attachmentGeneration: 1,
      layoutDigest: LAYOUT_DIGEST,
      scopeDigest: SCOPE_DIGEST,
      storageRef: `storage-${incarnationId}`,
      targets: [{ target: '/workspace', volumeRef: `volume-${incarnationId}` }],
    },
  };
}

function executionIdentity(incarnationId: string) {
  return { backendSessionId: incarnationId, packageSnapshotId: PACKAGE_SNAPSHOT_ID };
}

async function createAndOpenSandbox(exchange: NanoHostObjectExchange, incarnationId: string) {
  await executeTurnSandboxObject(exchange, 'sandbox.create', {
    identity: executionIdentity(incarnationId),
    attemptId: attemptIdFor(incarnationId),
    originPhysicalEpoch: PHYSICAL_EPOCH,
    requestId: `create-${incarnationId}`,
    carriage: createCarriage(incarnationId),
    createBinding: {
      sandboxBindingRef: `binding-${incarnationId}`,
      sandboxIntegrationBindingRef: `integration-${incarnationId}`,
    },
  });
  await executeTurnSandboxObject(exchange, 'bridge.open', {
    identity: executionIdentity(incarnationId),
    attemptId: attemptIdFor(incarnationId),
    originPhysicalEpoch: PHYSICAL_EPOCH,
    requestId: `open-${incarnationId}`,
    carriage: {},
  });
}

function executeCleanup(
  exchange: NanoHostObjectExchange,
  incarnationId: string,
  operation: CleanupOperation
) {
  return executeTurnSandboxObject(exchange, operation, {
    identity: executionIdentity(incarnationId),
    attemptId: attemptIdFor(incarnationId),
    originPhysicalEpoch: PHYSICAL_EPOCH,
    requestId:
      operation === 'sandbox.delete'
        ? deriveNanoHostSandboxDeleteRequestId(
            executionIdentity(incarnationId),
            attemptIdFor(incarnationId),
            incarnationId
          )
        : `original-${operation}-${incarnationId}`,
    carriage: {},
  });
}

function recoverCleanup(
  exchange: NanoHostObjectExchange,
  incarnationId: string,
  operation: CleanupOperation,
  signal?: AbortSignal
) {
  return recoverTurnSandboxCleanup(exchange, {
    identity: { backendSessionId: incarnationId },
    operation,
    originPhysicalEpoch: PHYSICAL_EPOCH,
    deleteRequestId: `recovery-${operation}-${incarnationId}`,
    ...(signal ? { signal } : {}),
  });
}

async function expectRecoveryRequired(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
}

async function expectRecoveryPendingUntilAbort(
  exchange: NanoHostObjectExchange,
  incarnationId: string,
  operation: CleanupOperation
) {
  const reason = new Error('caller aborted sandbox recovery');
  const controller = new AbortController();
  const pending = recoverCleanup(exchange, incarnationId, operation, controller.signal);
  let settlement:
    | { readonly state: 'pending' }
    | { readonly state: 'fulfilled'; readonly value: unknown }
    | { readonly state: 'rejected'; readonly reason: unknown } = { state: 'pending' };
  const observed = pending.then(
    (value) => {
      settlement = { state: 'fulfilled', value };
    },
    (rejection) => {
      settlement = { state: 'rejected', reason: rejection };
    }
  );
  try {
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
    expect(settlement).toEqual({ state: 'pending' });
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  } finally {
    if (!controller.signal.aborted) controller.abort(reason);
    await observed;
  }
}

async function expectProjectedRecovery(
  exchange: NanoHostObjectExchange,
  incarnationId: string,
  operation: CleanupOperation
) {
  await expect(recoverCleanup(exchange, incarnationId, operation)).resolves.toEqual({
    kind: operation,
    result: projectedCleanupResult(incarnationId, operation),
  });
}

function expectCleanupCounts(
  harness: ReturnType<typeof createHarness>,
  incarnationId: string,
  closeCount: number,
  deleteCount: number
) {
  expect(harness.countEffect('bridge.close', incarnationId)).toBe(closeCount);
  expect(harness.countEffect('sandbox.delete', incarnationId)).toBe(deleteCount);
}

for (const factory of ['adapter', 'modeled'] as const) {
  describe(`Sandbox cleanup recovery acceptance through the ${factory} double`, () => {
    it('SC-1 wrong object waits without consuming the correct object result', async () => {
      const harness = createHarness(factory);
      await createAndOpenSandbox(harness.exchange, SANDBOX_ONE);
      await createAndOpenSandbox(harness.exchange, SANDBOX_TWO);
      await executeCleanup(harness.exchange, SANDBOX_ONE, 'bridge.close');
      await executeCleanup(harness.exchange, SANDBOX_ONE, 'sandbox.delete');
      expectCleanupCounts(harness, SANDBOX_ONE, 1, 1);
      expectCleanupCounts(harness, SANDBOX_TWO, 0, 0);

      for (const operation of CLEANUP_OPERATIONS) {
        await expectRecoveryPendingUntilAbort(harness.exchange, SANDBOX_TWO, operation);
        expectCleanupCounts(harness, SANDBOX_ONE, 1, 1);
        expectCleanupCounts(harness, SANDBOX_TWO, 0, 0);
        await expectProjectedRecovery(harness.exchange, SANDBOX_ONE, operation);
        expectCleanupCounts(harness, SANDBOX_ONE, 1, 1);
        expectCleanupCounts(harness, SANDBOX_TWO, 0, 0);
      }
    });

    it('SC-2 wrong incarnation refuses without consuming the settled incarnation result', async () => {
      const harness = createHarness(factory);
      await createAndOpenSandbox(harness.exchange, SANDBOX_ONE);
      await executeCleanup(harness.exchange, SANDBOX_ONE, 'bridge.close');
      await executeCleanup(harness.exchange, SANDBOX_ONE, 'sandbox.delete');
      expectCleanupCounts(harness, SANDBOX_ONE, 1, 1);
      expectCleanupCounts(harness, OTHER_INCARNATION, 0, 0);

      for (const operation of CLEANUP_OPERATIONS) {
        await expectRecoveryRequired(
          recoverCleanup(harness.exchange, OTHER_INCARNATION, operation)
        );
        expectCleanupCounts(harness, SANDBOX_ONE, 1, 1);
        expectCleanupCounts(harness, OTHER_INCARNATION, 0, 0);
        await expectProjectedRecovery(harness.exchange, SANDBOX_ONE, operation);
        expectCleanupCounts(harness, SANDBOX_ONE, 1, 1);
      }
    });

    it('SC-3 wrong operation waits unless absence already proves the bridge closed', async () => {
      const harness = createHarness(factory);
      await createAndOpenSandbox(harness.exchange, SANDBOX_ONE);
      await executeCleanup(harness.exchange, SANDBOX_ONE, 'bridge.close');
      expectCleanupCounts(harness, SANDBOX_ONE, 1, 0);
      await expectRecoveryPendingUntilAbort(harness.exchange, SANDBOX_ONE, 'sandbox.delete');
      expectCleanupCounts(harness, SANDBOX_ONE, 1, 0);
      await expectProjectedRecovery(harness.exchange, SANDBOX_ONE, 'bridge.close');
      expectCleanupCounts(harness, SANDBOX_ONE, 1, 0);

      await createAndOpenSandbox(harness.exchange, SANDBOX_TWO);
      await executeCleanup(harness.exchange, SANDBOX_TWO, 'sandbox.delete');
      expectCleanupCounts(harness, SANDBOX_TWO, 0, 1);
      await expectProjectedRecovery(harness.exchange, SANDBOX_TWO, 'bridge.close');
      expectCleanupCounts(harness, SANDBOX_TWO, 0, 1);
      await expectProjectedRecovery(harness.exchange, SANDBOX_TWO, 'sandbox.delete');
      expectCleanupCounts(harness, SANDBOX_TWO, 0, 1);
    });

    it('SC-4 image results with look-alike identifiers never satisfy sandbox recovery', async () => {
      const harness = createHarness(factory);
      for (const objectId of [
        `bridge.close:${SANDBOX_ONE}`,
        `sandbox.delete:${SANDBOX_ONE}`,
        SANDBOX_ONE,
      ]) {
        await harness.exchange.runImageObject({
          objectId,
          operation: 'image.inspect',
          spec: { operation: 'inspect', imageDigest: IMAGE_DIGEST },
        });
      }

      for (const operation of CLEANUP_OPERATIONS) {
        await expectRecoveryRequired(recoverCleanup(harness.exchange, SANDBOX_ONE, operation));
      }
      expectCleanupCounts(harness, SANDBOX_ONE, 0, 0);
    });

    it('SC-5 a null cleanup result is not settled evidence', async () => {
      const harness = createHarness(factory, (request, fallback) => {
        if (
          (request.kind === 'bridge.close' || request.kind === 'sandbox.delete') &&
          request.input.incarnationId === SANDBOX_ONE
        )
          return null;
        return fallback();
      });
      await createAndOpenSandbox(harness.exchange, SANDBOX_ONE);
      await executeCleanup(harness.exchange, SANDBOX_ONE, 'bridge.close');
      await executeCleanup(harness.exchange, SANDBOX_ONE, 'sandbox.delete');
      expectCleanupCounts(harness, SANDBOX_ONE, 1, 1);

      for (const operation of CLEANUP_OPERATIONS) {
        await expectRecoveryPendingUntilAbort(harness.exchange, SANDBOX_ONE, operation);
        expectCleanupCounts(harness, SANDBOX_ONE, 1, 1);
      }
    });

    it('SC-6 no record refuses for an unknown sandbox', async () => {
      const harness = createHarness(factory);
      await createAndOpenSandbox(harness.exchange, SANDBOX_TWO);

      for (const operation of CLEANUP_OPERATIONS) {
        await expectRecoveryRequired(recoverCleanup(harness.exchange, SANDBOX_ONE, operation));
      }
      expectCleanupCounts(harness, SANDBOX_ONE, 0, 0);
      expectCleanupCounts(harness, SANDBOX_TWO, 0, 0);
    });

    it('SC-6 an opened sandbox without status waits for evidence or abort', async () => {
      const harness = createHarness(factory);
      await createAndOpenSandbox(harness.exchange, SANDBOX_TWO);

      for (const operation of CLEANUP_OPERATIONS) {
        await expectRecoveryPendingUntilAbort(harness.exchange, SANDBOX_TWO, operation);
        expectCleanupCounts(harness, SANDBOX_TWO, 0, 0);
      }
    });

    it('SC-7 a thrown original cleanup call is not settled evidence and is never replayed', async () => {
      const harness = createHarness(factory, (request, fallback) => {
        if (
          (request.kind === 'bridge.close' || request.kind === 'sandbox.delete') &&
          request.input.incarnationId === SANDBOX_ONE
        )
          throw new Error('simulated peer fault');
        return fallback();
      });
      await createAndOpenSandbox(harness.exchange, SANDBOX_ONE);

      for (const operation of CLEANUP_OPERATIONS) {
        await expect(executeCleanup(harness.exchange, SANDBOX_ONE, operation)).rejects.toThrow(
          'simulated peer fault'
        );
        expect(harness.countEffect(operation, SANDBOX_ONE)).toBe(1);
        await expectRecoveryPendingUntilAbort(harness.exchange, SANDBOX_ONE, operation);
        expect(harness.countEffect(operation, SANDBOX_ONE)).toBe(1);
      }
    });

    it('SC-8 recovery is an idempotent projection with zero effect replay', async () => {
      const harness = createHarness(factory);
      await createAndOpenSandbox(harness.exchange, SANDBOX_ONE);
      await executeCleanup(harness.exchange, SANDBOX_ONE, 'bridge.close');
      await executeCleanup(harness.exchange, SANDBOX_ONE, 'sandbox.delete');
      expectCleanupCounts(harness, SANDBOX_ONE, 1, 1);

      await expectProjectedRecovery(harness.exchange, SANDBOX_ONE, 'bridge.close');
      await expectProjectedRecovery(harness.exchange, SANDBOX_ONE, 'bridge.close');
      expectCleanupCounts(harness, SANDBOX_ONE, 1, 1);
      await expectProjectedRecovery(harness.exchange, SANDBOX_ONE, 'sandbox.delete');
      await expectProjectedRecovery(harness.exchange, SANDBOX_ONE, 'sandbox.delete');
      expectCleanupCounts(harness, SANDBOX_ONE, 1, 1);
    });
  });
}
