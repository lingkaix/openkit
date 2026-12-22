import { Buffer } from 'node:buffer';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { addAbortListener, once } from 'node:events';
import { open } from 'node:fs/promises';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { Http2ServerResponse, constants as http2Constants } from 'node:http2';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import type { ReleaseBuildIdentity } from '@openkit/app-api-schemas';
import { WorkerCredentialBindingsSchema } from '@openkit/config-schema';
import type { NanoHostCleanupCarriage } from '@openkit/protocol';
import {
  ActorRefSchema,
  canonicalJsonText,
  isEntityId,
  REFERENCE_IMPORT_SELECTOR_HEADERS,
} from '@openkit/protocol';
import {
  createPrivateTree,
  ensureCanonicalDirectoryAsync,
  movePrivateTree,
  removePrivateTree,
} from '@openkit/storage';
import {
  canonicalWorkerLiveReport,
  HarnessCommandBodySchemas,
  HarnessResultEnvelopeReaderSchema,
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
  WORKER_LIVE_STEER_FEATURE,
} from '@openkit/worker-protocol';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { asApiError } from '../api-errors.js';
import type { AuthVariables } from '../auth/middleware.js';
import {
  isNanoHostPhysicalConnectionContext,
  type NanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { WorkerControlGatewayError } from '../operation-error.js';
import type { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  type CoreWriteRouteKind,
  projectOutcomeForRoute,
  type RouteResponseWritability,
} from '../storage/core-write-outcomes.js';
import { deadlineFromTimeoutMs } from '../storage/core-write-time.js';
import type { CoreDb } from '../storage/db.js';
import { readNanoHostObservationAsync } from '../storage/nanohost-observation-reader.js';
import {
  type AdmittedNanoHostTransportStorage,
  NanoHostAcknowledgementUnavailable,
  NanoHostClassifiedWriteError,
  type RetirementInspectionIntent,
  RetirementInspectionReceiptSchema,
  transitionAdmittedNanoHostRuntimeTarget,
} from '../storage/nanohost-transport-owner.js';
import {
  type HostTenureBinding,
  parseCoreImageIntentAdmissionResult,
  readClassifiedWriteInputDigest,
} from '../storage/nanohost-transport-utils.js';
import type { StorageResult } from '../storage/storage-owner.js';
import { readHarnessAdapterIdOffMain } from '../storage/worker-backend-session-storage-ops.js';
import { publishCoreJournal } from './core-journal-owner.js';
import {
  decodeExecutionJournalInvocation,
  executionJournalProcessWitness,
} from './execution-journal.js';
import type { ExecutionStepRef } from './execution-step-journal.js';
import {
  type AdmittedNanoHostHarnessTurnLifecycle,
  dispatchNanoHostHarnessOperation,
  markNanoHostHarnessOperationUnknown,
  NANO_HOST_HARNESS_RESULT_BUDGET_MS,
  type NanoHostHarnessCommand,
  type NanoHostHarnessResult,
  type NanoHostHarnessResultSettlement,
  settleNanoHostHarnessOperation,
} from './nanohost-harness.js';
import {
  createNanoHostObjectExchange,
  type DurableStorageWriterHoldSnapshot,
  type NanoHostExchangeReadiness,
  type NanoHostObjectExchange,
  NanoHostObjectExchangeError,
  type NanoHostObjectTransferImportStream,
  validateImageSettlementRequestId,
  validatePreparedImageAdmission,
  type WorkerImageSettlement,
  WorkerImageSettlementConflict,
  WorkerImageSettlementDeferred,
  type WorkerImageSettlementIdentity,
  WorkerImageSettlementSchema,
} from './nanohost-object-exchange.js';
import {
  isNanoHostReadyObservation,
  type NanoHostRuntimeTargetRecord,
  readNanoHostRuntimeTargetOffMain,
  requireNanoHostPhysicalEpoch,
} from './nanohost-runtime-target.js';
import { WorkerProviderEffectIntentSchema } from './provider-credential-binding.js';
import {
  requireCompatibleWorkerContract,
  WorkerReleaseIncompatibleError,
} from './worker-contract-check.js';
import {
  type NanoHostFileImportSource,
  WorkerSandboxPolicyIntentSchema,
} from './worker-governance-backend.js';
import { sameWorkspaceSnapshot, WorkspaceSnapshotPairSchema } from './workspace-collect-wire.js';

export { requireCompatibleWorkerContract, WorkerReleaseIncompatibleError };

/** Validated 64-character lowercase SHA-256 hex digest for Host receipt store identities. */
export const NanoHostSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/** Closed Host storage evidence reported on definite Sandbox Create failure. */
export type CreateReceiptStorageEvidence = {
  readonly kind: 'not_touched' | 'prior_available' | 'detached_available' | 'unusable';
};

/** Settled Sandbox Create receipt outcome delivered by Host object inventory. */
export type CreateReceiptOutcome =
  | { readonly kind: 'created'; readonly outcomeDigest: string }
  | {
      readonly kind: 'effect_failed';
      readonly outcomeDigest: string;
      readonly storageEvidence: CreateReceiptStorageEvidence;
    };

/** Pending Sandbox Create receipt subject awaiting settlement or unproved hold. */
export interface CreateReceiptRecoveryQuery {
  readonly requestId: string;
  accept(outcome: CreateReceiptOutcome): Promise<void>;
  hold(status: 'admitted' | 'absent' | 'retired' | 'unknown'): Promise<void>;
}

/** Reader for retained Sandbox Create receipts awaiting Host outcome settlement. */
export type ReadCreateReceiptRecovery = (input: {
  readonly coreDb: CoreDb;
  readonly target: NanoHostReadinessRuntimeTarget;
  readonly currentPhysicalEpoch: string;
  readonly exactRequestId: string;
  readonly retained: readonly { readonly requestId: string; readonly attemptId: string }[];
  readonly seen: Set<string>;
  readonly budget: number;
}) => Promise<{ readonly queries: readonly CreateReceiptRecoveryQuery[] }>;

const CONTROL_BODY_MAX_BYTES = 1024 * 1024;
/** Exact outer-session inference request ceiling preserved from its semantic owner. */
const INFERENCE_BODY_MAX_BYTES = 2 * 1024 * 1024;
/** Per-request capability body ceiling, independent of the family DATA reservation. */
const CAPABILITY_BODY_MAX_BYTES = 512 * 1024;
/** Exact V1 maximum for one file-data body. */
const FILE_DATA_MAX_BYTES = 1_000_000_001;
const TERMINAL_FILE_MAX_BYTES = 256 * 1024 * 1024;
/** Maximum application write or consumption release for file data. */
const FILE_DATA_CHUNK_BYTES = 64 * 1024;
/** Sole media type accepted on the two raw file-data directions. */
const FILE_DATA_CONTENT_TYPE = 'application/octet-stream';
/** Failed H1 owner commits wait this long. An elapsed lease must not spin at 1 ms. */
const HOST_LEASE_FAILURE_RETRY_MS = 1_000;
/** Exact fixed metadata header names shared by import and export. */
const FILE_DATA_HEADERS = {
  byteLength: 'x-openkit-byte-length',
  relativePath: 'x-openkit-relative-path',
  requestId: 'x-openkit-request-id',
  sha256: 'x-openkit-sha256',
  slot: 'x-openkit-slot',
} as const;
const INTEGRATION_BINDING_HEADER = 'x-openkit-integration-binding';
const SANDBOX_BINDING_HEADER = 'x-openkit-sandbox-binding';
const HARNESS_POLL_PATH = '/worker-control/harness/poll';
const HARNESS_RESULT_PATH = '/worker-control/harness/result';
const HARNESS_LOGIN_PATH = '/worker-control/harness/login';
/** One serial poll interval plus one response-header bound; never the result deadline. */
const HARNESS_DELIVERY_PROOF_MS = 1_250;

/** One unsettled, proof-capable live delivery of original private authority. */
interface HarnessDelivery {
  readonly command: NanoHostHarnessCommand;
  readonly integrationBindingRef: string;
  readonly sandboxBindingRef: string;
  readonly releaseTimer: ReturnType<typeof setTimeout>;
  carriage: number;
  proofExpiresAt?: number;
  proofTimer?: ReturnType<typeof setTimeout>;
}

/** Reads optional serial-loop progress; malformed or duplicate authority-bearing hints fail closed. */
function readHarnessPollProgress(value: Record<string, unknown>): Map<string, number> | undefined {
  if (!Object.hasOwn(value, 'harnesses')) return undefined;
  if (!Array.isArray(value.harnesses))
    throw new Error('NanoHost Harness poll progress is invalid.');
  const progress = new Map<string, number>();
  for (const entry of value.harnesses) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      typeof entry.harnessInstanceId !== 'string' ||
      !entry.harnessInstanceId ||
      entry.harnessInstanceId.length > 512 ||
      !Number.isSafeInteger(entry.nextSequence) ||
      entry.nextSequence < 0 ||
      progress.has(entry.harnessInstanceId)
    )
      throw new Error('NanoHost Harness poll progress is invalid.');
    progress.set(entry.harnessInstanceId, entry.nextSequence);
  }
  return progress;
}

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

/** Route families carried by one authoritative NanoHost session. */
export type NanoHostSessionRouteFamily = 'capability' | 'inference' | 'worker-control';

/** One bounded semantic route request carried by NanoHost. */
export interface NanoHostSessionRouteRequest {
  readonly body: Uint8Array;
  readonly credentialClass: NanoHostSessionRouteFamily | 'harness';
  readonly family: NanoHostSessionRouteFamily;
  readonly path: string;
}

/** Structural request shape used by modeled test-support doubles adapting onto `objectExchange`. */
export interface NanoHostSessionEffectRequest {
  readonly cleanupCarriage?: NanoHostCleanupCarriage;
  readonly beforeDelivery?: (() => (() => void) | Promise<() => void>) | undefined;
  readonly deliveryDeadlineUnixMs?: number;
  readonly consumeResult?:
    | ((result: Readonly<Record<string, unknown>>) => Promise<void>)
    | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly input: Readonly<Record<string, unknown>>;
  readonly kind: string;
  readonly requestId?: string;
}

/** Publishes the original Native result after the matching Core acquisition decision, if required. */
export type SettleNanoHostPreparedImage = (input: {
  readonly settlement: WorkerImageSettlement;
  readonly target: Extract<
    Parameters<typeof publishCoreJournal>[1],
    { kind: 'image-intent' }
  >['target'];
  /** True when Core `image-result` already committed inside `apply-sync` (S3/S8 cross-store handoff only). */
  readonly coreSettled?: boolean | undefined;
  /** Exact Core acquisition decision digest emitted by committed `apply-sync` handoff (B-P5 / D30). */
  readonly acquisitionDecisionDigest?: string | undefined;
}) => Promise<void>;

/** Dependencies for authoritative session dispatch. */
export interface CreateNanoHostSessionDispatchInput {
  /** Existing journal owner for restart lookups and receipt retirement. */
  readonly readCreateReceiptRecovery?: ReadCreateReceiptRecovery;
  /** Existing Volume reader on the inspection's admitted Native opening. */
  readonly readStorageBinding?: (
    owner: { readonly sqlite: CoreDb['sqlite'] },
    input: { readonly storageRef: string }
  ) =>
    | (Pick<
        RetirementInspectionIntent,
        'revision' | 'attachmentGeneration' | 'scopeDigest' | 'layoutDigest'
      > & {
        readonly currentSandboxBindingRef: string | null;
        readonly runtimeTargetId: string;
        readonly deploymentId: string;
        readonly targets: Readonly<RetirementInspectionIntent['targets']>;
        readonly writerHold?: true;
      })
    | null;
  /** Existing server database used for preparation-image settlement and cleaned-delete correlation. */
  readonly coreDb?: CoreDb | undefined;
  /** Selected App/boot storage. A getter can expose the acknowledgement after construction. */
  readonly nativeStorage?: StorageResult<'nanohost', AdmittedNanoHostTransportStorage>;

  /** The original Core and NanoHost deciding stages; absence prevents new prepared-image work. */
  readonly settlePreparedImage?: SettleNanoHostPreparedImage;

  /** Shared Core disk reserve and all in-flight file-write capacity. */
  readonly fileAdmission?: FileStorageAdmission;
  /** Optional semantic-route handler used by the shared outer session. */
  readonly routeHandler?: (request: NanoHostSessionRouteRequest) => Promise<unknown>;
  /** Held until the retirement, cold-wake and maintenance-hold consumers are composed. */
  readonly orderReleaseRefusalRecycle?: true;
  /** Monotonic Host lease TTL in milliseconds; defaults to 60_000ms (H1). */
  readonly hostLeaseTtlMs?: number | undefined;
  readonly sessionAuthority: NanoHostTransportSessionAuthority;
}

/** Stable configured target binding used to recheck durable readiness at effect carriage. */
interface NanoHostReadinessRuntimeTarget {
  readonly coreDb: CoreDb;
  readonly nativeStorage?: AdmittedNanoHostTransportStorage;
  readonly deploymentId: string;
  readonly identityId: string;
  readonly targetId: string;
}

/** One process-local physical readiness observation, rechecked against its durable owner. */
interface NanoHostPhysicalReadiness {
  readonly connectionGeneration: number;
  readonly connectionId?: string | undefined;
  readonly deleteRepeatSupported: boolean;
  readonly liveSandboxes: readonly string[];
  readonly liveMounts: readonly string[];
  readonly physicalEpoch: string;
  readonly receiptStoreId: string;
  readonly runtimeTarget: NanoHostReadinessRuntimeTarget;
}

/**
 * Stops first command carriage, not an already issued result or a read-only Stop observation.
 * A sealed incarnation still admits its own closeout: a command whose live cleanup right
 * admits it, or the open effect step of its original idle cleanup journal.
 */
type NanoHostCleanupTarget = Pick<
  NanoHostCleanupCarriage['target'],
  'targetId' | 'identityId' | 'deploymentId' | 'connectionGeneration' | 'physicalEpoch'
>;

/** Matches one cleanup transport pin against authenticated readiness. */
function matchesCleanupTarget(
  target: NanoHostCleanupTarget,
  ready: NanoHostPhysicalReadiness
): boolean {
  return sameCleanupTarget(target, {
    ...ready.runtimeTarget,
    connectionGeneration: ready.connectionGeneration,
    physicalEpoch: ready.physicalEpoch,
  });
}

/** Compares the authenticated pin without depending on ancillary readiness fields. */
function sameCleanupTarget(left: NanoHostCleanupTarget, right: NanoHostCleanupTarget): boolean {
  return (
    left.targetId === right.targetId &&
    left.identityId === right.identityId &&
    left.deploymentId === right.deploymentId &&
    left.connectionGeneration === right.connectionGeneration &&
    left.physicalEpoch === right.physicalEpoch
  );
}

/** Runs the deciding owner reads before writing in the same synchronous turn. */
type CommitEffectCarriage = (write: () => void) => Promise<boolean>;

/** Physical facts created only inside the authoritative native dispatch closure. */
export interface NanoHostHarnessLoginPhysical {
  readonly runtimeTargetId: string;
  readonly physicalEpoch: string;
  readonly connectionGeneration: number;
  /** Repeats both process-local fencing and the actual durable physical generation. */
  readonly assertCurrent: () => Promise<void>;
}

/** Closed private lifecycle hook; its Core owner still authenticates tokens and canonical consumer binding. */
export type NanoHostHarnessLoginHandler = (
  request: Request,
  physical: NanoHostHarnessLoginPhysical
) => Promise<Response>;

