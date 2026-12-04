import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import type {
  NanoHostEffectOperation,
  NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import type { WorkerBackendSessionRecord } from './worker-backend-session-records.js';
import type { WorkerStoragePlacementRecord } from './worker-storage-binding-records.js';

/**
 * Re-derives the complete fixed-effect identity shared by dispatch and retained-delivery correlation.
 *
 * @param identity Immutable backend attempt and package identity.
 * @param attemptId Exact execution attempt owning that attempt.
 * @param operation Fixed NanoHost effect.
 * @param input Ordinary operation input, before committed placement and wire correlation are added.
 * @param placement Exact committed A4 record for wire carriage after hashing.
 * @returns Command input and deterministic request identity; carriage and derivation grant no dispatch authority.
 */
export function createNanoHostEffectRequest(
  identity: Pick<WorkerBackendSessionRecord, 'backendSessionId' | 'packageSnapshotId'>,
  attemptId: string,
  operation: NanoHostEffectOperation,
  input: Readonly<Record<string, unknown>>,
  placement?: WorkerStoragePlacementRecord
): NanoHostSessionEffectRequest {
  if (Object.hasOwn(input, 'placement'))
    throw new Error('Committed placement must not enter the ordinary effect identity input.');
  const carriesPlacement =
    operation === 'sandbox.create' ||
    operation === 'bridge.open' ||
    operation === 'bridge.close' ||
    operation === 'sandbox.delete';
  const carriesAddress =
    operation === 'bridge.close' ||
    operation === 'sandbox.delete' ||
    operation === 'reference.import' ||
    operation === 'file.export' ||
    operation === 'workspace.collect';
  if (placement && !carriesPlacement && !carriesAddress)
    throw new Error('This NanoHost effect has no committed placement carriage.');
  const { attemptId: _attemptId, ...carriedInput } = input;
  const commandInput =
    operation === 'bridge.open' || operation === 'image.inspect'
      ? carriedInput
      : {
          backendSessionId: identity.backendSessionId,
          leaseId: attemptId,
          packageSnapshotId: identity.packageSnapshotId,
          ...carriedInput,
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
  const requestId = sha256Hex(
    stableNanoHostEffectJson({
      backendSessionId: identity.backendSessionId,
      input: identityInput,
      leaseId: attemptId,
      operation,
      packageSnapshotId: identity.packageSnapshotId,
    })
  );
  // Retained correlation uses ordinary inputs. The wire selector uses the original provider address.
  return {
    input: {
      ...commandInput,
      ...(placement && carriesAddress ? { sandboxId: placement.providerAddress } : {}),
      ...(placement && carriesPlacement ? { placement } : {}),
    },
    kind: operation,
    requestId,
  };
}

/**
 * Commits to the ordinary prepared Create command P, not selected fields, wire metadata or SDK bytes.
 * @param commandInput The closed input returned by createNanoHostEffectRequest before carriage.
 * @returns The ASTRA-C1 SHA-256 commitment using the existing recursive ordering and array order.
 * @throws If correlation or committed placement has already been appended.
 */
export function nanoHostSandboxCreatePayloadDigest(
  commandInput: Readonly<Record<string, unknown>>
): string {
  if (Object.hasOwn(commandInput, 'placement') || Object.hasOwn(commandInput, 'requestId'))
    throw new Error('Sandbox Create payload requires ordinary pre-carriage command input.');
  return `sha256:${sha256Hex(stableNanoHostEffectJson(commandInput))}`;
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

/** Returns the ordinary bridge-close and Delete input used by production and recovery, never the provider address. */
export function nanoHostCleanupEffectInput(
  identity: Pick<WorkerBackendSessionRecord, 'backendSessionId'>,
  attemptId: string
): { readonly attemptId: string; readonly sandboxId: string } {
  return { attemptId, sandboxId: nanoHostSandboxIdFromBackendSessionId(identity.backendSessionId) };
}

/** Requires a non-empty bounded opaque identity. */
export function requireNanoHostOpaqueIdentity(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512) {
    throw new Error(`NanoHost ${label} is invalid.`);
  }
  return value;
}

/** Recovers the embedded Core Sandbox correlation from one backend attempt identity, not a provider address. */
export function nanoHostSandboxIdFromBackendSessionId(backendSessionId: string): string {
  if (!/^nh-[0-9a-f]{16}-[0-9a-f]{16}$/.test(backendSessionId)) {
    throw new Error('NanoHost backend session identity is invalid.');
  }
  return backendSessionId.slice(0, 19);
}
