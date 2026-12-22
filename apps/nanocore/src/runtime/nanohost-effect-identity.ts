import { createHash } from 'node:crypto';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { compareCodeUnits, nanoHostIncarnationIdFromBackendSessionId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { commandInputHash } from '../storage/control-store-input.js';
import type { WorkerBackendSessionRecord } from './worker-backend-session-records.js';

export const NANOHOST_SANDBOX_DELETE_OPERATION = 'sandbox.delete' as const;

/** Definite local refusal of this exact effect before it enters the object exchange. */
export class NanoHostEffectNotEnqueuedError extends Error {
  /** Creates a correlated refusal; timeouts and transport failures never use this proof. */
  public constructor(
    public readonly operation: string,
    public readonly requestId: string,
    message = `NanoHost effect ${operation} was not admitted.`
  ) {
    super(message);
  }
}

/** Standing Sandbox lifecycle operations owned by the `sandbox` object (compare.md Correction 1). */
export const NANOHOST_SANDBOX_OBJECT_OPERATIONS = [
  'sandbox.create',
  'bridge.open',
  'bridge.close',
  NANOHOST_SANDBOX_DELETE_OPERATION,
] as const;

export type NanoHostSandboxObjectOperation = (typeof NANOHOST_SANDBOX_OBJECT_OPERATIONS)[number];

/** Returns whether an operation is owned by the standing Sandbox incarnation object. */
export function isNanoHostSandboxObjectOperation(
  operation: string
): operation is NanoHostSandboxObjectOperation {
  return (NANOHOST_SANDBOX_OBJECT_OPERATIONS as readonly string[]).includes(operation);
}

/** All fixed NanoHost operation names used for deterministic object and effect identity derivation. */
export type NanoHostEffectIdentityOperation =
  | 'reference.import'
  | 'file.export'
  | 'workspace.collect'
  | 'image.acquire'
  | 'image.build'
  | 'image.inspect'
  | 'sandbox.create'
  | 'sandbox.delete'
  | 'bridge.open'
  | 'bridge.close'
  | 'storage.inspect'
  | 'storage.purge';

/** Deterministic derived identity and canonical input for one NanoHost operation. */
export interface DerivedNanoHostEffectRequest<
  Op extends NanoHostEffectIdentityOperation = NanoHostEffectIdentityOperation,
> {
  readonly kind: Op;
  readonly requestId: string;
  readonly input: Readonly<Record<string, unknown>>;
}

/** Derives one fixed NanoHost effect request from its original environment command. */
export function workerEnvironmentEffectRequestId(
  commandRequestId: string,
  operation: NanoHostEffectIdentityOperation
): string {
  if (
    typeof commandRequestId !== 'string' ||
    commandRequestId.length < 1 ||
    commandRequestId.length > 4096
  )
    throw new Error('NanoHost command request is invalid.');
  return createHash('sha256').update(`${operation}\0${commandRequestId}`, 'utf8').digest('hex');
}

declare const nanoHostCreatorSession: unique symbol;

/**
 * The original creator of one Sandbox incarnation, produced only by `readNanoHostCreatorForSession`.
 * The incarnation's Delete is addressed by this record, never by the member that acts on it.
 */
export type NanoHostCreatorSession = WorkerBackendSessionRecord & {
  readonly [nanoHostCreatorSession]: true;
};

/**
 * Re-derives the complete fixed-effect identity shared by dispatch and retained-delivery correlation.
 *
 * @param identity Immutable backend attempt and package identity.
 * @param attemptId Exact execution attempt owning that attempt.
 * @param operation Fixed NanoHost effect.
 * @param input Canonical operation input, before wire projection.
 * @returns The unchanged command input and deterministic request identity; derivation grants no dispatch authority.
 */
export function createNanoHostEffectRequest(
  identity: Pick<
    NanoHostCreatorSession,
    'backendSessionId' | 'packageSnapshotId' | 'attemptId' | typeof nanoHostCreatorSession
  >,
  attemptId: string,
  operation: 'sandbox.delete',
  input: Readonly<Record<string, unknown>>
): DerivedNanoHostEffectRequest<'sandbox.delete'>;
export function createNanoHostEffectRequest<
  Op extends Exclude<NanoHostEffectIdentityOperation, 'sandbox.delete'>,
>(
  identity: Pick<WorkerBackendSessionRecord, 'backendSessionId' | 'packageSnapshotId'>,
  attemptId: string,
  operation: Op,
  input: Readonly<Record<string, unknown>>
): DerivedNanoHostEffectRequest<Op>;
export function createNanoHostEffectRequest(
  identity: Pick<WorkerBackendSessionRecord, 'backendSessionId' | 'packageSnapshotId'> & {
    readonly attemptId?: string;
  },
  attemptId: string,
  operation: NanoHostEffectIdentityOperation,
  input: Readonly<Record<string, unknown>>
): DerivedNanoHostEffectRequest {
  // Both leaseId keys are retained bytes: Rust reconstructs the Create key and stores its attempt.
  // The incarnation's Delete carries its creator's lease; a member's lease would name another ID.
  if (operation === 'sandbox.delete' && identity.attemptId !== attemptId)
    throw new Error('NanoHost Delete identity must come from the original creator.');
  const { attemptId: _attemptId, ...carriedInput } = input;
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId);
  if (
    [carriedInput.sandboxId, carriedInput.incarnationId, carriedInput.backendSessionId].some(
      (value) => value !== undefined && value !== incarnationId
    )
  )
    throw new Error('NanoHost command does not name the original Sandbox incarnation.');
  const commandInput =
    operation === 'bridge.open' || operation === 'image.inspect'
      ? carriedInput
      : {
          backendSessionId: identity.backendSessionId,
          leaseId: attemptId,
          packageSnapshotId: identity.packageSnapshotId,
          ...carriedInput,
          ...(operation === 'bridge.close' || operation === 'sandbox.delete'
            ? {
                incarnationId,
              }
            : {}),
        };
  // Request lineage is retained; credential integrity and comparison material
  // stays in private carriage and must not become a secret fingerprint.
  const privateKeys =
    operation === 'reference.import' &&
    ['runtime-credential', 'runtime-credential-replace'].includes(String(commandInput.slot))
      ? new Set(['body', 'source', 'sha256', 'byteLength'])
      : operation === 'workspace.collect'
        ? new Set(['checkValues'])
        : null;
  const identityInput = privateKeys
    ? Object.fromEntries(Object.entries(commandInput).filter(([key]) => !privateKeys.has(key)))
    : commandInput;
  const requestId = createHash('sha256')
    .update(
      stableNanoHostEffectJson({
        backendSessionId: identity.backendSessionId,
        input: identityInput,
        leaseId: attemptId,
        operation,
        packageSnapshotId: identity.packageSnapshotId,
      })
    )
    .digest('hex');
  return { input: commandInput, kind: operation, requestId };
}