/** Authoritative NanoHost transport revision 5 session dispatcher (object exchange + semantic routes). */
export interface NanoHostSessionDispatch {
  /** Durable desired-object exchange engine (transport revision 5). */
  readonly objectExchange: NanoHostObjectExchange;
  /** Bound authoritative Sandbox allocation admission on this dispatcher's own exchange. */
  readonly admitSandboxAllocation?: NanoHostObjectExchange['admitSandboxObject'] | undefined;
  /** Returns the current admitted Native transport storage for classified route reconciliation (B11). */
  readNativeStorage?(): AdmittedNanoHostTransportStorage | null | undefined;
  /** Arms the monotonic lease_ttl timer after Core boot without treating restart as Host loss (H1). */
  armBootLeaseTimer?(
    runtimeTarget: NanoHostReadinessRuntimeTarget & { readonly physicalEpoch: string | null },
    bootObservedAt: string
  ): void;
  /** Installs the one Core lifecycle dependency after construction; never an ambient service registry. */
  bindHarnessLogin?(handler: NanoHostHarnessLoginHandler): void;
  /** Truthful serving support only after the closed lifecycle dependency is actually installed. */
  supportsHarnessLogin?(): boolean;
  /** Handles only the native private path, before ordinary public App forwarding. */
  harnessLogin?(physicalConnection: object, request: Request): Promise<Response>;
  /**
   * Projects readiness for one exact authoritative native connection generation.
   *
   * @param physicalConnection Opaque native HTTP/2 session identity.
   * @param body Exact readiness request bytes.
   * @param runtimeTarget Existing durable target and configured identity binding.
   * @returns Completion after the durable projection commits.
   * @throws Error when carriage, authority, body, configuration, or durable projection fails.
   */
  readiness?(
    physicalConnection: object,
    body: Uint8Array,
    runtimeTarget?: NanoHostReadinessRuntimeTarget
  ): Promise<void>;
  /** Dispatches one existing semantic route on the current generation. */
  route(physicalConnection: object, request: NanoHostSessionRouteRequest): Promise<unknown>;
  /** Awaits the Core fence and original recycle order on the authenticated Sandbox binding. */
  assertHarnessHandoff?(physicalConnection: object): void;
  recordSandboxReleaseRefusal?(
    physicalConnection: object,
    integrationBindingRef: string,
    sandboxBindingRef: string
  ): Promise<void>;
}

/** Exact immutable identity of one completely verified raw file result. */
interface NanoHostFileResultIdentity {
  readonly byteLength: number;
  readonly relativePath: string;
  readonly sha256: string;
  readonly slot: string;
}

/** Dependencies for registering the private fixed effect routes. */
export interface RegisterNanoHostSessionEffectRoutesInput {
  readonly app: Hono<{ Variables: AuthVariables }>;
  readonly dispatch: NanoHostSessionDispatch;
  readonly exposureAvailable?: (entry: string) => boolean;
}

/** Dependencies for readiness and semantic projections outside the public route inventory. */
export interface RegisterNanoHostSessionSemanticRoutesInput {
  /** Core boot identity; unknown is never compatible, even with another unknown peer. */
  readonly releaseIdentity?: ReleaseBuildIdentity;
  /** Hono app receiving private native-session carriage. */
  readonly app: Hono<{ Variables: AuthVariables }>;
  /** Existing Core database that owns RuntimeTarget readiness. */
  readonly coreDb?: CoreDb;
  /** The exact owner selection supplied by the serving gate. */
  readonly nativeStorage?: StorageResult<'nanohost', AdmittedNanoHostTransportStorage>;
  /** The mixed dispatch and result paths require the original deciding Core receipt. */
  readonly nativeHarnessLifecycle?: Pick<
    AdmittedNanoHostHarnessTurnLifecycle,
    'dispatch' | 'settle'
  >;
  /** Dispatcher shared with effect producers and native transport routes. */
  readonly dispatch: NanoHostSessionDispatch;
  /** Live runtime owner that binds dispatch-time Turn credentials before carriage. */
  readonly harnessCommandDispatched?:
    | ((
        command: NanoHostHarnessCommand,
        signal?: AbortSignal,
        setLaunchCheck?: (
          check: (adoptionContradicted?: boolean) => void | Promise<void>,
          workspaceId?: string,
          mintSessionOpenHandoff?: () => NanoHostHarnessCommand
        ) => void
      ) => NanoHostHarnessCommand | null | Promise<NanoHostHarnessCommand | null>)
    | undefined;
  /** Live runtime owner that advances the exact settled Harness operation. */
  readonly harnessResultSettled?:
    | ((
        result: NanoHostHarnessResult,
        settlement?: NanoHostHarnessResultSettlement
      ) => void | Promise<void>)
    | undefined;
  /** Releases the exact live waiter into cleanup after incomplete-delivery fencing or storage failure. */
  readonly harnessCommandDeliveryFailed?:
    | ((
        command: Pick<NanoHostHarnessCommand, 'harnessInstanceId' | 'operationId'>,
        failure?: unknown
      ) => void)
    | undefined;
  /** Configured target identity and deployment checked against durable allocation. */
  readonly nanoHostConfig?: {
    readonly deploymentId: string;
    readonly identityId: string;
  };
  /** Monotonic Host lease TTL in milliseconds; defaults to 60_000ms (H1). */
  readonly hostLeaseTtlMs?: number;
}

/** Ends local cancellation or uncertain carriage without claiming a remote stop or physical release. */
async function abandonImageExecution(
  coreDb: CoreDb,
  ref: ExecutionStepRef,
  accepted: boolean
): Promise<void> {
  if (ref.execution.owner.kind !== 'server') throw new Error('Core journal owner conflicts.');
  await publishCoreJournal(
    coreDb,
    {
      kind: 'image-abandon',
      ref: {
        ...ref,
        execution: { owner: { kind: 'server' }, executionId: ref.execution.executionId },
      },
      accepted,
    },
    {
      deadline: deadlineFromTimeoutMs(15_000),
      originalKey: {
        kind: 'execution-step',
        scope: ref.execution.executionId,
        key: `${ref.execution.executionId}:${ref.stepId}:abandon`,
      },
    }
  );
}

/**
 * Enables guarded first carriage for both boot and standalone App composition.
 * Recovery continues through the dispatcher's existing accepted and result-only slots.
 */
export function createProductionNanoHostSessionDispatch(
  input: CreateNanoHostSessionDispatchInput
): NanoHostSessionDispatch {
  return createNanoHostSessionDispatch(input);
}

// The same physical transport can reach more than one dispatcher. A lost Ready
// acknowledgement cannot authorize another attempt on that transport.
const claimedReadyConnections = new WeakSet<object>();

/**
 * Creates the direct outer-session dispatcher for transport revision 5 object exchange and semantic routes.
 *
 * @param input Existing handlers and session authority.
 * @returns Fail-closed generation-bound dispatcher.
 */
