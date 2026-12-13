import { nanoHostIncarnationIdFromBackendSessionId } from '@openkit/protocol';
import {
  HostTransferCollectSpecSchema,
  HostTransferExportSpecSchema,
  HostTransferImportSpecSchema,
  type HostTransferObjectSpec,
} from '@openkit/worker-protocol';
import type {
  HostTransferCollectChecks,
  HostTransferImportPayload,
  NanoHostObjectExchange,
} from './nanohost-object-exchange.js';
import type { WorkerBackendSessionRecord } from './worker-backend-session-records.js';

/** Transfer operations carried as `transfer` desired objects with object-bound byte streams (R6). */
export type TurnTransferObjectOperation = 'reference.import' | 'file.export' | 'workspace.collect';

/** Returns whether an operation is owned by the `transfer` object kind. */
export function isTurnTransferObjectOperation(
  operation: string
): operation is TurnTransferObjectOperation {
  return (
    operation === 'reference.import' ||
    operation === 'file.export' ||
    operation === 'workspace.collect'
  );
}

/** Builds an immutable secret-free `HostTransferObjectSpec` plus optional live ephemeral byte providers (R6). */
export function buildTurnTransferObjectInput(
  operation: TurnTransferObjectOperation,
  input: {
    readonly identity: Pick<WorkerBackendSessionRecord, 'backendSessionId' | 'packageSnapshotId'>;
    readonly attemptId: string;
    readonly carriage: Readonly<Record<string, unknown>>;
  }
): {
  readonly spec: HostTransferObjectSpec;
  readonly importPayload?: HostTransferImportPayload | undefined;
  readonly collectChecks?: HostTransferCollectChecks | undefined;
} {
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(input.identity.backendSessionId);
  const raw = input.carriage;

  if (operation === 'reference.import') {
    const slot = String(raw.slot ?? '');
    const entryKind = raw.entryKind === 'directory' ? 'directory' : 'file';
    const credentialSlot = slot === 'runtime-credential' || slot === 'runtime-credential-replace';
    const hasProviderBinding = raw.providerBinding !== undefined;
    const byteLength = typeof raw.byteLength === 'number' ? raw.byteLength : undefined;
    const sha256 = typeof raw.sha256 === 'string' ? raw.sha256 : undefined;
    const executable = typeof raw.executable === 'boolean' ? raw.executable : undefined;
    // Secrets, raw bytes, providerBinding, and credential content digests NEVER enter durable spec_json (R6).
    const spec = HostTransferImportSpecSchema.parse({
      operation: 'import',
      incarnationId,
      sandboxId:
        typeof raw.sandboxId === 'string' && raw.sandboxId.length > 0
          ? raw.sandboxId
          : incarnationId,
      attachmentGeneration: Number(raw.attachmentGeneration),
      slot,
      relativePath: String(raw.relativePath ?? ''),
      entryKind,
      ...(entryKind === 'file' && executable !== undefined ? { executable } : {}),
      ...(entryKind === 'file' && byteLength !== undefined ? { byteLength } : {}),
      ...(entryKind === 'file' && !credentialSlot && sha256 ? { sha256 } : {}),
      ...(credentialSlot ? { credentialSlot: true } : {}),
      ...(hasProviderBinding ? { hasProviderBinding: true } : {}),
    });
    const rawBody = raw.body;
    const body = Buffer.isBuffer(rawBody)
      ? rawBody
      : rawBody instanceof Uint8Array
        ? Buffer.from(rawBody)
        : undefined;
    const source =
      raw.source &&
      typeof raw.source === 'object' &&
      typeof (raw.source as { readonly open?: unknown }).open === 'function'
        ? (raw.source as { readonly open: (signal: AbortSignal) => AsyncIterable<Uint8Array> })
        : undefined;
    const importPayload: HostTransferImportPayload = {
      entryKind,
      ...(executable !== undefined ? { executable } : {}),
      ...(byteLength !== undefined ? { byteLength } : {}),
      ...(sha256 ? { sha256 } : {}),
      ...(body ? { body } : {}),
      ...(source ? { source } : {}),
      ...(hasProviderBinding
        ? { providerBinding: raw.providerBinding as Readonly<Record<string, unknown>> }
        : {}),
    };
    return { spec, importPayload };
  }

  if (operation === 'file.export') {
    const purpose = raw.purpose === 'artifact-submission' ? 'artifact-submission' : 'terminal';
    const spec = HostTransferExportSpecSchema.parse({
      operation: 'export',
      incarnationId,
      sandboxId:
        typeof raw.sandboxId === 'string' && raw.sandboxId.length > 0
          ? raw.sandboxId
          : incarnationId,
      slot: String(raw.slot ?? ''),
      relativePath: String(raw.relativePath ?? ''),
      presence: raw.presence === 'optional' ? 'optional' : 'required',
      purpose,
      maxByteLength: Number(raw.maxByteLength),
      ...(typeof raw.terminalBarrierProved === 'boolean'
        ? { terminalBarrierProved: raw.terminalBarrierProved }
        : {}),
      ...(typeof raw.finalStatusAccepted === 'boolean'
        ? { finalStatusAccepted: raw.finalStatusAccepted }
        : {}),
      ...(typeof raw.submissionRequestId === 'string' && raw.submissionRequestId.length > 0
        ? { submissionRequestId: raw.submissionRequestId }
        : {}),
      ...(typeof raw.turnId === 'string' && raw.turnId.length > 0 ? { turnId: raw.turnId } : {}),
      ...(typeof raw.launchId === 'string' && raw.launchId.length > 0
        ? { launchId: raw.launchId }
        : {}),
      ...(typeof raw.packageSnapshotId === 'string' && raw.packageSnapshotId.length > 0
        ? { packageSnapshotId: raw.packageSnapshotId }
        : { packageSnapshotId: input.identity.packageSnapshotId }),
      ...(typeof raw.leaseId === 'string' && raw.leaseId.length > 0
        ? { leaseId: raw.leaseId }
        : { leaseId: input.attemptId }),
      ...(typeof raw.backendSessionId === 'string' && raw.backendSessionId.length > 0
        ? { backendSessionId: raw.backendSessionId }
        : { backendSessionId: input.identity.backendSessionId }),
    });
    return { spec };
  }

  // workspace.collect: separate ephemeral checkValues (runtimeEnv + loopbackDigests) out of durable spec (R6).
  const rawCheckValues = raw.checkValues;
  const collectChecks: HostTransferCollectChecks | undefined =
    rawCheckValues && typeof rawCheckValues === 'object' && !Array.isArray(rawCheckValues)
      ? {
          runtimeEnv: Array.isArray((rawCheckValues as { runtimeEnv?: unknown }).runtimeEnv)
            ? ((rawCheckValues as { runtimeEnv: unknown[] }).runtimeEnv.map(String) as string[])
            : [],
          loopbackDigests: Array.isArray(
            (rawCheckValues as { loopbackDigests?: unknown }).loopbackDigests
          )
            ? ((rawCheckValues as { loopbackDigests: unknown[] }).loopbackDigests.map(
                String
              ) as string[])
            : [],
        }
      : undefined;
  const knownCollectKeys = new Set([
    'mode',
    'storageRef',
    'scopeDigest',
    'attachmentGeneration',
    'sandboxId',
    'workSlot',
    'collectionId',
    'acceptedBase',
    'previousHead',
    'checkValues',
    'attemptNonce',
    'requestId',
    'incarnationId',
    'backendSessionId',
    'packageSnapshotId',
    'leaseId',
  ]);
  const extraEntries = Object.entries(raw).filter(([key]) => !knownCollectKeys.has(key));
  const spec = HostTransferCollectSpecSchema.parse({
    operation: 'collect',
    incarnationId,
    sandboxId:
      typeof raw.sandboxId === 'string' && raw.sandboxId.length > 0 ? raw.sandboxId : incarnationId,
    mode: raw.mode === 'baseline' ? 'baseline' : 'capture',
    storageRef: String(raw.storageRef ?? ''),
    scopeDigest: String(raw.scopeDigest ?? ''),
    attachmentGeneration: Number(raw.attachmentGeneration),
    workSlot: String(raw.workSlot ?? ''),
    collectionId: String(raw.collectionId ?? ''),
    acceptedBase:
      raw.acceptedBase && typeof raw.acceptedBase === 'object' && !Array.isArray(raw.acceptedBase)
        ? (raw.acceptedBase as Record<string, unknown>)
        : null,
    lastCaptured:
      raw.previousHead && typeof raw.previousHead === 'object' && !Array.isArray(raw.previousHead)
        ? (raw.previousHead as Record<string, unknown>)
        : null,
    hasCredentialChecks: collectChecks !== undefined,
    attemptNonce:
      typeof raw.attemptNonce === 'string' && raw.attemptNonce.length > 0
        ? raw.attemptNonce
        : input.attemptId,
    ...(extraEntries.length > 0 ? { extraCommand: Object.fromEntries(extraEntries) } : {}),
  });
  return { spec, ...(collectChecks ? { collectChecks } : {}) };
}

