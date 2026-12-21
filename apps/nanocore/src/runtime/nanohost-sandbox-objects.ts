import {
  type NanoHostCleanupCarriage,
  nanoHostIncarnationIdFromBackendSessionId,
} from '@openkit/protocol';
import { type HostSandboxObjectSpec, HostSandboxObjectSpecSchema } from '@openkit/worker-protocol';
import {
  createNanoHostEffectRequest,
  deriveNanoHostSandboxDeleteRequestId,
  isNanoHostSandboxObjectOperation,
  type NanoHostSandboxObjectOperation,
} from './nanohost-effect-identity.js';
import type { NanoHostObjectExchange } from './nanohost-object-exchange.js';
import type { WorkerBackendSessionRecord } from './worker-backend-session-records.js';

/** Standing Sandbox lifecycle operations folded into one `sandbox` object (compare.md Correction 1). */
export type TurnSandboxObjectOperation = NanoHostSandboxObjectOperation;

/** Returns whether an operation is owned by the standing Sandbox incarnation object. */
export const isTurnSandboxObjectOperation = isNanoHostSandboxObjectOperation;

/** Extra binding metadata prepared during Sandbox creation and carried inside `HostSandboxObjectSpec`. */
export interface TurnSandboxCreateBinding {
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
}

/** Builds an immutable `HostSandboxObjectSpec` from Turn Create inputs without carrying any secrets (R6). */
export function buildTurnSandboxObjectSpec(input: {
  readonly identity: Pick<WorkerBackendSessionRecord, 'backendSessionId' | 'packageSnapshotId'>;
  readonly attemptId: string;
  readonly originPhysicalEpoch: string;
  readonly createRequestId: string;
  readonly carriage: Readonly<Record<string, unknown>>;
  readonly binding: TurnSandboxCreateBinding;
}): HostSandboxObjectSpec {
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(input.identity.backendSessionId);
  const sandboxId =
    typeof input.carriage.sandboxId === 'string' && input.carriage.sandboxId.length > 0
      ? input.carriage.sandboxId
      : incarnationId;
  const deleteRequestId = deriveNanoHostSandboxDeleteRequestId(
    input.identity,
    input.attemptId,
    sandboxId
  );
  const storage = input.carriage.storage as {
    readonly attachmentGeneration: number;
    readonly layoutDigest: string;
    readonly scopeDigest: string;
    readonly storageRef: string;
    readonly targets: readonly { readonly target: string; readonly volumeRef: string }[];
  };
  const bridgeOpenRequestId = createNanoHostEffectRequest(
    input.identity,
    input.attemptId,
    'bridge.open',
    {
      attachmentGeneration: storage.attachmentGeneration,
      incarnationId,
      sandboxBindingRef: input.binding.sandboxBindingRef,
      sandboxIntegrationBindingRef: input.binding.sandboxIntegrationBindingRef,
    }
  ).requestId;
  const bridgeCloseRequestId = createNanoHostEffectRequest(
    input.identity,
    input.attemptId,
    'bridge.close',
    {
      attemptId: input.attemptId,
      sandboxId,
    }
  ).requestId;
  return HostSandboxObjectSpecSchema.parse({
    incarnationId,
    sandboxId,
    attemptId: input.attemptId,
    leaseId: input.attemptId,
    packageSnapshotId: input.identity.packageSnapshotId,
    backendSessionId: input.identity.backendSessionId,
    originPhysicalEpoch: input.originPhysicalEpoch,
    createRequestId: input.createRequestId,
    deleteRequestId,
    bridgeOpenRequestId,
    bridgeCloseRequestId,
    imageDigest: String(input.carriage.imageDigest ?? ''),
    sandboxBindingRef: input.binding.sandboxBindingRef,
    sandboxIntegrationBindingRef: input.binding.sandboxIntegrationBindingRef,
    policyIntent: (input.carriage.policyIntent ?? {}) as Record<string, unknown>,
    storage: {
      attachmentGeneration: storage.attachmentGeneration,
      layoutDigest: storage.layoutDigest,
      scopeDigest: storage.scopeDigest,
      storageRef: storage.storageRef,
      targets: storage.targets.map(({ target, volumeRef }) => ({ target, volumeRef })),
    },
    ...(Array.isArray(input.carriage.credentialBindings)
      ? { credentialBindings: input.carriage.credentialBindings as Record<string, unknown>[] }
      : {}),
    ...(input.carriage.environment && typeof input.carriage.environment === 'object'
      ? { environment: input.carriage.environment as Record<string, string> }
      : {}),
    createInput: structuredClone(input.carriage),
  });
}