export function createNanoHostSessionDispatch(
  input: CreateNanoHostSessionDispatchInput
): NanoHostSessionDispatch {
  const readyPhysicalConnections = new WeakMap<object, NanoHostPhysicalReadiness>();
  let currentReadiness: NanoHostPhysicalReadiness | null = null;
  const hostLeaseTtlMs = input.hostLeaseTtlMs ?? 60_000;
  type HostLease = {
    readonly target: NanoHostReadinessRuntimeTarget;
    readonly physicalEpoch: string;
    readonly loss: AbortController;
    readonly deadline: number;
  };
  let bootTargetId: string | null = null;
  let hostLease: HostLease | null = null;
  let hostLeaseTimer: ReturnType<typeof setTimeout> | null = null;

  function scheduleHostLeaseTimer(lease: HostLease, delayMs: number): void {
    if (hostLeaseTimer) clearTimeout(hostLeaseTimer);
    hostLeaseTimer = setTimeout(() => {
      if (hostLease !== lease) return;
      hostLeaseTimer = null;
      const remaining = lease.deadline - performance.now();
      if (remaining > 0) {
        scheduleHostLeaseTimer(lease, remaining);
        return;
      }
      const { target } = lease;
      if (!target.nativeStorage) return;
      const retryAfterFailure = () => {
        if (hostLease === lease) scheduleHostLeaseTimer(lease, HOST_LEASE_FAILURE_RETRY_MS);
      };
      void transitionAdmittedNanoHostRuntimeTarget(target.nativeStorage, {
        kind: 'lease-expired',
        targetId: target.targetId,
        expectedPhysicalEpoch: lease.physicalEpoch,
        observedAt: new Date().toISOString(),
      }).then((result) => {
        if (hostLease !== lease) return;
        if (result.state !== 'ready') {
          retryAfterFailure();
          return;
        }
        // A stale expiry can return a ready storage result for a successor. Only H1
        // clears the matching Epoch. Keep its ended signal for a late image waiter.
        const retired = result.value;
        if (
          retired &&
          sameHost(target, retired) &&
          !retired.ready &&
          retired.physicalEpoch === null
        )
          lease.loss.abort();
      }, retryAfterFailure);
    }, delayMs);
    hostLeaseTimer.unref?.();
  }

  function sameHost(
    left: NanoHostReadinessRuntimeTarget,
    right: Pick<NanoHostReadinessRuntimeTarget, 'deploymentId' | 'targetId' | 'identityId'>
  ): boolean {
    return (
      left.deploymentId === right.deploymentId &&
      left.targetId === right.targetId &&
      left.identityId === right.identityId
    );
  }

  function armHostLease(
    target: NanoHostReadinessRuntimeTarget,
    physicalEpoch: string,
    loss = new AbortController()
  ): void {
    hostLease = { target, physicalEpoch, loss, deadline: performance.now() + hostLeaseTtlMs };
    scheduleHostLeaseTimer(hostLease, hostLeaseTtlMs);
  }
  const requireImageDecidingStorage = () => {
    if (!input.settlePreparedImage)
      throw effectTransportError(503, 'NanoHost image deciding storage is unavailable.');
  };
  let harnessLoginHandler: NanoHostHarnessLoginHandler | undefined;

  function toTenureBinding(readiness: NanoHostPhysicalReadiness): HostTenureBinding | null {
    if (!readiness.connectionId) return null;
    return {
      targetId: readiness.runtimeTarget.targetId,
      deploymentId: readiness.runtimeTarget.deploymentId,
      identityId: readiness.runtimeTarget.identityId,
      physicalEpoch: readiness.physicalEpoch,
      connectionGeneration: readiness.connectionGeneration,
      connectionId: readiness.connectionId,
      receiptStoreId: readiness.receiptStoreId,
    };
  }

  /** Rechecks the local session and tenure without yielding before carriage. */
  function assertCurrentCarriage(physical: object, readiness: NanoHostPhysicalReadiness): void {
    requireAuthoritativeSession(input.sessionAuthority, physical);
    const currentConnectionId = input.sessionAuthority.connectionId?.(physical) ?? undefined;
    if (
      currentReadiness !== readiness ||
      readyPhysicalConnections.get(physical) !== readiness ||
      input.sessionAuthority.connectionGeneration(physical) !== readiness.connectionGeneration ||
      (readiness.connectionId !== undefined && currentConnectionId !== readiness.connectionId)
    ) {
      throw effectTransportError(409, 'NanoHost effect connection readiness changed.');
    }
    const tenure = toTenureBinding(readiness);
    const barrier =
      readiness.runtimeTarget.nativeStorage?.v2?.publicationBarrier ??
      readiness.runtimeTarget.nativeStorage?.publicationBarrier;
    if (tenure && barrier && !barrier.isOriginalConnectionCurrent(tenure)) {
      throw effectTransportError(409, 'NanoHost effect connection tenure was revoked.');
    }
  }

  function toExchangeReadiness(readiness: NanoHostPhysicalReadiness): NanoHostExchangeReadiness {
    return {
      targetId: readiness.runtimeTarget.targetId,
      identityId: readiness.runtimeTarget.identityId,
      deploymentId: readiness.runtimeTarget.deploymentId,
      connectionGeneration: readiness.connectionGeneration,
      ...(readiness.connectionId ? { connectionId: readiness.connectionId } : {}),
      physicalEpoch: readiness.physicalEpoch,
      receiptStoreId: readiness.receiptStoreId,
      ...(readiness.runtimeTarget.nativeStorage
        ? { nativeStorage: readiness.runtimeTarget.nativeStorage }
        : {}),
    };
  }

  function readNativeStorageForObjects(): AdmittedNanoHostTransportStorage | undefined {
    return (
      currentReadiness?.runtimeTarget.nativeStorage ??
      (input.nativeStorage?.state === 'ready' ? input.nativeStorage.value : undefined)
    );
  }

  const objectExchange = createNanoHostObjectExchange({
    requireExchangeReadiness(physicalConnection) {
      const readiness = readyPhysicalConnections.get(physicalConnection);
      if (!readiness) throw effectTransportError(409, 'NanoHost effect readiness is unavailable.');
      assertCurrentCarriage(physicalConnection, readiness);
      return toExchangeReadiness(readiness);
    },
    readCurrentReadiness() {
      return currentReadiness ? toExchangeReadiness(currentReadiness) : null;
    },
    readHostLease(targetId) {
      if (hostLease?.target.targetId !== targetId) return undefined;
      return { physicalEpoch: hostLease.physicalEpoch, loss: hostLease.loss.signal };
    },
    readFallbackTargetId() {
      return currentReadiness?.runtimeTarget.targetId ?? bootTargetId;
    },
    readNativeStorage: readNativeStorageForObjects,
    readCoreDb: () => input.coreDb,
    onHealthySync(readiness) {
      // D1-W5: Require exact current connection tenure; a previous lease cannot prove authority.
      if (
        !currentReadiness ||
        currentReadiness.runtimeTarget.targetId !== readiness.targetId ||
        currentReadiness.physicalEpoch !== readiness.physicalEpoch ||
        currentReadiness.connectionGeneration !== readiness.connectionGeneration ||
        (readiness.connectionId !== undefined &&
          currentReadiness.connectionId !== readiness.connectionId)
      ) {
        return;
      }
      const tenure = toTenureBinding(currentReadiness);
      const barrier =
        currentReadiness.runtimeTarget.nativeStorage?.v2?.publicationBarrier ??
        currentReadiness.runtimeTarget.nativeStorage?.publicationBarrier;
      if (tenure && barrier && !barrier.isOriginalConnectionCurrent(tenure)) {
        return;
      }
      // A Sync that finishes after H1 became due cannot race an in-flight retirement.
      if (!hostLease || hostLease.loss.signal.aborted || performance.now() >= hostLease.deadline)
        throw effectTransportError(409, 'NanoHost lease expired before Sync completed.');
      armHostLease(currentReadiness.runtimeTarget, readiness.physicalEpoch, hostLease.loss);
    },
    requireImageDecidingStorage,
    async admitCoreImageJournal({
      readiness,
      objectId,
      imageReference,
      imageExecution,
      settlementMeta,
      signal,
      deadline,
    }) {
      validateImageSettlementRequestId(objectId);
      const coreDb = input.coreDb;
      if (!coreDb) {
        throw new NanoHostObjectExchangeError(
          503,
          'nanohost_object_storage_unavailable',
          'NanoHost image deciding storage is unavailable.'
        );
      }
      if (signal?.aborted) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_write_cancelled',
          'NanoHost image admission was cancelled.'
        );
      }
      if (!readiness.connectionId) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_session_mismatch',
          'NanoHost effect connection identity is unavailable.'
        );
      }
      if (settlementMeta.operation !== 'image.acquire') {
        throw new NanoHostObjectExchangeError(
          400,
          'nanohost_object_protocol_fault',
          'Image admission requires image.acquire settlement metadata.'
        );
      }
      const actor = ActorRefSchema.parse(imageExecution.actor);
      const workId = z.string().min(1).parse(imageExecution.workId);
      const startTimeUnixNano = BigInt(Date.now()) * 1_000_000n;
      const admittedJson = await publishCoreJournal(
        coreDb,
        {
          kind: 'image-intent',
          objectId,
          imageReference,
          workId,
          actor,
          target: {
            targetId: readiness.targetId,
            identityId: readiness.identityId,
            deploymentId: readiness.deploymentId,
            connectionGeneration: readiness.connectionGeneration,
            physicalEpoch: readiness.physicalEpoch,
          },
          settlementMeta: { ...settlementMeta, operation: 'image.acquire' },
        },
        {
          ...(signal ? { signal } : {}),
          ...(deadline ? { deadline } : {}),
          originalKey: {
            kind: 'host-desired-object',
            scope: readiness.targetId,
            key: objectId,
          },
          expectedTenure: {
            targetId: readiness.targetId,
            identityId: readiness.identityId,
            deploymentId: readiness.deploymentId,
            physicalEpoch: readiness.physicalEpoch,
            connectionGeneration: readiness.connectionGeneration,
            receiptStoreId: readiness.receiptStoreId,
            connectionId: readiness.connectionId,
          },
        },
        {
          processWitness: executionJournalProcessWitness(),
          observedAt: new Date().toISOString(),
          imageIntent: {
            executionId: randomUUID(),
            stepId: randomUUID(),
            invocationId: randomUUID(),
            traceId: randomBytes(16).toString('hex'),
            rootSpanId: randomBytes(8).toString('hex'),
            stepSpanId: randomBytes(8).toString('hex'),
            startTimeUnixNano: startTimeUnixNano.toString(),
            deadlineUnixNano: (startTimeUnixNano + 900_000_000_000n).toString(),
          },
        }
      );
      if (admittedJson === null) {
        throw new NanoHostObjectExchangeError(
          500,
          'nanohost_object_protocol_fault',
          'Image intent acknowledgement is missing.'
        );
      }
      const admission = parseCoreImageIntentAdmissionResult(JSON.parse(admittedJson));
      if (!admission) {
        throw new NanoHostObjectExchangeError(
          500,
          'nanohost_object_protocol_fault',
          'Image intent acknowledgement shape is invalid.'
        );
      }
      const admitted = decodeExecutionJournalInvocation(admission.invocationJson);
      if (admission.stepState !== 'intent') {
        throw new NanoHostObjectExchangeError(
          409,
          'recovery_required',
          'Image intent already exists; only result reconciliation is permitted.'
        );
      }
      if (signal?.aborted) {
        await abandonImageExecution(coreDb, admitted.ref, false);
        throw new NanoHostObjectExchangeError(
          409,
          'recovery_required',
          'NanoHost image admission was cancelled after intent commit; outcome is unknown.'
        );
      }
      return {
        originalExecutionRef: {
          executionId: admitted.ref.execution.executionId,
          stepId: admitted.ref.stepId,
        },
        desiredCommitted: true,
        abandon: (accepted) => abandonImageExecution(coreDb, admitted.ref, accepted),
      };
    },
    async readSettledPreparedImage(requestId, meta) {
      const storage = readNativeStorageForObjects();
      if (!storage) return null;
      const snapshot = storage.v2
        ? await storage.v2.readNanoHostSnapshot(
            'nanohost.image-settlement',
            { requestId },
            deadlineFromTimeoutMs(10_000)
          )
        : input.coreDb
          ? await readNanoHostObservationAsync(input.coreDb.dataRoot, 'nanohost.image-settlement', {
              requestId,
            })
          : null;
      if (!snapshot) return null;
      if (snapshot.state === 'proved-absent') return null;
      if (snapshot.state !== 'value') throw new WorkerImageSettlementDeferred();
      const known = snapshot.value;
      if (!known) return null;
      return settledImageResult(known, meta, requestId, meta.operation);
    },
    async settlePreparedImage({
      objectId,
      meta,
      outcome,
      readiness,
      coreSettled,
      acquisitionDecisionDigest,
    }) {
      validateImageSettlementRequestId(objectId);
      if (!input.coreDb || !input.settlePreparedImage) {
        throw new WorkerImageSettlementDeferred();
      }
      const settlement = WorkerImageSettlementSchema.parse({
        authoredArtifactId: meta.authoredArtifactId,
        authoredArtifactVersion: meta.authoredArtifactVersion,
        authoredContentDigest: meta.authoredContentDigest,
        inputDigest: meta.inputDigest,
        requestId: objectId,
        operation: meta.operation,
        outcome,
      });
      await input.settlePreparedImage({
        settlement,
        target: {
          deploymentId: readiness.deploymentId,
          identityId: readiness.identityId,
          targetId: readiness.targetId,
          connectionGeneration: readiness.connectionGeneration,
          physicalEpoch: readiness.physicalEpoch,
        },
        ...(coreSettled !== undefined ? { coreSettled } : {}),
        ...(acquisitionDecisionDigest !== undefined ? { acquisitionDecisionDigest } : {}),
      });
      const storage = readiness.nativeStorage ?? readNativeStorageForObjects();
      if (!storage) throw new WorkerImageSettlementDeferred();
      const snapshot = storage.v2
        ? await storage.v2.readNanoHostSnapshot(
            'nanohost.image-settlement',
            { requestId: objectId },
            deadlineFromTimeoutMs(10_000)
          )
        : await readNanoHostObservationAsync(input.coreDb.dataRoot, 'nanohost.image-settlement', {
            requestId: objectId,
          });
      if (snapshot.state !== 'value' || !snapshot.value) throw new WorkerImageSettlementDeferred();
      if (JSON.stringify(snapshot.value) !== JSON.stringify(settlement)) {
        throw new WorkerImageSettlementConflict();
      }
    },
    validatePreparedImage: validatePreparedImageAdmission,
    validateSandboxSpec(spec) {
      if (
        !isEntityId('sbxi', spec.incarnationId) ||
        spec.backendSessionId !== spec.incarnationId ||
        spec.incarnationId !== spec.sandboxId
      ) {
        throw effectTransportError(400, 'NanoHost Sandbox command scope is invalid.');
      }
      if (
        spec.credentialBindings !== undefined &&
        !WorkerCredentialBindingsSchema.safeParse(spec.credentialBindings).success
      ) {
        throw effectTransportError(400, 'NanoHost credential binding intent is invalid.');
      }
      if (!WorkerSandboxPolicyIntentSchema.safeParse(spec.policyIntent).success) {
        throw effectTransportError(400, 'NanoHost sandbox policy intent is invalid.');
      }
    },
    async settleSandboxCreateReceipt({
      physicalConnection,
      readiness,
      spec,
      outcome,
      unprovedStatus,
    }) {
      const physicalReadiness = readyPhysicalConnections.get(physicalConnection);
      if (!physicalReadiness || !input.readCreateReceiptRecovery) return;
      const storage = physicalReadiness.runtimeTarget.nativeStorage;
      const durableSnapshot = storage?.v2
        ? await storage.v2.readNanoHostSnapshot(
            'nanohost.durable-original-commit',
            { requestId: spec.createRequestId },
            deadlineFromTimeoutMs(10_000)
          )
        : await readNanoHostObservationAsync(
            physicalReadiness.runtimeTarget.coreDb.dataRoot,
            'nanohost.durable-original-commit',
            { requestId: spec.createRequestId }
          );
      if (
        durableSnapshot.state === 'unavailable' ||
        durableSnapshot.state === 'failed-verification'
      ) {
        throw effectTransportError(503, 'NanoHost RuntimeTarget storage is unavailable.');
      }
      const durableOriginal = durableSnapshot.state === 'value' ? durableSnapshot.value : null;
      if (durableOriginal?.originalKey.startsWith('create-settle:')) {
        if (outcome && durableOriginal.receiptDigest !== outcome.outcomeDigest) {
          throw effectTransportError(
            409,
            'NanoHost Sandbox Create outcome contradicts its durable settled receipt.'
          );
        }
        return;
      }
      const recovered = await input.readCreateReceiptRecovery({
        coreDb: physicalReadiness.runtimeTarget.coreDb,
        target: physicalReadiness.runtimeTarget,
        currentPhysicalEpoch: readiness.physicalEpoch,
        exactRequestId: spec.createRequestId,
        retained: [{ requestId: spec.createRequestId, attemptId: spec.attemptId }],
        seen: new Set(),
        budget: 1,
      });
      const subject = recovered.queries.find((entry) => entry.requestId === spec.createRequestId);
      if (!subject) return;
      await requireCurrentReadinessAsync(physicalReadiness);
      assertCurrentCarriage(physicalConnection, physicalReadiness);
      if (outcome) {
        const validated: CreateReceiptOutcome =
          outcome.kind === 'created'
            ? { kind: 'created', outcomeDigest: outcome.outcomeDigest }
            : {
                kind: 'effect_failed',
                outcomeDigest: outcome.outcomeDigest,
                storageEvidence: parseCreateStorageEvidence(outcome.storageEvidence),
              };
        await subject.accept(validated);
      } else if (unprovedStatus) {
        await subject.hold(unprovedStatus);
      }
      // S3/S4: Core `idle-delete-result` receipts commit atomically inside `apply-sync` (never post-commit).
    },
    async verifyStorageAdmission({
      readiness,
      operation,
      objectId,
      spec,
      retirementInspection,
      volumeTarget,
    }) {
      const physicalReadiness = currentReadiness;
      if (
        !physicalReadiness ||
        physicalReadiness.runtimeTarget.targetId !== readiness.targetId ||
        physicalReadiness.physicalEpoch !== readiness.physicalEpoch ||
        physicalReadiness.connectionGeneration !== readiness.connectionGeneration
      ) {
        throw new NanoHostEffectNotEnqueuedError(
          operation,
          objectId,
          'NanoHost physical readiness changed before storage admission.'
        );
      }
      if (
        volumeTarget &&
        (operation !== 'storage.purge' ||
          !matchesCleanupTarget(volumeTarget, physicalReadiness) ||
          physicalReadiness.receiptStoreId !== volumeTarget.hostStoreId)
      ) {
        throw new NanoHostEffectNotEnqueuedError(
          operation,
          objectId,
          'NanoHost volume target pin does not match current authenticated readiness.'
        );
      }
      if (retirementInspection) {
        if (
          operation !== 'storage.inspect' ||
          retirementInspection.requestId !== objectId ||
          retirementInspection.storageRef !== spec.storageRef ||
          retirementInspection.attachmentGeneration !== spec.attachmentGeneration ||
          !matchesRetirementInspectionTarget(retirementInspection, physicalReadiness)
        ) {
          throw new NanoHostEffectNotEnqueuedError(
            operation,
            objectId,
            'NanoHost retirement inspection pin does not match current authenticated readiness.'
          );
        }
        const durableInspection = input.coreDb
          ? await objectExchange.readDesiredObject(
              physicalReadiness.runtimeTarget.targetId,
              retirementInspection.requestId
            )
          : null;
        if (
          input.coreDb &&
          (!durableInspection ||
            durableInspection.kind !== 'storage' ||
            durableInspection.settlementMeta?.retirementInspection !== true ||
            durableInspection.spec.operation !== 'inspect' ||
            durableInspection.spec.storageRef !== retirementInspection.storageRef ||
            durableInspection.spec.attachmentGeneration !==
              retirementInspection.attachmentGeneration ||
            durableInspection.originEpochId !== physicalReadiness.physicalEpoch)
        ) {
          throw new NanoHostEffectNotEnqueuedError(
            operation,
            objectId,
            'NanoHost retirement inspection is not durably admitted in Core.'
          );
        }
        return {};
      } else {
        await requireCurrentReadinessAsync(physicalReadiness);
      }
      const writerHold =
        operation === 'storage.inspect'
          ? await captureWriterHoldSnapshot(physicalReadiness, spec, input.readStorageBinding)
          : undefined;
      return { writerHold };
    },
    async resolveStorageWriterHold({ readiness, writerHold, observed }) {
      const owner = readiness.nativeStorage?.owner ?? readNativeStorageForObjects()?.owner;
      if (!owner) return;
      await resolveCapturedWriterHold(owner, writerHold, observed);
    },
    async stageTransferExport(spec, objectId, request, assertCurrent) {
      const metadata = readFileDataHeaders(request.headers);
      if (
        metadata.requestId !== objectId ||
        metadata.slot !== spec.slot ||
        metadata.relativePath !== spec.relativePath ||
        (spec.purpose !== 'artifact-submission' && spec.terminalBarrierProved !== true)
      ) {
        throw effectTransportError(409, 'NanoHost transfer export metadata disagrees with spec.');
      }
      const maximum = readCanonicalByteLength(spec.maxByteLength);
      if (metadata.byteLength > maximum) {
        throw effectTransportError(413, 'NanoHost transfer export exceeds its bound.');
      }
      assertCurrent();
      const staged = await stageFileExport(request, metadata, {
        dataRoot: input.coreDb?.dataRoot,
        admission: input.fileAdmission,
      });
      try {
        assertCurrent();
      } catch (error) {
        await removePrivateTree(staged.directory);
        throw error;
      }
      return {
        stagingPath: staged.path,
        byteLength: metadata.byteLength,
        sha256: metadata.sha256,
        relativePath: metadata.relativePath,
        slot: metadata.slot,
      };
    },
    async stageTransferCollectCandidate(spec, objectId, request, assertCurrent) {
      const requestId = request.headers.get('x-openkit-request-id') ?? '';
      const readPair = (name: string) => {
        const wire = request.headers.get(name);
        if (!wire || !/^[0-9a-f]{40} [0-9a-f]{40}$/.test(wire)) {
          throw effectTransportError(400, 'Workspace collection snapshot header is invalid.');
        }
        const [tree, manifest] = wire.split(' ');
        return WorkspaceSnapshotPairSchema.parse({ tree, manifest });
      };
      const head = readPair('x-openkit-head');
      const previousHead = readPair('x-openkit-previous-head');
      const acceptedBase = readPair('x-openkit-accepted-base');
      const unstable = request.headers.get('x-openkit-unstable');
      const byteLength = readCanonicalByteLengthText(
        request.headers.get('x-openkit-byte-length') ?? ''
      );
      const sha256 = readSha256(request.headers.get('x-openkit-sha256'));
      const expectedPrevious = spec.lastCaptured
        ? WorkspaceSnapshotPairSchema.parse(spec.lastCaptured)
        : null;
      const expectedBase = spec.acceptedBase
        ? WorkspaceSnapshotPairSchema.parse(spec.acceptedBase)
        : null;
      if (
        request.headers.get('content-type') !== FILE_DATA_CONTENT_TYPE ||
        requestId !== objectId ||
        request.headers.get('content-length') !== String(byteLength) ||
        byteLength === 0 ||
        byteLength > TERMINAL_FILE_MAX_BYTES ||
        (unstable !== 'true' && unstable !== 'false') ||
        !expectedPrevious ||
        !expectedBase ||
        !sameWorkspaceSnapshot(previousHead, expectedPrevious) ||
        !sameWorkspaceSnapshot(acceptedBase, expectedBase) ||
        sameWorkspaceSnapshot(head, previousHead) ||
        sameWorkspaceSnapshot(head, acceptedBase)
      ) {
        throw effectTransportError(409, 'Workspace collection candidate disagrees with spec.');
      }
      assertCurrent();
      const staged = await stageFileExport(
        request,
        { byteLength, sha256 },
        {
          dataRoot: input.coreDb?.dataRoot,
          admission: input.fileAdmission,
          signal: request.signal,
        }
      );
      try {
        assertCurrent();
      } catch (error) {
        await removePrivateTree(staged.directory);
        throw error;
      }
      return {
        stagingPath: staged.path,
        byteLength,
        sha256,
        head,
        previousHead,
        acceptedBase,
        unstable: unstable === 'true',
      };
    },
    createNotEnqueuedError: (operation, objectId, message) =>
      new NanoHostEffectNotEnqueuedError(operation, objectId, message),
  });

  return {
    objectExchange,
    admitSandboxAllocation: objectExchange.admitSandboxObject,
    readNativeStorage: readNativeStorageForObjects,
    ...(input.orderReleaseRefusalRecycle
      ? {
          async recordSandboxReleaseRefusal(
            physicalConnection: object,
            integrationBindingRef: string,
            sandboxBindingRef: string
          ) {
            const readiness = readyPhysicalConnections.get(physicalConnection);
            if (!readiness) throw new Error('Sandbox release refusal has no Host readiness.');
            await requireCurrentReadinessAsync(readiness);
            assertCurrentCarriage(physicalConnection, readiness);
            const { nativeStorage, identityId, deploymentId, targetId } = readiness.runtimeTarget;
            const owner = nativeStorage?.owner.releaseRefusal;
            if (!owner) throw new Error('Sandbox release refusal has no admitted Native owner.');
            await owner.record({
              kind: 'sandbox-release-refusal',
              integrationBindingRef,
              sandboxBindingRef,
              target: {
                identityId,
                deploymentId,
                targetId,
                connectionGeneration: readiness.connectionGeneration,
                physicalEpoch: readiness.physicalEpoch,
              },
            });
          },
        }
      : {}),
    assertHarnessHandoff(physicalConnection) {
      const readiness = readyPhysicalConnections.get(physicalConnection);
      if (!readiness) throw effectTransportError(409, 'NanoHost Harness readiness is unavailable.');
      assertCurrentCarriage(physicalConnection, readiness);
    },
    supportsHarnessLogin: () => harnessLoginHandler !== undefined,
    bindHarnessLogin(handler) {
      if (harnessLoginHandler || typeof handler !== 'function')
        throw new Error('Native Login lifecycle is already bound or unavailable.');
      harnessLoginHandler = handler;
    },
    async harnessLogin(physicalConnection, request) {
      const readiness = readyPhysicalConnections.get(physicalConnection);
      const assertCurrent = async () => {
        try {
          requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
          if (!readiness || readyPhysicalConnections.get(physicalConnection) !== readiness)
            throw new Error('Physical readiness changed.');
          await requireCurrentReadinessAsync(readiness);
          assertCurrentCarriage(physicalConnection, readiness);
        } catch (cause) {
          throw effectTransportError(409, 'Native Login physical authority is unavailable.', {
            cause,
          });
        }
      };
      await assertCurrent();
      request.signal.throwIfAborted();
      if (request.method !== 'POST' || new URL(request.url).pathname !== HARNESS_LOGIN_PATH)
        throw effectTransportError(400, 'Native Login route does not match its private boundary.');
      const handler = harnessLoginHandler;
      if (!handler)
        return asApiError(
          'Native Login lifecycle is unavailable.',
          'worker_login_unavailable',
          503
        );
      if (!readiness)
        throw effectTransportError(409, 'Native Login physical authority is unavailable.');
      let response: Response;
      try {
        response = await handler(request, {
          runtimeTargetId: readiness.runtimeTarget.targetId,
          physicalEpoch: readiness.physicalEpoch,
          connectionGeneration: readiness.connectionGeneration,
          assertCurrent,
        });
      } catch (cause) {
        await assertCurrent();
        throw effectTransportError(503, 'Native Login lifecycle failed.', { cause });
      }
      await assertCurrent();
      return response;
    },

    armBootLeaseTimer(runtimeTarget) {
      bootTargetId = runtimeTarget.targetId;
      if (runtimeTarget.physicalEpoch) armHostLease(runtimeTarget, runtimeTarget.physicalEpoch);
    },

    async readiness(physicalConnection, body, runtimeTarget) {
      if (!isNanoHostPhysicalConnectionContext(physicalConnection)) {
        throw new Error('NanoHost readiness requires a native physical connection.');
      }
      requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
      const readiness = parseJsonObject(body, 'NanoHost readiness body is invalid.');
      if (typeof readiness.physicalEpoch !== 'string') {
        throw new Error('NanoHost readiness body requires physicalEpoch.');
      }
      const physicalEpoch = requireNanoHostPhysicalEpoch(readiness.physicalEpoch);
      const storeId = NanoHostSha256Schema.safeParse(readiness.receiptStoreId);
      if (!storeId.success)
        throw effectTransportError(409, 'NanoHost readiness receipt store identity is invalid.');
      const receiptStoreId = storeId.data;
      if (!runtimeTarget) {
        throw new Error('NanoHost RuntimeTarget readiness composition is unavailable.');
      }
      const connectionGeneration = input.sessionAuthority.connectionGeneration(physicalConnection);
      if (connectionGeneration === null) {
        throw new Error('NanoHost readiness connection generation is unavailable.');
      }
      if (
        typeof readiness.freshEmpty !== 'boolean' ||
        typeof readiness.predecessorFenced !== 'boolean' ||
        typeof readiness.ready !== 'boolean'
      ) {
        throw effectTransportError(
          409,
          'NanoHost readiness requires Host-reported freshEmpty, predecessorFenced, and ready booleans.'
        );
      }
      if (
        typeof readiness.hostSequence !== 'number' ||
        !Number.isSafeInteger(readiness.hostSequence) ||
        readiness.hostSequence < 1
      ) {
        throw effectTransportError(409, 'NanoHost readiness requires a positive hostSequence.');
      }
      if (
        !Array.isArray(readiness.liveSandboxes) ||
        !readiness.liveSandboxes.every((item) => isEntityId('sbxi', item)) ||
        !Array.isArray(readiness.liveMounts) ||
        !readiness.liveMounts.every((item) => typeof item === 'string')
      ) {
        throw effectTransportError(
          409,
          'NanoHost readiness requires Host-reported liveSandboxes and liveMounts inventories.'
        );
      }
      const advertisedSlots = readiness.slotCount;
      if (advertisedSlots !== undefined && advertisedSlots !== 1 && advertisedSlots !== 2) {
        throw effectTransportError(409, 'NanoHost readiness slotCount must be 1 or 2.');
      }
      const observation = {
        connectionGeneration,
        slotCount: advertisedSlots === 2 ? (2 as const) : (1 as const),
        deploymentId: runtimeTarget.deploymentId,
        freshEmpty: readiness.freshEmpty,
        identityId: runtimeTarget.identityId,
        observedAt: new Date().toISOString(),
        physicalEpoch,
        receiptStoreId,
        predecessorFenced: readiness.predecessorFenced,
        ready: readiness.ready,
        hostSequence: readiness.hostSequence,
        liveSandboxes: readiness.liveSandboxes,
        liveMounts: readiness.liveMounts,
        targetId: runtimeTarget.targetId,
      };
      const native = runtimeTarget.nativeStorage;
      if (!native) {
        throw effectTransportError(503, 'NanoHost RuntimeTarget readiness is unavailable.');
      }
      if (claimedReadyConnections.has(physicalConnection))
        throw effectTransportError(409, 'NanoHost physical connection already claimed Ready.');
      claimedReadyConnections.add(physicalConnection);
      const applied = await transitionAdmittedNanoHostRuntimeTarget(native, {
        ...observation,
        kind: 'ready',
      });
      if (applied.state !== 'ready' || !applied.value?.ready)
        throw effectTransportError(503, 'NanoHost RuntimeTarget readiness is unavailable.');
      requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
      const connectionId = input.sessionAuthority.connectionId?.(physicalConnection) ?? undefined;
      const acceptedReadiness: NanoHostPhysicalReadiness = {
        connectionGeneration,
        ...(connectionId ? { connectionId } : {}),
        deleteRepeatSupported: readiness.deleteRepeat === true,
        liveSandboxes: observation.liveSandboxes,
        liveMounts: observation.liveMounts,
        physicalEpoch,
        receiptStoreId,
        runtimeTarget,
      };
      await requireCurrentReadinessAsync(acceptedReadiness);
      requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
      await native.owner.releaseRefusal?.reconcile();
      requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
      await requireCurrentReadinessAsync(acceptedReadiness);
      requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
      const tenureBinding = input.sessionAuthority.bindSessionTargetTenure?.(physicalConnection, {
        targetId: runtimeTarget.targetId,
        deploymentId: runtimeTarget.deploymentId,
        physicalEpoch,
        receiptStoreId,
      });
      if (tenureBinding) {
        native.publicationBarrier?.registerActiveConnection({
          ...tenureBinding,
          connectionGeneration,
        });
      }
      readyPhysicalConnections.set(physicalConnection, acceptedReadiness);
      currentReadiness = acceptedReadiness;
      // H2 starts a lease. Reattaching the same Online Epoch changes carriage only (P1/R2).
      if (
        !hostLease ||
        !sameHost(hostLease.target, runtimeTarget) ||
        hostLease.loss.signal.aborted
      ) {
        armHostLease(runtimeTarget, physicalEpoch);
      } else if (hostLease.physicalEpoch !== physicalEpoch) {
        const previous = hostLease;
        armHostLease(runtimeTarget, physicalEpoch);
        previous.loss.abort();
      }
    },

    async route(physicalConnection, request) {
      requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
      if (request.path === HARNESS_LOGIN_PATH)
        throw effectTransportError(409, 'Native Login requires its private physical route.');
      const isHarnessRoute =
        request.path === HARNESS_POLL_PATH || request.path === HARNESS_RESULT_PATH;
      if (isHarnessRoute) {
        const readiness = readyPhysicalConnections.get(physicalConnection);
        if (
          request.family !== 'worker-control' ||
          request.credentialClass !== 'harness' ||
          !readiness
        ) {
          throw new Error('NanoHost private Harness route is not admitted.');
        }
        await requireCurrentReadinessAsync(readiness);
        assertCurrentCarriage(physicalConnection, readiness);
        return;
      }
      if (request.credentialClass !== request.family) {
        throw new Error('NanoHost route credential class does not match its family.');
      }
      const prefix =
        request.family === 'worker-control'
          ? '/worker-control/'
          : request.family === 'inference'
            ? '/inference/'
            : '/capabilities/';
      if (!request.path.startsWith(prefix) || request.path.startsWith('//')) {
        throw new Error('NanoHost route path does not match its family.');
      }
      if (request.family === 'worker-control' && request.body.byteLength > CONTROL_BODY_MAX_BYTES) {
        throw new Error('NanoHost worker-control body exceeds its bound.');
      }
      if (request.family === 'capability' && request.body.byteLength > CAPABILITY_BODY_MAX_BYTES) {
        throw new Error('NanoHost capability body exceeds its bound.');
      }
      if (!input.routeHandler) {
        return;
      }
      return input.routeHandler(request);
    },
  };
}