/** Executes one Turn transfer operation (`reference.import`, `file.export`, `workspace.collect`) over the object exchange. */
export async function executeTurnTransferObject(
  objectExchange: NanoHostObjectExchange | undefined,
  operation: TurnTransferObjectOperation,
  input: {
    readonly identity: Pick<WorkerBackendSessionRecord, 'backendSessionId' | 'packageSnapshotId'>;
    readonly attemptId: string;
    readonly requestId: string;
    readonly carriage: Readonly<Record<string, unknown>>;
    readonly authorize?: (() => void | Promise<void>) | undefined;
    readonly beforeDelivery?:
      | (() => Promise<() => void> | (() => void) | Promise<void> | void)
      | undefined;
    readonly consumeResult?:
      | ((value: Readonly<Record<string, unknown>>) => Promise<void>)
      | undefined;
    readonly deliveryDeadlineUnixMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<Record<string, unknown>> {
  if (!objectExchange) {
    throw new Error(`NanoHost object exchange is unavailable for ${operation}.`);
  }
  const built = buildTurnTransferObjectInput(operation, {
    identity: input.identity,
    attemptId: input.attemptId,
    carriage: input.carriage,
  });
  return objectExchange.runTransferObject({
    objectId: input.requestId,
    operation,
    spec: built.spec,
    ...(built.importPayload ? { importPayload: built.importPayload } : {}),
    ...(built.collectChecks ? { collectChecks: built.collectChecks } : {}),
    ...(input.authorize ? { authorize: input.authorize } : {}),
    ...(input.beforeDelivery ? { beforeDelivery: input.beforeDelivery } : {}),
    ...(input.consumeResult ? { consumeResult: input.consumeResult } : {}),
    ...(input.deliveryDeadlineUnixMs !== undefined
      ? { deliveryDeadlineUnixMs: input.deliveryDeadlineUnixMs }
      : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}