/** Executes one Turn Sandbox lifecycle operation over the standing `sandbox` object (R3, R4, R6, R10). */
export async function executeTurnSandboxObject(
  objectExchange: NanoHostObjectExchange | undefined,
  operation: TurnSandboxObjectOperation,
  input: {
    readonly identity: Pick<WorkerBackendSessionRecord, 'backendSessionId' | 'packageSnapshotId'>;
    readonly attemptId: string;
    readonly originPhysicalEpoch: string;
    readonly targetId?: string;
    readonly requestId: string;
    readonly carriage: Readonly<Record<string, unknown>>;
    readonly createBinding?: TurnSandboxCreateBinding | undefined;
    readonly idleDeleteReceiptRequired?: true | undefined;
    readonly alreadyWithdrawn?: true | undefined;
    readonly cleanupCarriage?: Pick<NanoHostCleanupCarriage, 'admit'> | undefined;
    readonly consumeResult?:
      | ((value: Readonly<Record<string, unknown>>) => Promise<void>)
      | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<Record<string, unknown>> {
  if (!objectExchange) {
    throw new Error(`NanoHost object exchange is unavailable for ${operation}.`);
  }
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(input.identity.backendSessionId);
  if (operation === 'sandbox.create') {
    if (!input.createBinding) {
      throw new Error('NanoHost Sandbox object creation requires binding references.');
    }
    const spec = buildTurnSandboxObjectSpec({
      identity: input.identity,
      attemptId: input.attemptId,
      originPhysicalEpoch: input.originPhysicalEpoch,
      createRequestId: input.requestId,
      carriage: input.carriage,
      binding: input.createBinding,
    });
    return objectExchange.startSandboxObject({
      spec,
      ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
      ...(input.consumeResult ? { consumeResult: input.consumeResult } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }
  if (operation === 'bridge.open') {
    return objectExchange.awaitSandboxBridgeOpen({
      incarnationId,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }
  if (operation === 'bridge.close') {
    const result = await objectExchange.closeSandboxBridge({
      incarnationId,
      sandboxId: incarnationId,
      originPhysicalEpoch: input.originPhysicalEpoch,
      ...(input.alreadyWithdrawn ? { alreadyWithdrawn: true as const } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    await input.cleanupCarriage?.admit({ kind: 'bridge.close', requestId: input.requestId });
    return result;
  }
  const result = await objectExchange.stopSandboxObject({
    incarnationId,
    sandboxId: incarnationId,
    deleteRequestId: input.requestId,
    originPhysicalEpoch: input.originPhysicalEpoch,
    operationLabel: operation,
    ...(input.idleDeleteReceiptRequired ? { idleDeleteReceiptRequired: true } : {}),
    ...(input.alreadyWithdrawn ? { alreadyWithdrawn: true as const } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  await input.cleanupCarriage?.admit({ kind: operation, requestId: input.requestId });
  return result;
}

/** Recovers a previously admitted Sandbox cleanup result from durable object state without result-only maps. */
export function recoverTurnSandboxCleanup(
  objectExchange: NanoHostObjectExchange | undefined,
  input: {
    readonly identity: Pick<WorkerBackendSessionRecord, 'backendSessionId'>;
    readonly operation: 'bridge.close' | 'sandbox.delete';
    readonly originPhysicalEpoch: string;
    readonly deleteRequestId: string;
    readonly idleDeleteReceiptRequired?: true | undefined;
    readonly consumeResult?:
      | ((value: Readonly<Record<string, unknown>>) => Promise<void>)
      | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly kind: 'bridge.close' | 'sandbox.delete'; readonly result: unknown }> {
  if (!objectExchange) {
    return Promise.reject(
      new Error(`NanoHost object exchange is unavailable for ${input.operation} recovery.`)
    );
  }
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(input.identity.backendSessionId);
  return objectExchange
    .recoverSandboxObject({
      incarnationId,
      sandboxId: incarnationId,
      operation: input.operation,
      originPhysicalEpoch: input.originPhysicalEpoch,
      deleteRequestId: input.deleteRequestId,
      ...(input.idleDeleteReceiptRequired ? { idleDeleteReceiptRequired: true } : {}),
      ...(input.consumeResult ? { consumeResult: input.consumeResult } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    })
    .then((result) => ({ kind: input.operation, result }));
}