/** Captures a pure durable writer-hold snapshot off-Main before inspecting storage (R4 / B-P5). */
async function captureWriterHoldSnapshot(
  readiness: NanoHostPhysicalReadiness,
  command: Readonly<Record<string, unknown>>,
  readStorageBinding: CreateNanoHostSessionDispatchInput['readStorageBinding']
): Promise<DurableStorageWriterHoldSnapshot | undefined> {
  const { runtimeTarget, physicalEpoch, connectionGeneration } = readiness;
  const { targetId, deploymentId } = runtimeTarget;
  const storage = runtimeTarget.nativeStorage;
  const { storageRef, attachmentGeneration } = command;
  if (!storage || !readStorageBinding || typeof storageRef !== 'string') return;
  const snapshot = storage.v2
    ? await storage.v2.readNanoHostSnapshot(
        'nanohost.storage-binding-by-ref',
        { storageRef },
        deadlineFromTimeoutMs(10_000)
      )
    : await readNanoHostObservationAsync(
        runtimeTarget.coreDb.dataRoot,
        'nanohost.storage-binding-by-ref',
        { storageRef }
      );
  const binding = snapshot.state === 'value' ? snapshot.value : null;
  if (
    !binding?.writerHold ||
    !binding.currentSandboxBindingRef ||
    binding.attachmentGeneration !== attachmentGeneration ||
    binding.runtimeTargetId !== targetId ||
    binding.deploymentId !== deploymentId
  )
    return;
  return {
    storageRef,
    revision: binding.revision,
    attachmentGeneration: binding.attachmentGeneration,
    sandboxBindingRef: binding.currentSandboxBindingRef,
    targetId,
    deploymentId,
    physicalEpoch,
    connectionGeneration,
    scopeDigest: binding.scopeDigest,
    layoutDigest: binding.layoutDigest,
    targets: binding.targets.map(({ target, volumeRef }) => ({ target, volumeRef })),
  };
}

/** Resolves a durably captured writer hold from Host storage inspection evidence (R4). */
async function resolveCapturedWriterHold(
  owner: NonNullable<NanoHostReadinessRuntimeTarget['nativeStorage']>['owner'],
  hold: DurableStorageWriterHoldSnapshot,
  body: unknown
): Promise<void> {
  const result = RetirementInspectionReceiptSchema.shape.result.safeParse(body);
  if (!result.success || !('storageRef' in result.data)) return;
  const observed = result.data;
  if (observed.storageRef !== hold.storageRef || observed.attachment !== null) return;
  const retainedTargets = new Map(hold.targets.map(({ target, volumeRef }) => [target, volumeRef]));
  const available =
    observed.state === 'available' &&
    observed.scopeDigest === hold.scopeDigest &&
    observed.layoutDigest === hold.layoutDigest &&
    observed.targets.length === retainedTargets.size &&
    observed.targets.every(({ target, volumeRef, initialized }) => {
      if (!initialized || retainedTargets.get(target) !== volumeRef) return false;
      return retainedTargets.delete(target);
    });
  const missing =
    observed.state === 'missing' &&
    observed.scopeDigest === null &&
    observed.layoutDigest === null &&
    observed.targets.length === 0;
  if (!available && !missing) return; // An unavailable or ambiguous read is not loss.
  await owner.harnessLifecycle({
    kind: 'sandbox.resolve-writer-hold',
    storageRef: hold.storageRef,
    expectedRevision: hold.revision,
    attachmentGeneration: hold.attachmentGeneration,
    sandboxBindingRef: hold.sandboxBindingRef,
    observer: {
      targetId: hold.targetId,
      physicalEpoch: hold.physicalEpoch,
      connectionGeneration: hold.connectionGeneration,
    },
    outcome: available ? 'available' : 'lost',
    timestamp: new Date().toISOString(),
  });
}

/** Checks durable readiness through the shared off-Main RuntimeTarget storage read. */
async function requireCurrentReadinessAsync(readiness: NanoHostPhysicalReadiness): Promise<string> {
  const { runtimeTarget } = readiness;
  const v2 = runtimeTarget.nativeStorage?.v2;
  if (v2) {
    const observed = await v2.readNanoHostSnapshot(
      'nanohost.runtime-target',
      { targetId: runtimeTarget.targetId },
      deadlineFromTimeoutMs(10_000)
    );
    if (observed.state === 'proved-absent') {
      return assertCurrentReadiness(readiness, null);
    }
    if (observed.state !== 'value') {
      throw effectTransportError(503, 'NanoHost RuntimeTarget storage is unavailable.');
    }
    return assertCurrentReadiness(readiness, observed.value);
  }
  const dataRoot = runtimeTarget.nativeStorage?.dataRoot ?? runtimeTarget.coreDb.dataRoot;
  let target: NanoHostRuntimeTargetRecord | null;
  try {
    target = await readNanoHostRuntimeTargetOffMain(dataRoot, runtimeTarget.targetId, {
      timeoutMs: 10_000,
    });
  } catch (cause) {
    throw new EffectTransportError(503, 'NanoHost RuntimeTarget storage is unavailable.', {
      cause,
    });
  }
  return assertCurrentReadiness(readiness, target);
}

function assertCurrentReadiness(
  readiness: NanoHostPhysicalReadiness,
  target: NanoHostRuntimeTargetRecord | null
): string {
  if (
    !target ||
    target.targetId !== readiness.runtimeTarget.targetId ||
    target.identityId !== readiness.runtimeTarget.identityId ||
    target.deploymentId !== readiness.runtimeTarget.deploymentId ||
    target.connectionGeneration !== readiness.connectionGeneration ||
    target.physicalEpoch !== readiness.physicalEpoch ||
    target.receiptStoreId !== readiness.receiptStoreId ||
    !isNanoHostReadyObservation(
      { ...target, liveSandboxes: readiness.liveSandboxes, liveMounts: readiness.liveMounts },
      true
    )
  ) {
    throw new Error('NanoHost effect dispatch has no current physical Epoch authority.');
  }
  return readiness.physicalEpoch;
}

/** Matches the process connection to the original worker-selected read-only target. */
function matchesRetirementInspectionTarget(
  intent: RetirementInspectionIntent,
  readiness: NanoHostPhysicalReadiness
): boolean {
  const { target } = intent;
  const { runtimeTarget } = readiness;
  return (
    target.targetId === runtimeTarget.targetId &&
    target.identityId === runtimeTarget.identityId &&
    target.deploymentId === runtimeTarget.deploymentId &&
    target.connectionGeneration === readiness.connectionGeneration &&
    target.physicalEpoch === readiness.physicalEpoch &&
    target.receiptStoreId === readiness.receiptStoreId
  );
}