/**
 * Derives one member's fixed-effect request; the incarnation's Delete is keyed by its original creator.
 *
 * @param identity Acting member's backend and package identity.
 * @param attemptId Acting member's execution attempt.
 * @param operation Fixed NanoHost effect.
 * @param input Canonical operation input, before wire projection.
 * @param readCreator Reads the acting member's original creator; called only for a Delete.
 * @returns The request of `createNanoHostEffectRequest`; a Delete without a creator throws.
 */
/** Derives the creator-keyed Sandbox stop request ID at Sandbox creation time for `HostSandboxObjectSpec`. */
export function deriveNanoHostSandboxDeleteRequestId(
  identity: Pick<WorkerBackendSessionRecord, 'backendSessionId' | 'packageSnapshotId'>,
  attemptId: string,
  sandboxId: string
): string {
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId);
  const commandInput = {
    backendSessionId: identity.backendSessionId,
    incarnationId,
    leaseId: attemptId,
    packageSnapshotId: identity.packageSnapshotId,
    sandboxId,
  };
  return sha256Hex(
    stableNanoHostEffectJson({
      backendSessionId: identity.backendSessionId,
      input: commandInput,
      leaseId: attemptId,
      operation: 'sandbox.delete',
      packageSnapshotId: identity.packageSnapshotId,
    })
  );
}

