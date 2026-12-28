import type { WorkerCredentialFileBinding } from '@openkit/config-schema';
import {
  type NanoHostCleanupCarriage,
  nanoHostIncarnationIdFromBackendSessionId,
} from '@openkit/protocol';
import { type HostSandboxObjectSpec, HostSandboxObjectSpecSchema } from '@openkit/worker-protocol';
import type { ControlBackendSessionResult } from '../runtime/worker-backend-session-storage-ops.js';
import type { WorkerStorageCarriage } from '../runtime/worker-storage-binding-records.js';
import {
  createNanoHostEffectRequest,
  deriveNanoHostSandboxDeleteRequestId,
  type NanoHostSandboxObjectOperation,
} from './nanohost-effect-identity.js';
import type { NanoHostObjectExchange } from './nanohost-object-exchange.js';

/** Standing Sandbox lifecycle operations folded into one `sandbox` object (compare.md Correction 1). */
export type TurnSandboxObjectOperation = Exclude<NanoHostSandboxObjectOperation, 'sandbox.create'>;

/** Extra binding metadata prepared during Sandbox creation and carried inside `HostSandboxObjectSpec`. */
export interface TurnSandboxCreateBinding {
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
}

/** Everything that one new Sandbox of a Turn is made from. No secret is in it. */
export interface TurnSandboxCreateCarriage {
  readonly imageDigest: string;
  readonly policyIntent: object;
  readonly storage: WorkerStorageCarriage;
  /** The secret files that the Host prepares: their names, targets and protection. */
  readonly credentialBindings?: readonly WorkerCredentialFileBinding[] | undefined;
}

/**
 * Derives the one request that creates the Sandbox of a Turn, with its whole input. The Host computes
 * the same digest from that input and refuses a request whose name does not agree with it.
 */
export function deriveTurnSandboxCreate(
  identity: Pick<ControlBackendSessionResult, 'backendSessionId' | 'packageSnapshotId'>,
  attemptId: string,
  { imageDigest, policyIntent, storage, credentialBindings = [] }: TurnSandboxCreateCarriage
) {
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId);
  return createNanoHostEffectRequest(identity, attemptId, 'sandbox.create', {
    ...{ incarnationId, sandboxId: incarnationId, imageDigest, policyIntent, storage },
    ...(credentialBindings.length > 0 ? { credentialBindings } : {}),
  });
}

/** Builds an immutable `HostSandboxObjectSpec` from Turn Create inputs without carrying any secrets (R6). */
export function buildTurnSandboxObjectSpec(input: {
  readonly identity: Pick<ControlBackendSessionResult, 'backendSessionId' | 'packageSnapshotId'>;
  readonly attemptId: string;
  readonly originPhysicalEpoch: string;
  readonly create: TurnSandboxCreateCarriage;
  readonly binding: TurnSandboxCreateBinding;
}): HostSandboxObjectSpec {
  const { identity, attemptId, binding } = input;
  const { imageDigest, policyIntent, storage } = input.create;
  const create = deriveTurnSandboxCreate(identity, attemptId, input.create);
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId);
  const bridgeOpen = createNanoHostEffectRequest(identity, attemptId, 'bridge.open', {
    attachmentGeneration: storage.attachmentGeneration,
    incarnationId,
    sandboxBindingRef: binding.sandboxBindingRef,
    sandboxIntegrationBindingRef: binding.sandboxIntegrationBindingRef,
  });
  const bridgeClose = createNanoHostEffectRequest(identity, attemptId, 'bridge.close', {
    attemptId,
    sandboxId: incarnationId,
  });
  return HostSandboxObjectSpecSchema.parse({
    incarnationId,
    sandboxId: incarnationId,
    attemptId,
    leaseId: attemptId,
    packageSnapshotId: identity.packageSnapshotId,
    backendSessionId: identity.backendSessionId,
    originPhysicalEpoch: input.originPhysicalEpoch,
    createRequestId: create.requestId,
    deleteRequestId: deriveNanoHostSandboxDeleteRequestId(identity, attemptId, incarnationId),
    bridgeOpenRequestId: bridgeOpen.requestId,
    bridgeCloseRequestId: bridgeClose.requestId,
    imageDigest,
    sandboxBindingRef: binding.sandboxBindingRef,
    sandboxIntegrationBindingRef: binding.sandboxIntegrationBindingRef,
    policyIntent,
    storage,
    createInput: structuredClone(create.input),
  });
}

/** Creates the Sandbox of one Turn over the standing `sandbox` object. */
export function createTurnSandbox(
  objectExchange: NanoHostObjectExchange | undefined,
  {
    targetId,
    signal,
    ...input
  }: Parameters<typeof buildTurnSandboxObjectSpec>[0] & {
    readonly targetId: string;
    readonly signal: AbortSignal;
  }
): Promise<Record<string, unknown>> {
  if (!objectExchange)
    throw new Error('NanoHost object exchange is unavailable for sandbox.create.');
  return objectExchange.startSandboxObject({
    spec: buildTurnSandboxObjectSpec(input),
    ...{ targetId, signal },
  });
}

/** Executes one Turn Sandbox lifecycle operation of an existing Sandbox (R3, R4, R6, R10). */
export async function executeTurnSandboxObject(
  objectExchange: NanoHostObjectExchange | undefined,
  operation: TurnSandboxObjectOperation,
  input: {
    readonly identity: Pick<ControlBackendSessionResult, 'backendSessionId' | 'packageSnapshotId'>;
    readonly attemptId: string;
    readonly originPhysicalEpoch: string;
    readonly targetId?: string | undefined;
    readonly requestId: string;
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
  if (operation === 'bridge.open') {
    return objectExchange.awaitSandboxBridgeOpen({
      incarnationId,
      ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }
  if (operation === 'bridge.close') {
    const result = await objectExchange.closeSandboxBridge({
      incarnationId,
      sandboxId: incarnationId,
      ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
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
    ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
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