/**
 * Installs readiness and the three fixed semantic projections on the native session.
 *
 * Readiness is registered as private pre-auth transport carriage. The semantic
 * paths preserve method, query, headers, body, status, response headers, and
 * response bytes while delegating decisions to the existing App owners
 * after public route matching. None becomes a public App API or proxy route.
 *
 * @param input App and authoritative dispatcher owned by the composition root.
 */
export function registerNanoHostSessionSemanticRoutes(
  input: RegisterNanoHostSessionSemanticRoutesInput
): void {
  // Only this live transport owner holds raw command bytes. Neither restart nor changed binding can replay them.
  const deliveries = new Map<string, HarnessDelivery>();
  // Tracks the first accepted canonical live Worker report per Sandbox session to enforce RG-B7 poll continuity.
  const acceptedHarnessReports = new Map<string, string>();
  const acceptedHarnessAdapterKinds = new Map<string, string>();
  /** Drops private bytes and both bounded timers after settlement or loss of the live owner. */
  const releaseDelivery = (delivery: HarnessDelivery) => {
    if (deliveries.get(delivery.command.harnessInstanceId) !== delivery) return;
    deliveries.delete(delivery.command.harnessInstanceId);
    clearTimeout(delivery.releaseTimer);
    if (delivery.proofTimer) clearTimeout(delivery.proofTimer);
  };
  /** Compares repeated carriage after removing the one live-only session-open allowance. */
  const repeatedCarriageInvariant = (command: NanoHostHarnessCommand) => {
    if (command.operation !== 'session.open') return command;
    const body = Object.fromEntries(
      Object.entries(command.body).filter(([name]) => name !== 'openAllowanceMs')
    );
    return { ...command, body };
  };
  /** Reads exact dispatched authority off-Main; an accepted result or fenced successor always wins. */
  const pendingDelivery = async (command: NanoHostHarnessCommand, signal?: AbortSignal) => {
    if (!input.nativeStorage && !input.coreDb) return undefined;
    const params = {
      harnessInstanceId: command.harnessInstanceId,
      operationId: command.operationId,
    };
    const deadline = deadlineFromTimeoutMs(10_000);
    if (input.nativeStorage?.state === 'ready' && input.nativeStorage.value.v2) {
      const snapshot = await input.nativeStorage.value.v2.readNanoHostSnapshot(
        'nanohost.pending-harness-delivery',
        params,
        deadline,
        signal
      );
      if (snapshot.state === 'proved-absent') return undefined;
      if (snapshot.state === 'value') return snapshot.value ?? undefined;
    } else if (input.coreDb) {
      const snapshot = await readNanoHostObservationAsync(
        input.coreDb.dataRoot,
        'nanohost.pending-harness-delivery',
        params,
        { deadline, ...(signal ? { signal } : {}) }
      );
      if (snapshot.state === 'proved-absent') return undefined;
      if (snapshot.state === 'value') return snapshot.value ?? undefined;
    }
    throw effectTransportError(503, 'NanoHost Harness delivery storage is unavailable.');
  };
  /** Settles incomplete delivery immediately through the existing unknown/cleanup owner. */
  const failDelivery = async (command: NanoHostHarnessCommand) => {
    const delivery = deliveries.get(command.harnessInstanceId);
    if (delivery?.command.operationId === command.operationId) releaseDelivery(delivery);
    if (command.operation === 'session.inspect' && command.body.adoption) {
      // The existing waiter knows whether a first-send right was actually handed off.
      input.harnessCommandDeliveryFailed?.(command);
      return;
    }
    try {
      const pending = await pendingDelivery(command);
      if (!pending) return;
      const unknown = {
        harnessBindingRef: pending.harnessBindingRef,
        operationId: command.operationId,
        timestamp: new Date().toISOString(),
      };
      if (input.nativeStorage?.state === 'ready') {
        await input.nativeStorage.value.owner.harnessLifecycle({
          ...unknown,
          kind: 'operation.unknown',
        });
      } else if (input.coreDb) {
        await markNanoHostHarnessOperationUnknown(input.coreDb, unknown);
      }
    } catch (failure) {
      input.harnessCommandDeliveryFailed?.(command, failure);
      return;
    }
    input.harnessCommandDeliveryFailed?.(command);
  };
  input.app.use('/api/nanohost/transport/session/readiness', async (context) => {
    if (context.req.method !== 'POST') {
      return context.body(null, 405, { allow: 'POST' });
    }
    try {
      if (input.nativeStorage?.state === 'unavailable')
        throw effectTransportError(503, 'NanoHost RuntimeTarget readiness is unavailable.');
      if (context.req.header('content-type') !== 'application/json') {
        throw new Error('NanoHost readiness content type must be application/json.');
      }
      const physicalConnection = requirePhysicalConnection(context.env);
      if (!input.dispatch.readiness) {
        throw new Error('NanoHost readiness dispatcher is unavailable.');
      }
      const body = new Uint8Array(await context.req.arrayBuffer());
      if (!input.coreDb || !input.nanoHostConfig) {
        throw new Error('NanoHost RuntimeTarget readiness composition is unavailable.');
      }
      await input.dispatch.readiness(physicalConnection, body, {
        coreDb: input.coreDb,
        deploymentId: input.nanoHostConfig.deploymentId,
        identityId: input.nanoHostConfig.identityId,
        targetId: input.nanoHostConfig.identityId,
        ...(input.nativeStorage?.state === 'ready'
          ? { nativeStorage: input.nativeStorage.value }
          : {}),
      });
      return context.body(null, 204);
    } catch (error) {
      return await projectClassifiedRouteError(
        'effect-other',
        error,
        (context.env as { readonly outgoing?: Http2ServerResponse } | undefined)?.outgoing,
        input.nativeStorage?.state === 'ready' ? input.nativeStorage.value : undefined
      );
    }
  });

  input.app.notFound(async (context) => {
    // Core semantic request entry precedes body collection, admission and the dispatch transaction.
    const receivedAt = performance.now();
    const path = context.req.path;
    const family = path.startsWith('/worker-control/')
      ? 'worker-control'
      : path.startsWith('/inference/')
        ? 'inference'
        : path.startsWith('/capabilities/')
          ? 'capability'
          : null;
    if (!family) {
      return context.text('404 Not Found', 404);
    }
    if (context.req.method !== 'POST') {
      return context.body(null, 405, { allow: 'POST' });
    }
    try {
      const request = context.req.raw;
      const bodyBuffer = await readBoundedSemanticBody(
        request,
        family === 'worker-control'
          ? CONTROL_BODY_MAX_BYTES
          : family === 'inference'
            ? INFERENCE_BODY_MAX_BYTES
            : CAPABILITY_BODY_MAX_BYTES
      );
      const body = new Uint8Array(bodyBuffer);
      const isHarnessRoute = path === HARNESS_POLL_PATH || path === HARNESS_RESULT_PATH;
      if (isHarnessRoute) {
        if (input.nativeStorage?.state === 'unavailable' || (input.nativeStorage && !input.coreDb))
          throw effectTransportError(503, 'NanoHost Harness deciding storage is unavailable.');
        const nativeHarness = input.nativeStorage ? input.nativeHarnessLifecycle : undefined;
        if (!input.coreDb) {
          throw new Error('NanoHost private Harness storage is unavailable.');
        }
        if (request.headers.has('authorization')) {
          throw new Error('NanoHost private Harness route rejects bearer authorization.');
        }
        const sandboxIntegrationBindingRef = request.headers.get(INTEGRATION_BINDING_HEADER);
        if (
          !sandboxIntegrationBindingRef ||
          sandboxIntegrationBindingRef.length > 512 ||
          sandboxIntegrationBindingRef.includes(',') ||
          /[\r\n\0]/.test(sandboxIntegrationBindingRef)
        ) {
          throw new Error('NanoHost private Sandbox Integration binding is missing or ambiguous.');
        }
        if (request.headers.get('content-type') !== 'application/json') {
          throw new Error('NanoHost private Harness content type must be application/json.');
        }
        const physicalConnection = requirePhysicalConnection(context.env);
        const checkHarnessCarriage = () =>
          input.dispatch.route(physicalConnection, {
            body,
            credentialClass: 'harness',
            family: 'worker-control',
            path,
          });
        await checkHarnessCarriage();
        const value = parseJsonObject(body, 'NanoHost private Harness body is invalid.');
        if (path === HARNESS_POLL_PATH) {
          if (value.schemaVersion !== 2) {
            throw new Error('NanoHost private Harness poll body is invalid.');
          }
          const sandboxBindingRef = request.headers.get(SANDBOX_BINDING_HEADER);
          if (!isSandboxBridgeBinding(sandboxBindingRef))
            throw effectTransportError(503, 'NanoHost Sandbox bridge binding is unavailable.');
          const recordRefusal = input.dispatch.recordSandboxReleaseRefusal;
          const reportKey = `${sandboxIntegrationBindingRef}\0${sandboxBindingRef}`;
          const previousCanonicalReport = acceptedHarnessReports.get(reportKey);
          const verifyWorkerContract = async (options?: {
            readonly requiredAdapterKind?: string | undefined;
            readonly requiredFeatures?: readonly string[] | undefined;
          }): Promise<string> => {
            try {
              const accepted = requireCompatibleWorkerContract(value.report, {
                ...(previousCanonicalReport !== undefined ? { previousCanonicalReport } : {}),
                ...(options?.requiredAdapterKind !== undefined
                  ? { requiredAdapterKind: options.requiredAdapterKind }
                  : {}),
                ...(options?.requiredFeatures !== undefined
                  ? { requiredFeatures: options.requiredFeatures }
                  : {}),
              });
              const canonical = canonicalWorkerLiveReport(accepted);
              if (previousCanonicalReport === undefined) {
                acceptedHarnessReports.set(reportKey, canonical);
              }
              return canonical;
            } catch (error) {
              if (recordRefusal && error instanceof WorkerReleaseIncompatibleError) {
                try {
                  await recordRefusal(
                    physicalConnection,
                    sandboxIntegrationBindingRef,
                    sandboxBindingRef
                  );
                } catch (refusalError) {
                  throw effectTransportError(
                    503,
                    'NanoHost Sandbox release refusal is unavailable.',
                    { cause: refusalError }
                  );
                }
              }
              throw error;
            }
          };
          await verifyWorkerContract();
          if (input.nativeStorage && !nativeHarness)
            throw effectTransportError(503, 'NanoHost Harness deciding storage is unavailable.');
          const adapter = context.env as {
            incoming?: import('node:http2').Http2ServerRequest;
            outgoing?: import('node:http2').Http2ServerResponse;
          };
          const { incoming, outgoing } = adapter;
          const refusal =
            input.nativeStorage?.state === 'ready'
              ? input.nativeStorage.value.owner.releaseRefusal
              : undefined;
          const cancelled = () =>
            request.signal.aborted ||
            incoming?.aborted ||
            incoming?.stream.destroyed ||
            incoming?.stream.rstCode;
          if (cancelled()) {
            return context.body(null, 204);
          }
          const progress = readHarnessPollProgress(value);
          let delivery: HarnessDelivery | undefined;
          for (const candidate of deliveries.values()) {
            if (
              candidate.integrationBindingRef !== sandboxIntegrationBindingRef ||
              candidate.sandboxBindingRef !== sandboxBindingRef
            )
              continue;
            if (!(await pendingDelivery(candidate.command, request.signal))) {
              releaseDelivery(candidate);
              continue;
            }
            if (deliveries.get(candidate.command.harnessInstanceId) !== candidate) continue;
            if (
              candidate.proofExpiresAt !== undefined &&
              performance.now() >= candidate.proofExpiresAt
            ) {
              await failDelivery(candidate.command);
              continue;
            }
            if (progress?.get(candidate.command.harnessInstanceId) === candidate.command.sequence) {
              delivery = candidate;
              break;
            }
          }
          await checkHarnessCarriage();
          if (cancelled()) return context.body(null, 204);
          if (
            delivery &&
            refusal &&
            (await refusal.withCarriage(
              sandboxIntegrationBindingRef,
              sandboxBindingRef,
              (fenced) => fenced
            ))
          )
            return context.body(null, 204);
          const dispatchStarted = performance.now();
          let command =
            delivery?.command ??
            (nativeHarness
              ? await nativeHarness.dispatch({ sandboxIntegrationBindingRef, sandboxBindingRef })
              : await dispatchNanoHostHarnessOperation(input.coreDb, {
                  sandboxIntegrationBindingRef,
                  sandboxBindingRef,
                }));
          const committedAt = performance.now();
          const launch: {
            check?: (adoptionContradicted?: boolean) => void | Promise<void>;
            workspaceId?: string;
            mintSessionOpenHandoff?: () => NanoHostHarnessCommand;
          } = {};
          if (command) {
            if (!input.harnessCommandDispatched)
              throw new Error('NanoHost Harness native delivery admission is unavailable.');
            // Repeated carriage uses the same exact invocation and cannot renew its allowance.
            const selectedCommand = command;
            try {
              command = await input.harnessCommandDispatched(
                selectedCommand,
                request.signal,
                (check, workspaceId, mintSessionOpenHandoff) => {
                  launch.check = check;
                  if (workspaceId) launch.workspaceId = workspaceId;
                  if (mintSessionOpenHandoff) {
                    launch.mintSessionOpenHandoff = mintSessionOpenHandoff;
                  }
                }
              );
            } catch (error) {
              if (
                selectedCommand.operation === 'turn.steer' &&
                !isNativeAcknowledgementUnavailable(error)
              )
                await failDelivery(selectedCommand);
              throw error;
            }
          }
          const boundAt = performance.now();
          if (!command) return context.body(null, 204);
          if (command.operation === 'session.open' && typeof command.body.adapterId === 'string') {
            await verifyWorkerContract({ requiredAdapterKind: command.body.adapterId });
            acceptedHarnessAdapterKinds.set(command.harnessInstanceId, command.body.adapterId);
          } else if (command.operation === 'turn.steer') {
            const steerDataRoot =
              input.nativeStorage?.state === 'ready'
                ? (input.nativeStorage.value.dataRoot ?? input.coreDb.dataRoot)
                : input.coreDb.dataRoot;
            const adapterKind =
              typeof command.body.adapterId === 'string'
                ? command.body.adapterId
                : (acceptedHarnessAdapterKinds.get(command.harnessInstanceId) ??
                  (await readHarnessAdapterIdOffMain(steerDataRoot, command.harnessInstanceId)) ??
                  undefined);
            await verifyWorkerContract({
              requiredAdapterKind: adapterKind,
              requiredFeatures: [WORKER_LIVE_STEER_FEATURE],
            });
          }
          const handed = command;
          const canHandOff = () => {
            if (cancelled() || (delivery && deliveries.get(handed.harnessInstanceId) !== delivery))
              return false;
            input.dispatch.assertHarnessHandoff?.(physicalConnection);
            return true;
          };
          if (!canHandOff() || !(await pendingDelivery(handed, request.signal)) || !canHandOff())
            return context.body(null, 204);
          await checkHarnessCarriage();
          if (!canHandOff()) return context.body(null, 204);
          const preBind =
            handed.operation === 'session.inspect'
              ? HarnessCommandBodySchemas['session.inspect'].parse(handed.body).adoption
              : undefined;
          const adoptionContradicted =
            preBind !== undefined &&
            (!progress ||
              progress.size !== preBind.roster.length ||
              preBind.roster.some(
                ({ harnessInstanceId, nextSequence }) =>
                  progress.get(harnessInstanceId) !== nextSequence
              ));
          if (adoptionContradicted && !delivery) {
            await failDelivery(handed);
            return context.body(null, 204);
          }
          const unrefreshedHandoffCommand = handed;
          const handoff = (fenced: boolean): Response => {
            if (fenced || !canHandOff()) return context.body(null, 204);
            let handedCommand = unrefreshedHandoffCommand;
            if (handedCommand.operation === 'session.open') {
              if (!launch.mintSessionOpenHandoff) {
                throw new Error('NanoHost session.open lacks live handoff authority.');
              }
              try {
                handedCommand = launch.mintSessionOpenHandoff();
              } catch {
                // No byte was emitted; the original invocation deadline owns the refusal.
                return context.body(null, 204);
              }
            }
            const handed = handedCommand;
            const wire = JSON.stringify(handed);
            if (delivery) {
              const previousAllowance =
                delivery.command.operation === 'session.open' &&
                typeof delivery.command.body.openAllowanceMs === 'number'
                  ? delivery.command.body.openAllowanceMs
                  : undefined;
              const nextAllowance =
                handed.operation === 'session.open' &&
                typeof handed.body.openAllowanceMs === 'number'
                  ? handed.body.openAllowanceMs
                  : undefined;
              if (
                canonicalJsonText(repeatedCarriageInvariant(delivery.command)) !==
                  canonicalJsonText(repeatedCarriageInvariant(handed)) ||
                (handed.operation === 'session.open' &&
                  (previousAllowance === undefined ||
                    nextAllowance === undefined ||
                    nextAllowance > previousAllowance))
              )
                throw new Error('NanoHost Harness repeated carriage changed its exact handed.');
            }
            const encodedAt = performance.now();
            if (!delivery && progress?.get(handed.harnessInstanceId) === handed.sequence) {
              const selected = handed;
              const releaseTimer = setTimeout(() => {
                const current = deliveries.get(selected.harnessInstanceId);
                if (current?.command.operationId === selected.operationId) releaseDelivery(current);
              }, NANO_HOST_HARNESS_RESULT_BUDGET_MS);
              releaseTimer.unref();
              delivery = {
                command: handed,
                integrationBindingRef: sandboxIntegrationBindingRef,
                sandboxBindingRef,
                releaseTimer,
                carriage: 0,
              };
              deliveries.set(handed.harnessInstanceId, delivery);
            }
            if (delivery?.proofTimer) clearTimeout(delivery.proofTimer);
            if (delivery) {
              delete delivery.proofTimer;
              delete delivery.proofExpiresAt;
            }
            const selectedDelivery = delivery;
            const carriage = delivery ? ++delivery.carriage : 0;
            const selected = handed;
            try {
              console.error(
                JSON.stringify({
                  event: 'worker.harness.dispatched',
                  harnessInstanceId: handed.harnessInstanceId,
                  operationId: handed.operationId,
                  operation: handed.operation,
                  sequence: handed.sequence,
                  bodyBytes: Buffer.byteLength(wire),
                  redelivered: carriage > 1,
                  dispatchMs: Math.round(committedAt - dispatchStarted),
                  bindingMs: Math.round(boundAt - committedAt),
                  encodingMs: Math.round(encodedAt - boundAt),
                  at: new Date().toISOString(),
                })
              );
            } catch {
              /* Diagnostic sink failure has no execution authority. */
            }
            observeHarnessResponse(context, handed, { receivedAt, committedAt }, () => {
              if (!selectedDelivery) {
                void failDelivery(selected);
                return;
              }
              const isCurrentCarriage = () =>
                deliveries.get(selected.harnessInstanceId) === selectedDelivery &&
                selectedDelivery.carriage === carriage;
              if (!isCurrentCarriage() || selectedDelivery.proofExpiresAt !== undefined) return;
              selectedDelivery.proofExpiresAt = performance.now() + HARNESS_DELIVERY_PROOF_MS;
              selectedDelivery.proofTimer = setTimeout(
                () => void failDelivery(selected),
                HARNESS_DELIVERY_PROOF_MS
              );
              selectedDelivery.proofTimer.unref();
              void pendingDelivery(selected).then(
                (pending) => {
                  if (!pending && isCurrentCarriage()) releaseDelivery(selectedDelivery);
                },
                () => {
                  // An exact refusal still settles the live waiter through its existing owner.
                  if (isCurrentCarriage()) void failDelivery(selected);
                }
              );
            });
            if (!refusal || !outgoing)
              return context.body(wire, 200, { 'content-type': 'application/json' });
            outgoing.writeHead(200, { 'content-type': 'application/json' });
            outgoing.end(wire);
            return RESPONSE_ALREADY_SENT;
          };
          const carry = async () => {
            if (!canHandOff()) return context.body(null, 204);
            if (launch.check) {
              try {
                await launch.check(adoptionContradicted);
              } catch {
                // This writer emitted no bytes. An earlier carriage, if any, remains unknown.
                if (preBind) void failDelivery(handed);
                return context.body(null, 204);
              }
              if (!canHandOff()) return context.body(null, 204);
            }
            // Keep the final fence and handoff together after the launch check has settled.
            return refusal
              ? refusal.withCarriage(sandboxIntegrationBindingRef, sandboxBindingRef, handoff)
              : handoff(false);
          };
          return launch.workspaceId
            ? await withWorkerWorkspaceMembership(
                input.coreDb,
                { mode: 'workspace', workspaceId: launch.workspaceId },
                carry
              )
            : await carry();
        }
        const result = HarnessResultEnvelopeReaderSchema.parse(value);
        if (input.nativeStorage && !nativeHarness)
          throw effectTransportError(503, 'NanoHost Harness deciding storage is unavailable.');
        const completedAt = new Date().toISOString();
        const originalResult = {
          sandboxIntegrationBindingRef,
          result,
          timestamp: completedAt,
        };
        const settlement = nativeHarness
          ? await nativeHarness.settle(originalResult)
          : await settleNanoHostHarnessOperation(input.coreDb, originalResult);
        if (!input.harnessResultSettled)
          throw new Error('NanoHost Harness native result consumer is unavailable.');
        // Exact result replay must cross the same durable consumer boundary before HTTP ACK.
        await input.harnessResultSettled(
          result,
          settlement === 'settled'
            ? { disposition: 'settled', completedAt }
            : { disposition: 'replayed' }
        );
        const settledDelivery = deliveries.get(result.harnessInstanceId);
        if (settledDelivery?.command.operationId === result.operationId)
          releaseDelivery(settledDelivery);
        try {
          console.error(
            JSON.stringify({
              event: 'worker.harness.result.accepted',
              harnessInstanceId: result.harnessInstanceId,
              operationId: result.operationId,
              sequence: result.sequence,
              disposition: result.disposition,
              at: new Date().toISOString(),
            })
          );
        } catch {
          /* Diagnostic sink failure has no execution authority. */
        }
        return context.body(null, 204);
      }
      if (path === HARNESS_LOGIN_PATH) {
        if (family !== 'worker-control')
          throw effectTransportError(409, 'Native Login requires worker-control authority.');
        if (!input.dispatch.harnessLogin)
          return asApiError(
            'Native Login lifecycle is unavailable.',
            'worker_login_unavailable',
            503
          );
        return await input.dispatch.harnessLogin(
          requirePhysicalConnection(context.env),
          new Request(request.url, {
            body: bodyBuffer,
            headers: request.headers,
            method: 'POST',
            signal: request.signal,
          })
        );
      }
      await input.dispatch.route(requirePhysicalConnection(context.env), {
        body,
        credentialClass: family,
        family,
        path,
      });
      const target = new URL(request.url);
      target.pathname =
        family === 'worker-control'
          ? `/api${target.pathname}`
          : family === 'inference'
            ? `/api/worker-inference${target.pathname.slice('/inference'.length)}`
            : `/api/worker-capabilities${target.pathname.slice('/capabilities'.length)}`;
      return input.app.fetch(
        new Request(target, {
          body: bodyBuffer,
          headers: request.headers,
          method: 'POST',
        })
      );
    } catch (error) {
      return await projectClassifiedRouteError(
        'effect-other',
        error,
        (context.env as { readonly outgoing?: Http2ServerResponse } | undefined)?.outgoing,
        input.nativeStorage?.state === 'ready' ? input.nativeStorage.value : undefined
      );
    }
  });
}