export function createNanoHostMemberEffectRequest<Op extends NanoHostEffectIdentityOperation>(
  identity: Pick<WorkerBackendSessionRecord, 'backendSessionId' | 'packageSnapshotId'>,
  attemptId: string,
  operation: Op,
  input: Readonly<Record<string, unknown>>,
  readCreator: () => NanoHostCreatorSession | null
): DerivedNanoHostEffectRequest<Op> {
  if (operation !== 'sandbox.delete') {
    return createNanoHostEffectRequest(
      identity,
      attemptId,
      operation as Exclude<NanoHostEffectIdentityOperation, 'sandbox.delete'>,
      input
    ) as DerivedNanoHostEffectRequest<Op>;
  }
  const creator = readCreator();
  if (!creator) throw new Error('NanoHost Delete has no original Sandbox creator.');
  return createNanoHostEffectRequest(creator, creator.attemptId, 'sandbox.delete', {
    ...input,
    attemptId: creator.attemptId,
  }) as DerivedNanoHostEffectRequest<Op>;
}

/** Identifies the first image operation from the immutable Worker package and anchor. */
export function createNanoHostInitialImageRequest(
  identity: Pick<WorkerBackendSessionRecord, 'backendSessionId' | 'packageSnapshotId'>,
  attemptId: string,
  pkg: AgentEnvironmentPackage
): { readonly kind: 'image.acquire' | 'image.build'; readonly requestId: string } {
  const image = pkg.runtime.environment
    ? { kind: 'reference' as const, ref: pkg.runtime.environment.imageDigest }
    : pkg.runtime.image;
  if (image.kind === 'reference')
    return {
      kind: 'image.acquire',
      requestId: createNanoHostEffectRequest(identity, attemptId, 'image.acquire', {
        imageReference: image.ref,
      }).requestId!,
    };
  return {
    kind: 'image.build',
    requestId: createNanoHostEffectRequest(identity, attemptId, 'image.build', {
      arguments: image.arguments,
      argumentsDigest: image.argumentsDigest,
      contextDigest: image.contextDigest,
      contextRef: image.contextRef,
      dockerfile: image.input.content,
      dockerfileDigest: image.input.digest,
      egress: image.egress,
      layerLimit: image.layerLimit,
      outputLimitBytes: image.outputLimitBytes,
      timeLimitSeconds: image.timeLimitSeconds,
    }).requestId!,
  };
}

/** Serializes deterministic request identity input with recursive key ordering. */
export function stableNanoHostEffectJson(value: unknown): string {
  if (typeof value === 'number' && !Number.isSafeInteger(value))
    throw new TypeError('NanoHost effect numbers must be safe integers.');
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableNanoHostEffectJson(item)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => compareCodeUnits(left, right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableNanoHostEffectJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export { nanoHostIncarnationIdFromBackendSessionId };

/** Derives the journal digest of the exact same-Epoch Delete for the original binding. */
export function nanoHostExactDeleteDigest(
  binding: Pick<WorkerBackendSessionRecord, 'backendSessionId' | 'originPhysicalEpoch'>
): string {
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(binding.backendSessionId);
  return commandInputHash({
    state: 'deleted',
    proofKind: 'exact',
    incarnationId,
    sandboxId: incarnationId,
    originPhysicalEpoch: binding.originPhysicalEpoch,
    observingPhysicalEpoch: binding.originPhysicalEpoch,
  });
}

/**
 * Computes the canonical fixed-effect result digest, normalizing exact Sandbox Delete receipts
 * to their closed 6-field proof tuple so additive writerObservation/requestId fields do not break
 * exact-delete digest correlation (DA-2, S12/S13).
 */
export function nanoHostFixedEffectResultDigest(
  operation: string,
  value: Readonly<Record<string, unknown>>
): string {
  const { resourceSummary: _diagnostic, stagingPath: _temporary, ...rest } = value;
  if (operation === 'sandbox.delete' && value.state === 'deleted' && value.proofKind === 'exact') {
    return commandInputHash({
      state: value.state,
      proofKind: value.proofKind,
      incarnationId: value.incarnationId,
      sandboxId: value.sandboxId,
      originPhysicalEpoch: value.originPhysicalEpoch,
      observingPhysicalEpoch: value.observingPhysicalEpoch,
    });
  }
  return commandInputHash(rest);
}
