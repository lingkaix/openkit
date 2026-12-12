import { createHash } from 'node:crypto';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { compareCodeUnits, isEntityId } from '@openkit/protocol';
import { commandInputHash } from '../storage/control-store-input.js';
import type {
  NanoHostEffectOperation,
  NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import type { WorkerBackendSessionRecord } from './worker-backend-session-records.js';

/** Derives one fixed NanoHost effect request from its original environment command. */
export function workerEnvironmentEffectRequestId(
  commandRequestId: string,
  operation: NanoHostEffectOperation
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
): NanoHostSessionEffectRequest;
export function createNanoHostEffectRequest(
  identity: Pick<WorkerBackendSessionRecord, 'backendSessionId' | 'packageSnapshotId'>,
  attemptId: string,
  operation: Exclude<NanoHostEffectOperation, 'sandbox.delete'>,
  input: Readonly<Record<string, unknown>>
): NanoHostSessionEffectRequest;
export function createNanoHostEffectRequest(
  identity: Pick<WorkerBackendSessionRecord, 'backendSessionId' | 'packageSnapshotId'> & {
    readonly attemptId?: string;
  },
  attemptId: string,
  operation: NanoHostEffectOperation,
  input: Readonly<Record<string, unknown>>
): NanoHostSessionEffectRequest {
  // Both leaseId keys are retained bytes: Rust reconstructs the Create key and stores its attempt.
  // The incarnation's Delete carries its creator's lease; a member's lease would name another ID.
  if (operation === 'sandbox.delete' && identity.attemptId !== attemptId)
    throw new Error('NanoHost Delete identity must come from the original creator.');
  const { attemptId: _attemptId, ...carriedInput } = input;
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
                incarnationId: nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId),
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
export function createNanoHostMemberEffectRequest(
  identity: Pick<WorkerBackendSessionRecord, 'backendSessionId' | 'packageSnapshotId'>,
  attemptId: string,
  operation: NanoHostEffectOperation,
  input: Readonly<Record<string, unknown>>,
  readCreator: () => NanoHostCreatorSession | null
): NanoHostSessionEffectRequest {
  if (operation !== 'sandbox.delete')
    return createNanoHostEffectRequest(identity, attemptId, operation, input);
  const creator = readCreator();
  if (!creator) throw new Error('NanoHost Delete has no original Sandbox creator.');
  return createNanoHostEffectRequest(creator, creator.attemptId, operation, {
    ...input,
    attemptId: creator.attemptId,
  });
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

/**
 * Reads the full Sandbox incarnation retained in the original Native backend binding.
 * The suffix distinguishes per-package sessions that use the same physical Sandbox.
 */
export function nanoHostIncarnationIdFromBackendSessionId(backendSessionId: string): string {
  const separator = backendSessionId.lastIndexOf('-');
  const incarnationId = backendSessionId.slice(0, separator);
  if (
    !isEntityId('sbxi', incarnationId) ||
    !/^[0-9a-f]{16}$/.test(backendSessionId.slice(separator + 1))
  )
    throw new Error('NanoHost backend session identity is invalid.');
  return incarnationId;
}

/** Produces the per-package attempt identity for one admitted Sandbox incarnation. */
export function nanoHostBackendSessionId(incarnationId: string, packageSnapshotId: string): string {
  if (!isEntityId('sbxi', incarnationId))
    throw new Error('NanoHost Sandbox incarnation identity is invalid.');
  const suffix = createHash('sha256').update(packageSnapshotId).digest('hex').slice(0, 16);
  return `${incarnationId}-${suffix}`;
}

/** Projects the OpenShell v1 locator from a full incarnation. The locator confers no authority. */
export function nanoHostSandboxId(incarnationId: string): string {
  if (!isEntityId('sbxi', incarnationId))
    throw new Error('NanoHost Sandbox incarnation identity is invalid.');
  const hash = createHash('sha256')
    .update('openkit/openshell-sandbox-name/v1\0')
    .update(incarnationId)
    .digest();
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let name = 'nh-';
  let group = 0;
  let bits = 0;
  for (const byte of hash.subarray(0, 10)) {
    group = (group << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      name += alphabet[(group >>> bits) & 31];
    }
  }
  return name;
}

/** Projects the provider locator of the original incarnation retained by this backend attempt. */
export function nanoHostSandboxIdFromBackendSessionId(backendSessionId: string): string {
  return nanoHostSandboxId(nanoHostIncarnationIdFromBackendSessionId(backendSessionId));
}

/** Derives the journal digest of the exact same-Epoch Delete for the original binding. */
export function nanoHostExactDeleteDigest(
  binding: Pick<WorkerBackendSessionRecord, 'backendSessionId' | 'originPhysicalEpoch'>
): string {
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(binding.backendSessionId);
  return commandInputHash({
    state: 'deleted',
    proofKind: 'exact',
    incarnationId,
    sandboxId: nanoHostSandboxId(incarnationId),
    originPhysicalEpoch: binding.originPhysicalEpoch,
    observingPhysicalEpoch: binding.originPhysicalEpoch,
  });
}