/** One native sampler; resets wait for observation, and a late maximum is carried once. */
const HARNESS_RESPONSE_DELAY_RESOLUTION_MS = 10;
const harnessResponseEventLoopDelay = monitorEventLoopDelay({
  resolution: HARNESS_RESPONSE_DELAY_RESOLUTION_MS,
});
harnessResponseEventLoopDelay.enable();
let harnessResponseDelayWindowStartedAt = performance.now();
let harnessResponseDelayReportedMax = 0;
let harnessResponseDelayCarryMax = 0;
let harnessResponseDelayCarryStartedAt = harnessResponseDelayWindowStartedAt;
let harnessResponseDelayResetPending = false;
let harnessResponseDelayResetCount = 0;
let harnessResponseDelayResetCheckedAt = harnessResponseDelayWindowStartedAt;

/** Joins a post-response native sample without a timer; one unreferenced check is pending at most. */
function resetHarnessResponseDelayAfterSample(): void {
  const checkedAt = performance.now();
  const count = harnessResponseEventLoopDelay.count;
  const checkWasDelayed =
    checkedAt - harnessResponseDelayResetCheckedAt > 2 * HARNESS_RESPONSE_DELAY_RESOLUTION_MS;
  harnessResponseDelayResetCheckedAt = checkedAt;
  if (checkWasDelayed) {
    // Another callback may have blocked after sampling but before this check; join a fresh sample.
    harnessResponseDelayResetCount = count;
  }
  if (count <= harnessResponseDelayResetCount) {
    setImmediate(resetHarnessResponseDelayAfterSample).unref();
    return;
  }
  const maximum = harnessResponseEventLoopDelay.max;
  if (maximum > harnessResponseDelayReportedMax) {
    // Preserve an observation that no terminal record has yet reported, even if the sink failed.
    if (!harnessResponseDelayCarryMax) {
      harnessResponseDelayCarryStartedAt = harnessResponseDelayWindowStartedAt;
    }
    harnessResponseDelayCarryMax = Math.max(harnessResponseDelayCarryMax, maximum);
  }
  harnessResponseEventLoopDelay.reset();
  harnessResponseDelayWindowStartedAt = checkedAt;
  harnessResponseDelayReportedMax = 0;
  harnessResponseDelayResetPending = false;
}

/** Fences known incomplete delivery once; completed native writes remain evidence, never receipt. */
function observeHarnessResponse(
  context: Context,
  command: NanoHostHarnessCommand,
  timing: { readonly receivedAt: number; readonly committedAt: number },
  onIncompleteDelivery: () => void
): void {
  const bindings = context.env as
    | {
        outgoing?: import('node:http2').Http2ServerResponse;
        incoming?: import('node:http2').Http2ServerRequest;
      }
    | undefined;
  const outgoing = bindings?.outgoing;
  if (!outgoing) return;
  const started = performance.now();
  const { harnessInstanceId, operationId, operation, sequence } = command;
  let completedReported = false;
  let failed = false;
  /** Removes native observers only when carriage closes, not when local writes finish. */
  const cleanup = () => {
    outgoing.off('finish', written);
    outgoing.off('close', closed);
    bindings?.incoming?.off('aborted', aborted);
    bindings?.incoming?.stream.off('close', closed);
  };
  /** Reports local completion as evidence while retaining late peer-reset observation. */
  const finish = (outcome: 'completed' | 'reset' | 'aborted') => {
    const resetCode = bindings?.incoming?.stream.rstCode ?? null;
    const incomplete = Boolean(resetCode) || outcome !== 'completed';
    if (failed || (!incomplete && completedReported)) return;
    if (incomplete) {
      failed = true;
      cleanup();
      onIncompleteDelivery();
    } else completedReported = true;
    const observedAt = performance.now();
    const sampledMaximum = harnessResponseEventLoopDelay.max;
    const eventLoopDelayMaxMs = Math.round(
      Math.max(sampledMaximum, harnessResponseDelayCarryMax) / 1_000_000
    );
    const windowStartedAt = harnessResponseDelayCarryMax
      ? Math.min(harnessResponseDelayWindowStartedAt, harnessResponseDelayCarryStartedAt)
      : harnessResponseDelayWindowStartedAt;
    const eventLoopDelayWindowMs = Math.round(observedAt - windowStartedAt);
    harnessResponseDelayCarryMax = 0;
    harnessResponseDelayReportedMax = Math.max(harnessResponseDelayReportedMax, sampledMaximum);
    // Resetting here erases a block whose native sampler callback is still pending.
    if (!harnessResponseDelayResetPending) {
      harnessResponseDelayResetCount = harnessResponseEventLoopDelay.count;
      harnessResponseDelayResetCheckedAt = observedAt;
      harnessResponseDelayResetPending = true;
      setImmediate(resetHarnessResponseDelayAfterSample).unref();
    }
    try {
      console.error(
        JSON.stringify({
          event: 'worker.harness.response',
          harnessInstanceId,
          operationId,
          operation,
          sequence,
          outcome,
          resetCode,
          durationMs: Math.round(observedAt - started),
          pollToDispatchMs: Math.round(timing.committedAt - timing.receivedAt),
          pollToResponseMs: Math.round(observedAt - timing.receivedAt),
          eventLoopDelayMaxMs,
          eventLoopDelayWindowMs,
          at: new Date().toISOString(),
        })
      );
    } catch {
      /* Diagnostic sink failure has no execution authority. */
    }
  };
  // Finish means only local write completion; a later native close may still carry peer CANCEL.
  const written = () =>
    finish(
      bindings?.incoming?.stream.rstCode || !outgoing.writableFinished ? 'reset' : 'completed'
    );
  const closed = () => {
    written();
    cleanup();
  };
  const aborted = () => finish('aborted');
  outgoing.once('finish', written);
  outgoing.once('close', closed);
  bindings?.incoming?.once('aborted', aborted);
  bindings?.incoming?.stream.once('close', closed);
}

/**
 * Registers the transport revision 5 object exchange and object-bound byte stream routes on the native NanoHost session.
 *
 * @param input App and authoritative dispatcher owned by the composition root.
 */
export function registerNanoHostSessionEffectRoutes(
  input: RegisterNanoHostSessionEffectRoutesInput
): void {
  let fileDataTransferActive = false;
  const assertExposureAvailable = (entry: string) => {
    if (input.exposureAvailable && !input.exposureAvailable(entry))
      throw effectTransportError(403, 'NanoHost resource is unavailable.');
  };
  const reserveFileData = (outgoing?: Http2ServerResponse) => {
    if (fileDataTransferActive)
      throw effectTransportError(409, 'NanoHost file-data transfer is already active.');
    fileDataTransferActive = true;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      fileDataTransferActive = false;
      outgoing?.off('close', release);
    };
    outgoing?.once('close', release);
    return release;
  };

  input.app.post('/api/nanohost/transport/objects/exchange', async (context) => {
    const outgoing = (context.env as { readonly outgoing?: Http2ServerResponse } | undefined)
      ?.outgoing;
    try {
      const path = '/api/nanohost/transport/objects/exchange';
      assertExposureAvailable(`POST ${path}`);
      requireNativeEffectResponse(context.env);
      const connection = requirePhysicalConnection(context.env);
      if (context.req.header('content-type') !== 'application/json') {
        throw effectTransportError(
          400,
          'NanoHost object exchange content type must be application/json.'
        );
      }
      if (!input.dispatch.objectExchange) {
        throw effectTransportError(503, 'NanoHost object exchange is unavailable.');
      }
      const bytes = await readBoundedSemanticBody(
        context.req.raw,
        NANOHOST_OBJECT_EXCHANGE_MAX_BYTES
      );
      const desired = await input.dispatch.objectExchange.exchange(
        connection,
        new Uint8Array(bytes)
      );
      return context.body(canonicalJsonText(desired), 200, {
        'content-type': 'application/json',
      });
    } catch (error) {
      return await projectClassifiedRouteError(
        'objects-exchange',
        error,
        outgoing,
        input.dispatch.readNativeStorage?.() ?? undefined
      );
    }
  });

  input.app.post('/api/nanohost/transport/objects/bytes/build-input', async (context) => {
    const path = '/api/nanohost/transport/objects/bytes/build-input';
    let outgoing: Http2ServerResponse | undefined;
    let release: (() => void) | undefined;
    try {
      outgoing = requireNativeEffectResponse(context.env);
      const native = outgoing;
      release = reserveFileData(native);
      const recheckAdmission = () => {
        assertExposureAvailable(`POST ${path}`);
        assertNativeEffectWritable(native);
      };
      recheckAdmission();
      if (!input.dispatch.objectExchange) {
        throw effectTransportError(503, 'NanoHost object exchange is unavailable.');
      }
      await input.dispatch.objectExchange.fetchBuildInput(
        requirePhysicalConnection(context.env),
        context.req.raw,
        recheckAdmission,
        (file, commit, signal) =>
          sendNativeEffectFile(
            native,
            {
              'content-length': String(file.byteLength),
              'content-type': FILE_DATA_CONTENT_TYPE,
              'x-openkit-object-id': file.objectId,
              [FILE_DATA_HEADERS.byteLength]: String(file.byteLength),
              [FILE_DATA_HEADERS.sha256]: file.sha256,
            },
            (transfer) => fileDataChunks(file.body, transfer),
            commit,
            signal
          )
      );
      return RESPONSE_ALREADY_SENT;
    } catch (error) {
      return await projectClassifiedRouteError('effect-image-result', error, outgoing);
    } finally {
      release?.();
    }
  });

  input.app.post('/api/nanohost/transport/objects/bytes/import', async (context) => {
    const path = '/api/nanohost/transport/objects/bytes/import';
    let outgoing: Http2ServerResponse | undefined;
    let release: (() => void) | undefined;
    try {
      outgoing = requireNativeEffectResponse(context.env);
      const native = outgoing;
      release = reserveFileData(native);
      const recheckAdmission = () => {
        assertExposureAvailable(`POST ${path}`);
        assertNativeEffectWritable(native);
      };
      recheckAdmission();
      await input.dispatch.objectExchange.fetchTransferImportBytes(
        requirePhysicalConnection(context.env),
        context.req.raw,
        recheckAdmission,
        (stream, commit, signal) => sendTransferImportStream(native, stream, commit, signal)
      );
      return RESPONSE_ALREADY_SENT;
    } catch (error) {
      return await projectClassifiedRouteError('effect-import-poll', error, outgoing);
    } finally {
      release?.();
    }
  });

  input.app.post('/api/nanohost/transport/objects/bytes/export', async (context) => {
    const path = '/api/nanohost/transport/objects/bytes/export';
    let release: (() => void) | undefined;
    try {
      const physicalConnection = requirePhysicalConnection(context.env);
      assertExposureAvailable(`POST ${path}`);
      release = reserveFileData();
      await input.dispatch.objectExchange.receiveTransferExportBytes(
        physicalConnection,
        context.req.raw
      );
      assertExposureAvailable(`POST ${path}`);
      return context.body(null, 204);
    } catch (error) {
      return await projectClassifiedRouteError(
        'effect-other',
        error,
        (context.env as { readonly outgoing?: Http2ServerResponse } | undefined)?.outgoing
      );
    } finally {
      release?.();
    }
  });

  input.app.post('/api/nanohost/transport/objects/bytes/collect-checks', async (context) => {
    const path = '/api/nanohost/transport/objects/bytes/collect-checks';
    try {
      const physicalConnection = requirePhysicalConnection(context.env);
      const recheckAdmission = () => assertExposureAvailable(`POST ${path}`);
      recheckAdmission();
      const { objectId, checks } = await input.dispatch.objectExchange.fetchTransferCollectChecks(
        physicalConnection,
        context.req.raw,
        recheckAdmission
      );
      return context.body(JSON.stringify(checks), 200, {
        'content-type': 'application/json',
        'x-openkit-object-id': objectId,
      });
    } catch (error) {
      return await projectClassifiedRouteError(
        'effect-other',
        error,
        (context.env as { readonly outgoing?: Http2ServerResponse } | undefined)?.outgoing
      );
    }
  });

  input.app.post('/api/nanohost/transport/objects/bytes/collect', async (context) => {
    const path = '/api/nanohost/transport/objects/bytes/collect';
    let release: (() => void) | undefined;
    try {
      const physicalConnection = requirePhysicalConnection(context.env);
      assertExposureAvailable(`POST ${path}`);
      release = reserveFileData();
      await input.dispatch.objectExchange.receiveTransferCollectCandidate(
        physicalConnection,
        context.req.raw
      );
      assertExposureAvailable(`POST ${path}`);
      return context.body(null, 204);
    } catch (error) {
      return await projectClassifiedRouteError(
        'effect-other',
        error,
        (context.env as { readonly outgoing?: Http2ServerResponse } | undefined)?.outgoing
      );
    } finally {
      release?.();
    }
  });
}

function isSandboxBridgeBinding(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[^!-~]|,/u.test(value)
  );
}

/** Parses one already-bounded private JSON object. */
function parseJsonObject(body: Uint8Array, message: string): Record<string, unknown> {
  try {
    const value = JSON.parse(Buffer.from(body).toString('utf8')) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(message);
    }
    return value as Record<string, unknown>;
  } catch {
    throw new Error(message);
  }
}

/** Requires the real adapter response before preparing a command-bearing stream. */
function requireNativeEffectResponse(environment: unknown): Http2ServerResponse {
  const outgoing = (environment as { readonly outgoing?: unknown } | undefined)?.outgoing;
  if (!(outgoing instanceof Http2ServerResponse))
    throw effectTransportError(409, 'NanoHost effect requires a native H2 response.');
  return outgoing;
}

/** Checks stream state inside the synchronous first-write decision. */
function assertNativeEffectWritable(outgoing: Http2ServerResponse): void {
  if (
    outgoing.headersSent ||
    outgoing.destroyed ||
    outgoing.writableEnded ||
    outgoing.stream.closed ||
    outgoing.stream.destroyed
  )
    throw effectTransportError(409, 'NanoHost effect response is unavailable.');
}

/** Emits a route refusal before headers, or resets an uncertain partial native response. */
function refuseNativeEffect(outgoing: Http2ServerResponse | undefined, error: unknown): Response {
  if (outgoing && (outgoing.headersSent || outgoing.destroyed || outgoing.stream.closed)) {
    if (!outgoing.stream.closed && !outgoing.stream.destroyed)
      outgoing.stream.close(http2Constants.NGHTTP2_INTERNAL_ERROR);
    return RESPONSE_ALREADY_SENT;
  }
  return privateEffectError(error);
}

/**
 * Exhaustive route-outcome projector for `NanoHostClassifiedWriteError` (W9, D1-W9, A12, D1-W11-6).
 * - Confines classified `Temporary` HTTP `503` strictly to `objects-exchange`.
 * - Never sends a late status when headers were already sent or the H2 stream is closed/destroyed.
 * - Routes `unknown` to W8 original-key readback with zero new public Unknown HTTP status code.
 */
export async function projectClassifiedRouteError(
  route: CoreWriteRouteKind,
  error: unknown,
  outgoing?: Http2ServerResponse,
  storage?: AdmittedNanoHostTransportStorage
): Promise<Response> {
  const responseState: RouteResponseWritability = outgoing
    ? {
        headersSent: outgoing.headersSent,
        streamClosed: outgoing.stream.closed,
        destroyed: outgoing.destroyed || outgoing.stream.destroyed,
      }
    : { headersSent: false, streamClosed: false, destroyed: false };

  if (error instanceof NanoHostClassifiedWriteError) {
    const projection = projectOutcomeForRoute(route, error.outcome, responseState);
    switch (projection.action) {
      case 'already-sent-noop':
        if (outgoing && !outgoing.stream.closed && !outgoing.stream.destroyed) {
          outgoing.stream.close(http2Constants.NGHTTP2_INTERNAL_ERROR);
        }
        return RESPONSE_ALREADY_SENT;
      case 'reply-status':
        return asApiError(
          error.message,
          'nanohost_object_exchange_temporary',
          projection.httpStatus ?? 503
        );
      case 'delegate-route-refusal-mapper':
        if (error.outcome.outcomeClass === 'refused') {
          const status = error.originalStatus ?? 409;
          return asApiError(error.outcome.message, error.outcome.domainCode, status);
        }
        return refuseNativeEffect(outgoing, error);
      case 'keep-existing-route-failure':
        return refuseNativeEffect(outgoing, error);
      case 'reconcile-original-key': {
        await readbackBeforeAnswer(error, storage);
        // The stream can close during the readback; only the live state decides whether a status is sent.
        if (
          outgoing &&
          (outgoing.headersSent ||
            outgoing.stream.closed ||
            outgoing.destroyed ||
            outgoing.stream.destroyed)
        ) {
          if (outgoing && !outgoing.stream.closed && !outgoing.stream.destroyed) {
            outgoing.stream.close(http2Constants.NGHTTP2_INTERNAL_ERROR);
          }
          return RESPONSE_ALREADY_SENT;
        }
        return asApiError(
          'NanoHost storage write outcome is unknown; reconciliation required.',
          'nanohost_transport_effect_rejected',
          409
        );
      }
      default: {
        const exhaustive: never = projection.action;
        throw new Error(`Unhandled route outcome action: ${String(exhaustive)}`);
      }
    }
  }

  return refuseNativeEffect(outgoing, error);
}

/**
 * Takes the original-key readback (W8) for an unknown outcome that no Core entry decided. An outcome
 * that carries `readback` (including a failed or skipped read) is final and is not read again. The
 * route holds no operation allowance, so the reconciler answers without starting a product read.
 */
async function readbackBeforeAnswer(
  error: NanoHostClassifiedWriteError,
  storage: AdmittedNanoHostTransportStorage | undefined
): Promise<void> {
  const { outcome } = error;
  if (outcome.outcomeClass !== 'unknown' || outcome.readback !== undefined || !storage?.v2) return;
  try {
    await storage.v2.client.reconciler.readbackByOriginalKey({
      databaseKey: storage.v2.coreOpening.databaseKey,
      originalKey: outcome.originalKey,
      inputDigest: readClassifiedWriteInputDigest(error),
    });
  } catch {
    // A failed readback leaves the outcome unknown; the route keeps its unknown answer.
  }
}

/** Checks fallible header encoding before the dispatch owner can accept the operation. */
function validateEffectHeaders(headers: Readonly<Record<string, string>>): void {
  for (const [name, value] of Object.entries(headers)) {
    validateHeaderName(name);
    validateHeaderValue(name, value);
  }
}

/** Prepares the exact object-bound import headers and optional bounded provider prefix (R6). */
function sendTransferImportStream(
  outgoing: Http2ServerResponse,
  stream: NanoHostObjectTransferImportStream,
  commit: CommitEffectCarriage,
  signal: AbortSignal | undefined
): Promise<boolean> {
  const { objectId, spec, payload } = stream;
  const providerBinding =
    payload.providerBinding === undefined
      ? undefined
      : WorkerProviderEffectIntentSchema.parse(payload.providerBinding);
  const providerMetadata = providerBinding
    ? Buffer.from(JSON.stringify(providerBinding), 'utf8')
    : undefined;
  if (providerMetadata && providerMetadata.byteLength > CONTROL_BODY_MAX_BYTES) {
    throw effectTransportError(400, 'NanoHost Provider metadata exceeded its control-body bound.');
  }
  const relativePath = readRelativePath(spec.relativePath);
  const slot = readSlot(spec.slot);
  if (payload.entryKind === 'directory') {
    if (slot !== 'worker-supply' || providerMetadata) {
      throw effectTransportError(
        400,
        'NanoHost directory import requires worker-supply and no file metadata.'
      );
    }
    return sendNativeEffectFile(
      outgoing,
      {
        'content-length': '0',
        'content-type': FILE_DATA_CONTENT_TYPE,
        'x-openkit-object-id': objectId,
        'x-openkit-entry-kind': 'directory',
        [REFERENCE_IMPORT_SELECTOR_HEADERS.incarnationId]: spec.incarnationId,
        [REFERENCE_IMPORT_SELECTOR_HEADERS.attachmentGeneration]: String(spec.attachmentGeneration),
        [FILE_DATA_HEADERS.relativePath]: encodeRelativePath(relativePath),
        [FILE_DATA_HEADERS.requestId]: objectId,
        [FILE_DATA_HEADERS.slot]: slot,
      },
      (transfer) => fileDataChunks(Buffer.alloc(0), transfer),
      commit,
      signal
    );
  }
  const executable = payload.executable === true;
  if (executable && slot !== 'worker-supply') {
    throw effectTransportError(400, 'NanoHost file import executable flag is invalid.');
  }
  const byteLength = readCanonicalByteLength(payload.byteLength ?? spec.byteLength);
  const sha256 = readSha256(payload.sha256 ?? spec.sha256);
  if (
    providerMetadata &&
    (slot !== 'runtime-credential' ||
      executable ||
      !Buffer.isBuffer(payload.body) ||
      payload.source !== undefined ||
      byteLength < 1 ||
      byteLength > CONTROL_BODY_MAX_BYTES)
  ) {
    throw effectTransportError(
      400,
      'NanoHost Provider import must use bounded private credential carriage.'
    );
  }
  const body = payload.body
    ? Buffer.isBuffer(payload.body)
      ? payload.body
      : Buffer.from(payload.body)
    : undefined;
  if (
    !payload.source &&
    (!body ||
      body.byteLength !== byteLength ||
      `sha256:${createHash('sha256').update(body).digest('hex')}` !== sha256)
  ) {
    throw effectTransportError(409, 'NanoHost import bytes do not match their identity.');
  }
  return sendNativeEffectFile(
    outgoing,
    {
      'content-length': String(byteLength + (providerMetadata?.byteLength ?? 0)),
      ...(providerMetadata
        ? { 'x-openkit-provider-binding-bytes': String(providerMetadata.byteLength) }
        : {}),
      'content-type': FILE_DATA_CONTENT_TYPE,
      'x-openkit-object-id': objectId,
      'x-openkit-entry-kind': 'file',
      [REFERENCE_IMPORT_SELECTOR_HEADERS.incarnationId]: spec.incarnationId,
      [REFERENCE_IMPORT_SELECTOR_HEADERS.attachmentGeneration]: String(spec.attachmentGeneration),
      [FILE_DATA_HEADERS.relativePath]: encodeRelativePath(relativePath),
      [FILE_DATA_HEADERS.requestId]: objectId,
      [FILE_DATA_HEADERS.slot]: slot,
      [FILE_DATA_HEADERS.byteLength]: String(byteLength),
      [FILE_DATA_HEADERS.sha256]: sha256,
      'x-openkit-executable': String(executable),
    },
    (transfer) =>
      payload.source
        ? verifiedImportChunks(payload.source, byteLength, sha256, transfer)
        : fileDataChunks(body ?? Buffer.alloc(0), transfer),
    commit,
    signal,
    providerMetadata
  );
}

/** Writes headers, the bounded prefix and the first payload together, then follows native backpressure. */
async function sendNativeEffectFile(
  outgoing: Http2ServerResponse,
  headers: Readonly<Record<string, string>>,
  open: (signal: AbortSignal) => AsyncGenerator<Uint8Array>,
  commit: CommitEffectCarriage,
  originalSignal: AbortSignal | undefined,
  prefix?: Buffer
): Promise<boolean> {
  validateEffectHeaders(headers);
  const close = new AbortController();
  const abort = () => close.abort();
  outgoing.once('close', abort);
  const signal = originalSignal ? AbortSignal.any([close.signal, originalSignal]) : close.signal;
  const chunks = open(signal);
  try {
    if (signal.aborted)
      throw effectTransportError(409, 'NanoHost file-data carriage was cancelled.');
    let next = await waitForEffectFile(chunks.next(), signal);
    let writable = true;
    const sent = await waitForEffectFile(
      commit(() => {
        outgoing.writeHead(200, headers);
        if (prefix) {
          // The prefix is control-bounded. Do not let a wait between it and payload disclose late bytes.
          for (let offset = 0; offset < prefix.byteLength; offset += FILE_DATA_CHUNK_BYTES)
            outgoing.write(prefix.subarray(offset, offset + FILE_DATA_CHUNK_BYTES));
        }
        if (next.done) outgoing.end();
        else writable = outgoing.write(next.value);
      }),
      signal
    );
    if (!sent) return false;
    while (!next.done) {
      if (!writable) await once(outgoing, 'drain', { signal });
      next = await waitForEffectFile(chunks.next(), signal);
      if (next.done) outgoing.end();
      else writable = outgoing.write(next.value);
    }
    if (!outgoing.writableFinished) await once(outgoing, 'finish', { signal });
    return true;
  } finally {
    outgoing.off('close', abort);
    close.abort();
    // A stalled producer must not keep the shared transfer slot after reset or refusal.
    void chunks.return(undefined).catch(() => {});
  }
}

/** Stops waiting promptly even if an outstanding source read has not observed cancellation yet. */
async function waitForEffectFile<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  const stopped = new Promise<never>((_, reject) => {
    subscription = addAbortListener(signal, () =>
      reject(effectTransportError(409, 'NanoHost file-data carriage was cancelled.'))
    );
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    subscription?.[Symbol.dispose]();
  }
}

/** Splits bounded in-memory input into the existing maximum application chunk. */
async function* fileDataChunks(body: Buffer, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < body.byteLength; offset += FILE_DATA_CHUNK_BYTES) {
    signal.throwIfAborted();
    yield body.subarray(offset, offset + FILE_DATA_CHUNK_BYTES);
  }
}

/** Checks each sourced chunk and requires the exact length and digest before successful EOF. */
async function* verifiedImportChunks(
  source: NanoHostFileImportSource,
  byteLength: number,
  sha256: string,
  signal: AbortSignal
): AsyncGenerator<Uint8Array> {
  const hash = createHash('sha256');
  let received = 0;
  try {
    for await (const chunk of source.open(signal)) {
      signal.throwIfAborted();
      if (
        !(chunk instanceof Uint8Array) ||
        !chunk.byteLength ||
        chunk.byteLength > FILE_DATA_CHUNK_BYTES ||
        received + chunk.byteLength > byteLength
      )
        throw effectTransportError(409, 'NanoHost import source exceeded its admitted range.');
      received += chunk.byteLength;
      const bytes = Buffer.from(chunk);
      hash.update(bytes);
      yield bytes;
    }
  } catch (cause) {
    throw effectTransportError(500, 'NanoHost import source is unavailable.', { cause });
  }
  if (received !== byteLength || `sha256:${hash.digest('hex')}` !== sha256)
    throw effectTransportError(409, 'NanoHost import bytes do not match their identity.');
}

/**
 * Reads and validates the five exact raw file-data headers.
 * @param headers Native request headers.
 * @returns Canonical file result identity and request id.
 * @throws A 400, 409, or 413 transport error for contradictory metadata.
 */
function readFileDataHeaders(headers: Headers): NanoHostFileResultIdentity & {
  readonly requestId: string;
} {
  if (headers.get('content-type') !== FILE_DATA_CONTENT_TYPE) {
    throw effectTransportError(400, 'NanoHost file-data content type is invalid.');
  }
  const requestId = headers.get(FILE_DATA_HEADERS.requestId) ?? '';
  if (!/^[0-9a-f]{64}$/.test(requestId)) {
    throw effectTransportError(400, 'NanoHost file effect requestId is invalid.');
  }
  const encodedPath = headers.get(FILE_DATA_HEADERS.relativePath) ?? '';
  const relativePath = decodeRelativePath(encodedPath);
  const byteLengthText = headers.get(FILE_DATA_HEADERS.byteLength) ?? '';
  const contentLengthText = headers.get('content-length') ?? '';
  const byteLength = readCanonicalByteLengthText(byteLengthText);
  if (contentLengthText !== byteLengthText) {
    throw effectTransportError(409, 'NanoHost file-data content length disagrees.');
  }
  return {
    byteLength,
    relativePath,
    requestId,
    sha256: readSha256(headers.get(FILE_DATA_HEADERS.sha256)),
    slot: readSlot(headers.get(FILE_DATA_HEADERS.slot)),
  };
}

/** Streams one raw export into fsynced request-private staging and verifies its identity. */
async function stageFileExport(
  request: Request,
  metadata: Pick<NanoHostFileResultIdentity, 'byteLength' | 'sha256'>,
  input: {
    readonly dataRoot: string | undefined;
    readonly admission: FileStorageAdmission | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly directory: string; readonly path: string }> {
  if (!input.dataRoot || !input.admission)
    throw effectTransportError(503, 'NanoHost file capacity admission is unavailable.');
  const { signal } = input;
  const reservation = input.admission.reserve({
    stagingBytes: BigInt(metadata.byteLength),
    extractionBytes: 0n,
    derivativeBytes: 0n,
    publicationBytes: 65_536n,
  });
  let safeToRelease = false;
  let directory = '';
  let file: Awaited<ReturnType<typeof open>> | null = null;
  const digest = createHash('sha256');
  let observed = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancel = () => {
    void reader?.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    const parent = join(input.dataRoot, 'workspaces', '.staging');
    await ensureCanonicalDirectoryAsync(parent);
    directory = await createPrivateTree(parent, 'nanohost-export-');
    const partialPath = join(directory, '.partial');
    const finalPath = join(directory, 'complete');
    file = await open(partialPath, 'wx', 0o600);
    reader = request.body?.getReader();
    if (!reader && metadata.byteLength !== 0) {
      throw effectTransportError(409, 'NanoHost file export body is incomplete.');
    }
    while (reader) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      for (let offset = 0; offset < chunk.value.byteLength; offset += FILE_DATA_CHUNK_BYTES) {
        const slice = chunk.value.subarray(offset, offset + FILE_DATA_CHUNK_BYTES);
        observed += slice.byteLength;
        if (observed > FILE_DATA_MAX_BYTES || observed > metadata.byteLength) {
          throw effectTransportError(413, 'NanoHost file export exceeds its bound.');
        }
        digest.update(slice);
        let written = 0;
        while (written < slice.byteLength) {
          signal?.throwIfAborted();
          const { bytesWritten } = await file.write(slice, written);
          if (!bytesWritten)
            throw effectTransportError(500, 'NanoHost file export write made no progress.');
          reservation.recordWritten(bytesWritten);
          written += bytesWritten;
        }
      }
    }
    signal?.throwIfAborted();
    if (observed !== metadata.byteLength || `sha256:${digest.digest('hex')}` !== metadata.sha256) {
      throw effectTransportError(409, 'NanoHost file export digest or length disagrees.');
    }
    await file.sync();
    await file.close();
    await movePrivateTree(partialPath, finalPath);
    const directoryHandle = await open(directory, 'r');
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
    signal?.removeEventListener('abort', cancel);
    reader?.releaseLock();
    reservation.assertAvailable();
    // The transport stage is fully written and fsynced. Its bytes now occupy this filesystem;
    // the consumer holds its own future-write reservation before creating a publication stage.
    safeToRelease = true;
    return { directory, path: finalPath };
  } catch (error) {
    signal?.removeEventListener('abort', cancel);
    await reader?.cancel().catch(() => undefined);
    reader?.releaseLock();
    await file?.close().catch(() => undefined);
    if (directory) {
      try {
        await removePrivateTree(directory);
        safeToRelease = true;
      } catch {
        /* Keep unwritten capacity reserved when private staging cleanup is unproved. */
      }
    } else safeToRelease = true;
    const status = (error as { readonly status?: unknown } | null)?.status;
    if (status === 400 || status === 409 || status === 413) {
      throw error;
    }
    throw effectTransportError(500, 'NanoHost file export staging failed.', { cause: error });
  } finally {
    if (safeToRelease) reservation.release();
  }
}

/**
 * Reads one canonical bounded byte length from an internal command.
 * @param value Candidate numeric length.
 * @returns Exact safe integer within the V1 file bound.
 * @throws A 413 transport error when invalid or oversized.
 */
function readCanonicalByteLength(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 0 ||
    (value as number) > FILE_DATA_MAX_BYTES
  ) {
    throw effectTransportError(413, 'NanoHost file-data byte length exceeds its bound.');
  }
  return value as number;
}

/**
 * Reads one canonical decimal bounded byte length from a raw header.
 * @param value Candidate decimal header text.
 * @returns Exact safe integer within the V1 file bound.
 * @throws A 400 or 413 transport error when invalid.
 */
function readCanonicalByteLengthText(value: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw effectTransportError(400, 'NanoHost file-data byte length is invalid.');
  }
  return readCanonicalByteLength(Number(value));
}

/**
 * Reads one canonical lowercase SHA-256 identity.
 * @param value Candidate digest.
 * @returns Canonical prefixed digest.
 * @throws A 400 transport error for any other spelling.
 */
function readSha256(value: unknown): string {
  if (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value)) {
    throw effectTransportError(400, 'NanoHost file-data digest is invalid.');
  }
  return value;
}

/**
 * Reads one declared package slot without accepting path syntax.
 * @param value Candidate slot id.
 * @returns Validated slot id.
 * @throws A 400 transport error for invalid syntax.
 */
function readSlot(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw effectTransportError(400, 'NanoHost file-data slot is invalid.');
  }
  return value;
}

/**
 * Reads one normalized relative path from an internal command.
 * @param value Candidate relative path.
 * @returns Validated normalized relative path.
 * @throws A 400 transport error for unsafe path syntax.
 */
function readRelativePath(value: unknown): string {
  if (typeof value !== 'string' || !isNormalizedRelativePath(value)) {
    throw effectTransportError(400, 'NanoHost file-data relative path is invalid.');
  }
  return value;
}

/**
 * Encodes a normalized path segment-by-segment with canonical uppercase escapes.
 * @param value Validated relative path.
 * @returns Canonical wire spelling.
 * @throws A 400 transport error when the path cannot fit the bound.
 */
function encodeRelativePath(value: string): string {
  const encoded = readRelativePath(value)
    .split('/')
    .map((segment) =>
      encodeURIComponent(segment).replace(/%[0-9a-f]{2}/g, (part) => part.toUpperCase())
    )
    .join('/');
  if (Buffer.byteLength(encoded, 'utf8') > 4096) {
    throw effectTransportError(400, 'NanoHost file-data relative path is invalid.');
  }
  return encoded;
}

/**
 * Decodes and verifies the canonical wire spelling of one relative path.
 * @param value Encoded wire path.
 * @returns Validated decoded relative path.
 * @throws A 400 transport error for malformed or noncanonical encoding.
 */
function decodeRelativePath(value: string): string {
  let decoded: string;
  try {
    decoded = value
      .split('/')
      .map((segment) => decodeURIComponent(segment))
      .join('/');
  } catch (cause) {
    throw effectTransportError(400, 'NanoHost file-data relative path is invalid.', { cause });
  }
  if (encodeRelativePath(decoded) !== value) {
    throw effectTransportError(400, 'NanoHost file-data relative path is noncanonical.');
  }
  return decoded;
}

/**
 * Returns whether a string is one safe normalized UTF-8 slot-relative path.
 * @param value Candidate relative path.
 * @returns Whether every path segment is safe and normalized.
 */
function isNormalizedRelativePath(value: string): boolean {
  return (
    value.length > 0 &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    ![...value].some((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint <= 31 || codePoint === 127;
    }) &&
    value.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
  );
}

/**
 * Creates one private transport rejection carrying its exact HTTP status.
 * @param status Fixed private response status.
 * @param message Bounded private diagnostic.
 * @returns Tagged error consumed only by the private route projection.
 */
class EffectTransportError extends Error {
  readonly status: 400 | 403 | 409 | 413 | 500 | 503;

  constructor(status: 400 | 403 | 409 | 413 | 500 | 503, message: string, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

function effectTransportError(
  status: 400 | 403 | 409 | 413 | 500 | 503,
  message: string,
  options?: ErrorOptions
): Error {
  return new EffectTransportError(status, message, options);
}

/**
 * Reads one semantic request body under its existing family ceiling.
 *
 * @param request Native outer-session request.
 * @param maximumBytes Exact owning-family byte ceiling.
 * @returns Complete body bytes forwarded unchanged to the existing route owner.
 * @throws A 413 transport error when the declared or observed body is oversized.
 */
async function readBoundedSemanticBody(
  request: Request,
  maximumBytes: number
): Promise<ArrayBuffer> {
  const declaredLength = request.headers.get('content-length');
  if (
    declaredLength !== null &&
    (!/^(0|[1-9][0-9]*)$/.test(declaredLength) || Number(declaredLength) > maximumBytes)
  ) {
    throw effectTransportError(413, 'NanoHost semantic route body exceeds its bound.');
  }
  const body = await request.arrayBuffer();
  if (body.byteLength > maximumBytes) {
    throw effectTransportError(413, 'NanoHost semantic route body exceeds its bound.');
  }
  return body;
}

/** Reads the opaque native HTTP/2 connection from one route context. */
function requirePhysicalConnection(environment: unknown): object {
  const physicalConnection = readNanoHostPhysicalConnectionContext(
    (environment as { readonly incoming?: unknown } | undefined)?.incoming
  );
  if (!physicalConnection) {
    throw new Error('NanoHost physical connection context is required.');
  }
  return physicalConnection;
}

function isNativeAcknowledgementUnavailable(error: unknown): boolean {
  return (
    error instanceof NanoHostAcknowledgementUnavailable ||
    (error instanceof WorkerControlGatewayError &&
      error.code === 'worker_observation_storage_unavailable' &&
      error.status === 503)
  );
}

/** Returns a bounded private transport error without exposing runtime inputs. */
function privateEffectError(error: unknown): Response {
  if (error instanceof NanoHostObjectExchangeError) {
    const status =
      error.status === 400 ||
      error.status === 403 ||
      error.status === 409 ||
      error.status === 413 ||
      error.status === 500 ||
      error.status === 503
        ? error.status
        : 409;
    return asApiError(error.message, error.code, status);
  }
  if (error instanceof WorkerReleaseIncompatibleError)
    return asApiError(error.message, error.code, error.status);
  if (error instanceof WorkerImageSettlementDeferred || isNativeAcknowledgementUnavailable(error))
    return new Response(null, { status: 503 });
  const message = error instanceof Error ? error.message : 'NanoHost effect request failed.';
  const explicitStatus = (error as { readonly status?: unknown } | null)?.status;
  const status =
    explicitStatus === 400 ||
    explicitStatus === 403 ||
    explicitStatus === 409 ||
    explicitStatus === 413 ||
    explicitStatus === 500 ||
    explicitStatus === 503
      ? explicitStatus
      : message.includes('exceeds its bound')
        ? 413
        : message.includes('JSON') ||
            message.includes('empty object') ||
            message.includes('requestId')
          ? 400
          : 409;
  return asApiError(message, 'nanohost_transport_effect_rejected', status);
}

/** Rejects unbound, candidate, and fenced physical connections. */
function requireAuthoritativeSession(
  authority: NanoHostTransportSessionAuthority,
  physicalConnection: object
): void {
  if (!authority.mayCarryWork(physicalConnection)) {
    throw new Error('NanoHost physical connection is not authoritative or has been fenced.');
  }
}

/** Reuses only an identical durable preparation outcome, without dispatching its command again. */
function settledImageResult(
  known: WorkerImageSettlement,
  identity: WorkerImageSettlementIdentity,
  requestId: string,
  operation: string
): { digest: string } {
  const expected = WorkerImageSettlementSchema.parse({
    ...identity,
    requestId,
    operation,
    outcome: known.outcome,
  });
  if (JSON.stringify(known) !== JSON.stringify(expected)) throw new WorkerImageSettlementConflict();
  if (known.outcome.kind === 'failure')
    throw effectTransportError(500, 'NanoHost effect failed: effect_failed.');
  return { digest: known.outcome.imageDigest };
}

/** Validates closed Host storage evidence enum for definite Sandbox Create failure. */
function parseCreateStorageEvidence(
  value: unknown
): Extract<CreateReceiptOutcome, { kind: 'effect_failed' }>['storageEvidence'] {
  if (
    value === 'not_touched' ||
    value === 'prior_available' ||
    value === 'detached_available' ||
    value === 'unusable'
  ) {
    return { kind: value };
  }
  if (
    value &&
    typeof value === 'object' &&
    'kind' in value &&
    (value.kind === 'not_touched' ||
      value.kind === 'prior_available' ||
      value.kind === 'detached_available' ||
      value.kind === 'unusable')
  ) {
    return { kind: value.kind };
  }
  throw effectTransportError(409, 'NanoHost Create failure storage evidence is invalid.');
}
