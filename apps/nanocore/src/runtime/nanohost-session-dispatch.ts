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
  SandboxAttachmentSelectorSchema,
} from '@openkit/protocol';
import {
  createPrivateTree,
  ensureCanonicalDirectoryAsync,
  movePrivateTree,
  removePrivateTree,
} from '@openkit/storage';
import {
  HarnessCommandBodySchemas,
  HarnessResultEnvelopeReaderSchema,
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
} from '@openkit/worker-protocol';
import type { Context as TelemetryContext } from '@opentelemetry/api';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { Context, Hono } from 'hono';
import { createScanner } from 'jsonc-parser';
import { z } from 'zod';
import { asApiError } from '../api-errors.js';
import type { AuthVariables } from '../auth/middleware.js';
import {
  isNanoHostPhysicalConnectionContext,
  type NanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { OperationError, WorkerControlGatewayError } from '../operation-error.js';
import type { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import type { CoreDb } from '../storage/db.js';
import { readDurableOriginalCommitByRequestId } from '../storage/lifecycle-commit-p03.js';
import { readNanoHostObservation } from '../storage/nanohost-observation-reader.js';
import {
  type AdmittedNanoHostTransportStorage,
  afterAdmittedNanoHostAcknowledgement,
  NanoHostAcknowledgementUnavailable,
  type NanoHostJournalResult,
  type RetirementInspectionIntent,
  RetirementInspectionReceiptSchema,
  transitionAdmittedNanoHostRuntimeTarget,
} from '../storage/nanohost-transport-owner.js';
import type { StorageResult } from '../storage/storage-owner.js';
import {
  captureTelemetryContext,
  injectTelemetryContext,
  recordNanoHostEffectAcceptance,
} from '../telemetry.js';
import { publishCoreJournal } from './core-journal-owner.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
  createExecutionStepJournalReader,
  decodeExecutionJournalInvocation,
  encodeExecutionJournalValue,
  executionJournalProcessWitness,
} from './execution-journal.js';
import {
  CoreIdleDeleteReceiptSchema,
  type ExecutionJournalIntent,
  type ExecutionJournalSpan,
  type ExecutionStepRef,
} from './execution-step-journal.js';
import { commandInputHash } from './idempotent-command.js';
import {
  type CreateReceiptOutcome,
  NanoHostSha256Schema,
  type ReadCreateReceiptRecovery,
} from './nanohost-create-receipt.js';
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
  type NanoHostExchangeReadiness,
  type NanoHostObjectExchange,
  NanoHostObjectExchangeError,
} from './nanohost-object-exchange.js';
import {
  getNanoHostRuntimeTarget,
  isNanoHostReadyObservation,
  requireNanoHostPhysicalEpoch,
} from './nanohost-runtime-target.js';
import { WorkerProviderEffectIntentSchema } from './provider-credential-binding.js';
import {
  type NanoHostFileImportSource,
  WorkerSandboxPolicyIntentSchema,
} from './worker-governance-backend.js';
import {
  readWorkerImageSettlement,
  type WorkerImageSettlement,
  WorkerImageSettlementConflict,
  WorkerImageSettlementDeferred,
  type WorkerImageSettlementIdentity,
  WorkerImageSettlementSchema,
} from './worker-image-settlements.js';
import {
  requireMatchingWorkerReleaseIdentity,
  WorkerReleaseIncompatibleError,
} from './worker-release-identity.js';

import {
  admitWorkspaceCollectJsonResult,
  sameWorkspaceSnapshot,
  WorkspaceCollectCommandSchema,
  WorkspaceSnapshotPairSchema,
} from './workspace-collect-wire.js';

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
const WORKSPACE_COLLECTION_POLL_MS = 240_000;
const LIVE_FILE_EXPORT_WAIT_MS = 300_000;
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

/** Original private wire bytes for one unsettled, proof-capable live delivery. */
interface HarnessDelivery {
  readonly command: NanoHostHarnessCommand;
  readonly wire: string;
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

/** Closed NanoHost-owned runtime effect vocabulary (legacy poll routes not yet migrated to objects). */
export const NANO_HOST_EFFECT_OPERATIONS = [
  'storage.inspect',
  'storage.purge',
  'file.export',
  'reference.import',
  'workspace.collect',
] as const;

/** One fixed NanoHost-owned runtime effect operation. */
export type NanoHostEffectOperation = (typeof NANO_HOST_EFFECT_OPERATIONS)[number];

/** Definite local refusal of this exact effect before it enters the transport queue. */
export class NanoHostEffectNotEnqueuedError extends Error {
  /** Creates a correlated refusal; timeouts and transport failures never use this proof. */
  public constructor(
    public readonly operation: string,
    public readonly requestId: string,
    message = `NanoHost effect ${operation} already has a pending command.`
  ) {
    super(message);
  }
}

/** Exact private command/result paths for the remaining legacy NanoHost effect vocabulary. */
const NANO_HOST_EFFECT_PATHS = {
  'workspace.collect': {
    command: '/api/nanohost/transport/effects/workspace.collect',
    result: '/api/nanohost/transport/effects/workspace.collect/result',
  },
  'file.export': {
    command: '/api/nanohost/transport/effects/file.export',
    result: '/api/nanohost/transport/effects/file.export/result',
  },
  'reference.import': {
    command: '/api/nanohost/transport/effects/reference.import',
    result: '/api/nanohost/transport/effects/reference.import/result',
  },
  'storage.inspect': {
    command: '/api/nanohost/transport/effects/storage.inspect',
    result: '/api/nanohost/transport/effects/storage.inspect/result',
  },
  'storage.purge': {
    command: '/api/nanohost/transport/effects/storage.purge',
    result: '/api/nanohost/transport/effects/storage.purge/result',
  },
} as const satisfies Record<
  NanoHostEffectOperation,
  { readonly command: string; readonly result: string }
>;

/** Route families carried by one authoritative NanoHost session. */
export type NanoHostSessionRouteFamily = 'capability' | 'inference' | 'worker-control';

/** One bounded semantic route request carried by NanoHost. */
export interface NanoHostSessionRouteRequest {
  readonly body: Uint8Array;
  readonly credentialClass: NanoHostSessionRouteFamily | 'harness';
  readonly family: NanoHostSessionRouteFamily;
  readonly path: string;
}

/** One NanoHost-owned runtime effect request. */
export interface NanoHostSessionEffectRequest {
  /** Private read-only D09 grant for the exact detached writer. */
  readonly retirementInspection?: RetirementInspectionIntent;
  /** W8-driven erasure may enter only its current connection on the original Volume store. */
  readonly volumeTarget?: NanoHostCleanupTarget & { readonly hostStoreId: string };
  /** Private claim authority for the first recovery cleanup and its exact continuation. */
  readonly cleanupCarriage?: NanoHostCleanupCarriage;
  /** Prepares the original owner's proof and returns its synchronous first-write recheck. */
  readonly beforeDelivery?: (() => (() => void) | Promise<() => void>) | undefined;
  /** Original wall deadline of the producer supplying the bounded wait signal. */
  readonly deliveryDeadlineUnixMs?: number;
  /** Commits the actual owner's outcome and receipt obligation before receiver acknowledgement. */
  readonly consumeResult?:
    | ((result: Readonly<Record<string, unknown>>) => Promise<void>)
    | undefined;
  /** Process-private live capture cancellation; never hashed or carried on the wire. */
  readonly signal?: AbortSignal | undefined;
  readonly input: Readonly<Record<string, unknown>>;
  readonly kind: NanoHostEffectOperation | string;
  /** Deterministic opaque effect identity produced from durable attempt lineage. */
  readonly requestId?: string;
}

/** Publishes the original Native result after the matching Core acquisition decision, if required. */
export type SettleNanoHostPreparedImage = (input: {
  readonly settlement: WorkerImageSettlement;
  readonly target: Extract<
    Parameters<typeof publishCoreJournal>[1],
    { kind: 'image-intent' }
  >['target'];
  readonly originalExecution?: ExecutionStepRef;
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
  /** Optional direct handler used by lower-level dispatcher checks. */
  readonly effectHandler?: (request: NanoHostSessionEffectRequest) => Promise<unknown>;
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

/** Runs the deciding owner reads before latching and writing in the same synchronous turn. */
type CommitEffectCarriage = (write: () => void) => Promise<boolean>;

/** Prepares transport bytes before asking the dispatcher to commit an exact write. */
type SendEffectCarriage<Command> = (
  command: Command,
  commit: CommitEffectCarriage,
  signal: AbortSignal | undefined
) => Promise<boolean>;

/** Physical facts created only inside the authoritative native dispatch closure. */
export interface NanoHostHarnessLoginPhysical {
  readonly runtimeTargetId: string;
  readonly physicalEpoch: string;
  readonly connectionGeneration: number;
  /** Repeats both process-local fencing and the actual durable physical generation. */
  readonly assertCurrent: () => void;
}

/** Closed private lifecycle hook; its Core owner still authenticates tokens and canonical consumer binding. */
export type NanoHostHarnessLoginHandler = (
  request: Request,
  physical: NanoHostHarnessLoginPhysical
) => Promise<Response>;

/** Authoritative NanoHost route and effect dispatcher. */
export interface NanoHostSessionDispatch {
  /** Durable desired-object exchange engine (transport revision 5). */
  readonly objectExchange?: NanoHostObjectExchange;
  /** Arms the monotonic lease_ttl timer after Core boot without treating restart as Host loss (H1). */
  armBootLeaseTimer?(runtimeTarget: NanoHostReadinessRuntimeTarget, bootObservedAt: string): void;
  /** Installs the one Core lifecycle dependency after construction; never an ambient service registry. */
  bindHarnessLogin?(handler: NanoHostHarnessLoginHandler): void;
  /** Truthful serving support only after the closed lifecycle dependency is actually installed. */
  supportsHarnessLogin?(): boolean;
  /** Handles only the native private path, before ordinary public App forwarding. */
  harnessLogin?(physicalConnection: object, request: Request): Promise<Response>;
  /** Queues one fixed NanoHost effect for the authoritative client to poll. */
  effect(request: NanoHostSessionEffectRequest): Promise<unknown>;
  /** Dispatches one already-carried effect after checking the physical connection. */
  effect(physicalConnection: object, request: NanoHostSessionEffectRequest): Promise<unknown>;
  /** Polls one fixed operation path on the authoritative physical connection. */
  poll(
    physicalConnection: object,
    operation: NanoHostEffectOperation,
    telemetryHeaders?: Record<string, string>,
    recheckAdmission?: () => void,
    send?: SendEffectCarriage<Readonly<Record<string, unknown>>>
  ): Promise<Record<string, unknown> | null>;
  /** Accepts one correlated success or exact typed failure on its fixed operation path. */
  result(
    physicalConnection: object,
    operation: NanoHostEffectOperation,
    result: Readonly<Record<string, unknown>>,
    telemetryHeaders?: Headers,
    signal?: AbortSignal
  ): Promise<void>;
  /** Accepts one raw correlated file export on its fixed result path. */
  fileExportResult(physicalConnection: object, request: Request): Promise<void>;
  /** Admits one candidate bound to the exact pending snapshot-chain command. */
  workspaceCollectResult(physicalConnection: object, request: Request): Promise<void>;
  /** Clears an unknown collection delivery and its private check values on the exact connection. */
  beginWorkspaceCollectionDelivery?(
    physicalConnection: object,
    requestId?: string
  ): {
    abandon: () => void;
    signal: AbortSignal | undefined;
  };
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

/** One process-local pending effect owned by the dispatcher. */
interface PendingNanoHostEffect {
  readonly operation: NanoHostEffectOperation;
  readonly preparingResultOnly?: true;
  readonly retirementInspection?: RetirementInspectionIntent;
  settleWriterHold?: ReturnType<typeof captureWriterHoldInspection>;
  consumption?: NanoHostResultConsumption;
  readonly cleanupTarget?: NanoHostCleanupTarget;
  /** The cleanup right that admitted this command; a sealed incarnation rechecks it at delivery. */
  readonly cleanupCarriage?: Pick<NanoHostCleanupCarriage, 'assertCurrent'>;
  /** Original allowance, retained to distinguish an ended producer from a live one. */
  readonly signal?: AbortSignal | undefined;
  readonly deliveryDeadlineUnixMs?: number | undefined;
  /** Dispatcher-owned collection or live capture wait, independent of timer scheduling. */
  readonly deliveryDeadlineMonotonicMs?: number | undefined;
  readonly beforeDelivery?: NanoHostSessionEffectRequest['beforeDelivery'];
  readonly consumeResult?:
    | ((result: Readonly<Record<string, unknown>>) => Promise<void>)
    | undefined;
  /** Initiating context captured at enqueue, outside exact command and result identity. */
  readonly telemetryContext?: TelemetryContext | undefined;
  /** Caller has left; accepted file results remain owned solely for verified disposal. */
  fileExportAbandoned?: boolean;
  fileExportWaitCleanup?: () => void;
  collectionTimeout?: ReturnType<typeof setTimeout>;
  collectionDeliveryStarted?: boolean;
  collectionAbort?: AbortController | undefined;
  acceptedConnection?: object;
  acceptedGeneration?: number;
  command: Readonly<Record<string, unknown>> | null;
  reject: (error: Error) => void;
  readonly requestId: string;
  resolve: (result: unknown) => void;
  accepted: boolean;
  originPhysicalEpoch?: string;
}

type PendingNanoHostEffects = Map<string, PendingNanoHostEffect>;

/** The fixed route and original request select one occurrence across all subjects. */
function effectOccurrenceKey(operation: NanoHostEffectOperation, requestId: string): string {
  return `${operation}:${requestId}`;
}

/** The wire still polls at most one command for a fixed operation. Recovery waiters carry no command. */
function selectCommandEffect(
  effects: PendingNanoHostEffects,
  operation: NanoHostEffectOperation
): PendingNanoHostEffect | undefined {
  return [...effects.values()].find(
    (pending) =>
      pending.operation === operation && (!pending.preparingResultOnly || pending.command)
  );
}

function effectOccurrenceIsReserved(effects: PendingNanoHostEffects, requestId: string): boolean {
  return [...effects.values()].some((pending) => pending.requestId === requestId);
}

/** An exact receipt already entering its original consumer. */
interface NanoHostResultConsumption {
  readonly key: string;
  readonly connection: object;
  readonly done: Promise<void>;
}

/** Process-local correlation shared by one bounded result-only expectation set. */
/** Per-connection transport delivery receipt for same-connection duplicate detection only; never cross-connection state truth. */
interface NanoHostConnectionDeliveryReceipt {
  readonly resultJson: string;
  readonly fileResult?: NanoHostFileResultIdentity;
}

type SeenConnectionDeliveries = WeakMap<object, Map<string, NanoHostConnectionDeliveryReceipt>>;

function getConnectionDeliveryReceipt(
  seen: SeenConnectionDeliveries,
  physicalConnection: object,
  occurrenceKey: string
): NanoHostConnectionDeliveryReceipt | undefined {
  return seen.get(physicalConnection)?.get(occurrenceKey);
}

function settledFileExportKey(physicalEpoch: string, requestId: string): string {
  return `${physicalEpoch}\u0000${requestId}`;
}

function findSettledFileExport(
  settled: Map<string, NanoHostConnectionDeliveryReceipt>,
  physicalEpoch: string,
  requestId: string
):
  | { readonly receipt: NanoHostConnectionDeliveryReceipt; readonly sameEpoch: boolean }
  | undefined {
  const exact = settled.get(settledFileExportKey(physicalEpoch, requestId));
  if (exact) return { receipt: exact, sameEpoch: true };
  return undefined;
}

function dropSettledFileExportEpoch(
  settled: Map<string, NanoHostConnectionDeliveryReceipt>,
  physicalEpoch: string
): void {
  const prefix = `${physicalEpoch}\u0000`;
  for (const key of settled.keys()) {
    if (key.startsWith(prefix)) settled.delete(key);
  }
}

function recordConnectionDeliveryReceipt(
  seen: SeenConnectionDeliveries,
  physicalConnection: object,
  occurrenceKey: string,
  receipt: NanoHostConnectionDeliveryReceipt,
  settledFileExports?: Map<string, NanoHostConnectionDeliveryReceipt>,
  physicalEpoch?: string
): void {
  let map = seen.get(physicalConnection);
  if (!map) {
    map = new Map();
    seen.set(physicalConnection, map);
  }
  map.set(occurrenceKey, receipt);
  const requestId = occurrenceKey.startsWith('file.export:')
    ? occurrenceKey.slice('file.export:'.length)
    : undefined;
  if (requestId && physicalEpoch && settledFileExports) {
    const settledKey = settledFileExportKey(physicalEpoch, requestId);
    if (!settledFileExports.has(settledKey)) settledFileExports.set(settledKey, receipt);
  }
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
          check: (adoptionContradicted?: boolean) => void,
          workspaceId?: string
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
  await publishCoreJournal(coreDb, {
    kind: 'image-abandon',
    ref: {
      ...ref,
      execution: { owner: { kind: 'server' }, executionId: ref.execution.executionId },
    },
    accepted,
  });
}

/** Builds bounded private spans; diagnostic ids never become invocation identity or authority. */
function imageExecutionSpan(
  traceId: string,
  name: string
): ExecutionJournalSpan & { endTimeUnixNano: null } {
  return {
    traceId,
    spanId: randomBytes(8).toString('hex'),
    flags: 0,
    name,
    kind: 'INTERNAL',
    startTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
    endTimeUnixNano: null,
    status: { code: 'UNSET' },
    attributes: [],
    droppedAttributesCount: 0,
    events: [],
    droppedEventsCount: 0,
    links: [],
    droppedLinksCount: 0,
    instrumentationScope: {
      name: 'openkit.execution',
      version: CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
      attributes: [],
      droppedAttributesCount: 0,
    },
    resource: { attributes: [], droppedAttributesCount: 0 },
  };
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

/**
 * Creates the direct outer-session dispatcher for existing semantic routes and NanoHost effects.
 *
 * @param input Existing handlers and session authority.
 * @param holdFirstCarriage Release hold on first sends, independent of results and fences.
 * @returns Fail-closed generation-bound dispatcher.
 */
export function createNanoHostSessionDispatch(
  input: CreateNanoHostSessionDispatchInput,
  holdFirstCarriage = false
): NanoHostSessionDispatch {
  const pendingEffects = new Map<string, PendingNanoHostEffect>();
  const seenConnectionDeliveries: SeenConnectionDeliveries = new WeakMap();
  const settledFileExports = new Map<string, NanoHostConnectionDeliveryReceipt>();
  const readyPhysicalConnections = new WeakMap<object, NanoHostPhysicalReadiness>();
  // A completed poll distinguishes a live connection from a poll-first successor.
  const completedEffectPollConnections = new WeakSet<object>();
  let currentReadiness: NanoHostPhysicalReadiness | null = null;
  const hostLeaseTtlMs = input.hostLeaseTtlMs ?? 60_000;
  let lastHostHeartbeatMonoMs = 0;
  let lastHostHeartbeatObservedAt: string | null = null;
  let hostLeaseTimer: ReturnType<typeof setTimeout> | null = null;
  let activeLeaseTarget: NanoHostReadinessRuntimeTarget | null = null;

  function scheduleHostLeaseTimer(delayMs: number, armedObservedAt: string): void {
    if (hostLeaseTimer) clearTimeout(hostLeaseTimer);
    hostLeaseTimer = setTimeout(() => {
      hostLeaseTimer = null;
      const target = activeLeaseTarget;
      if (!target?.nativeStorage || lastHostHeartbeatObservedAt !== armedObservedAt) return;
      const remaining = () => hostLeaseTtlMs - (performance.now() - lastHostHeartbeatMonoMs);
      if (remaining() > 0) {
        scheduleHostLeaseTimer(remaining(), armedObservedAt);
        return;
      }
      const epochAtFire = currentReadiness?.physicalEpoch;
      const retryAfterFailure = () => {
        if (lastHostHeartbeatObservedAt !== armedObservedAt) return;
        scheduleHostLeaseTimer(HOST_LEASE_FAILURE_RETRY_MS, armedObservedAt);
      };
      void transitionAdmittedNanoHostRuntimeTarget(target.nativeStorage, {
        kind: 'lease-expired',
        targetId: target.targetId,
        observedAt: new Date().toISOString(),
        expectedObservedAt: armedObservedAt,
        leaseTtlMs: hostLeaseTtlMs,
      }).then(
        (result) => {
          if (lastHostHeartbeatObservedAt !== armedObservedAt) return;
          const latest = result.state === 'ready' ? result.value : null;
          if (latest?.physicalEpoch) {
            const latestMs = Date.parse(latest.observedAt);
            const elapsed = Number.isFinite(latestMs)
              ? Math.max(0, Date.now() - latestMs)
              : hostLeaseTtlMs;
            const leaseRemaining = hostLeaseTtlMs - elapsed;
            lastHostHeartbeatObservedAt = latest.observedAt;
            lastHostHeartbeatMonoMs = performance.now() - elapsed;
            scheduleHostLeaseTimer(
              leaseRemaining > 0 ? leaseRemaining : HOST_LEASE_FAILURE_RETRY_MS,
              latest.observedAt
            );
            return;
          }
          if (result.state !== 'ready') {
            retryAfterFailure();
            return;
          }
          if (epochAtFire) dropSettledFileExportEpoch(settledFileExports, epochAtFire);
        },
        () => retryAfterFailure()
      );
    }, delayMs);
    hostLeaseTimer.unref?.();
  }

  function refreshHostLeaseTimer(
    runtimeTarget: NanoHostReadinessRuntimeTarget,
    observedAt: string
  ): void {
    activeLeaseTarget = runtimeTarget;
    lastHostHeartbeatMonoMs = performance.now();
    lastHostHeartbeatObservedAt = observedAt;
    scheduleHostLeaseTimer(hostLeaseTtlMs, observedAt);
  }
  const requireImageDecidingStorage = () => {
    if (!input.settlePreparedImage)
      throw effectTransportError(503, 'NanoHost image deciding storage is unavailable.');
  };
  let harnessLoginHandler: NanoHostHarnessLoginHandler | undefined;

  /** Repeats both native session and RuntimeTarget authority on the exact selected connection. */
  function assertCurrentCarriage(
    physical: object,
    readiness: NanoHostPhysicalReadiness,
    durableTargetSelected = false
  ): void {
    requireAuthoritativeSession(input.sessionAuthority, physical);
    if (
      currentReadiness !== readiness ||
      readyPhysicalConnections.get(physical) !== readiness ||
      input.sessionAuthority.connectionGeneration(physical) !== readiness.connectionGeneration
    ) {
      throw effectTransportError(409, 'NanoHost effect connection readiness changed.');
    }
    if (!durableTargetSelected) requireCurrentReadiness(readiness);
  }

  /** Rechecks current transport and the originally pinned receipt store together. */
  function requireEffectReadiness(physicalConnection: object): NanoHostPhysicalReadiness {
    const readiness = readyPhysicalConnections.get(physicalConnection);
    if (!readiness) throw effectTransportError(409, 'NanoHost effect readiness is unavailable.');
    assertCurrentCarriage(physicalConnection, readiness);
    return readiness;
  }

  function toExchangeReadiness(readiness: NanoHostPhysicalReadiness): NanoHostExchangeReadiness {
    return {
      targetId: readiness.runtimeTarget.targetId,
      identityId: readiness.runtimeTarget.identityId,
      deploymentId: readiness.runtimeTarget.deploymentId,
      connectionGeneration: readiness.connectionGeneration,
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
    readFallbackTargetId() {
      const storage = readNativeStorageForObjects();
      if (!storage) return null;
      const row = storage.owner.read((sqlite) =>
        drizzle(sqlite).get<{ targetId: string }>(
          sql`SELECT target_id AS targetId FROM nanohost_runtime_targets LIMIT 1`
        )
      );
      return row.state === 'ready' ? (row.value?.targetId ?? null) : null;
    },
    readNativeStorage: readNativeStorageForObjects,
    onHealthySync(readiness, observedAt) {
      const target =
        currentReadiness &&
        currentReadiness.runtimeTarget.targetId === readiness.targetId &&
        currentReadiness.physicalEpoch === readiness.physicalEpoch &&
        currentReadiness.connectionGeneration === readiness.connectionGeneration
          ? currentReadiness.runtimeTarget
          : activeLeaseTarget;
      if (target) refreshHostLeaseTimer(target, observedAt);
    },
    requireImageDecidingStorage,
    async admitCoreImageJournal({
      readiness,
      objectId,
      imageReference,
      imageExecution,
      settlementMeta,
    }) {
      const coreDb = input.coreDb;
      if (!coreDb) {
        throw effectTransportError(503, 'NanoHost image deciding storage is unavailable.');
      }
      if (!imageExecution.authorize()) {
        throw new Error('Image execution provenance is unavailable.');
      }
      const actor = ActorRefSchema.parse(imageExecution.actor);
      const workId = z.string().min(1).parse(imageExecution.workId);
      const previous = drizzle(coreDb.sqlite).all<{ executionId: string; stepId: string }>(
        sql`SELECT execution_id AS executionId, step_id AS stepId FROM control_execution_steps
          WHERE json_extract(invocation_json, '$.carriage.operation') = 'image.acquire'
            AND json_extract(invocation_json, '$.carriage.requestId') = ${objectId}
            AND json_extract(control_json, '$.kind') = 'resolve-setup'`
      );
      if (previous.length !== 0) {
        if (previous.length !== 1) throw new WorkerImageSettlementConflict();
        const original = previous[0]!;
        await abandonImageExecution(
          coreDb,
          {
            execution: { owner: { kind: 'server' }, executionId: original.executionId },
            stepId: original.stepId,
          },
          true
        );
        throw new Error('Image intent already exists; only result reconciliation is permitted.');
      }
      const executionId = randomUUID();
      const stepId = randomUUID();
      const invocationId = randomUUID();
      const rootSpan = imageExecutionSpan(
        randomBytes(16).toString('hex'),
        'Core image preparation'
      );
      const bindingRef = `nanohost-target/v1:${readiness.deploymentId}:${readiness.targetId}:${readiness.connectionGeneration}:${readiness.physicalEpoch}`;
      const fingerprint = commandInputHash({
        candidate: {
          authoredArtifactId: settlementMeta.authoredArtifactId,
          authoredArtifactVersion: settlementMeta.authoredArtifactVersion,
          authoredContentDigest: settlementMeta.authoredContentDigest,
          inputDigest: settlementMeta.inputDigest,
        },
        input: { imageReference },
      });
      const intent: ExecutionJournalIntent = {
        execution: {
          ref: { owner: { kind: 'server' }, executionId },
          definitionVersion: CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
          workId,
          fingerprint,
          exclusionRefs: [`native-image-invocation/v1:${executionId}:${stepId}`],
          span: rootSpan,
        },
        stepId,
        parentStepId: null,
        parent: null,
        inspectedStep: null,
        carriage: { operation: 'image.acquire', requestId: objectId, sequence: null, bindingRef },
        control: {
          definitionVersion: CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
          kind: 'resolve-setup',
          target: {
            backendKind: 'nanohost',
            targetId: readiness.targetId,
            allocationRef: null,
          },
          workId,
          operationId: null,
          attemptId: null,
          invocationId,
          actor,
          inputRefs: [
            `artifact/v1:${settlementMeta.authoredArtifactId}:1:${settlementMeta.authoredContentDigest}`,
            `image-input/v1:${settlementMeta.inputDigest}`,
          ],
          outputRefs: [],
          fingerprint,
          permittingDecisionRef: null,
          authorityRefs: [`turn/v1:${workId}`, bindingRef],
          retryDeclarationRef: CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
          retryPermitted: false,
          deadlineUnixNano: rootSpan.startTimeUnixNano + 900_000_000_000n,
          physicalFenceRefs: [],
        },
        span: {
          ...imageExecutionSpan(rootSpan.traceId, 'image.acquire'),
          parentSpanId: rootSpan.spanId,
        },
      };
      const admittedJson = await publishCoreJournal(coreDb, {
        kind: 'image-intent',
        intentJson: encodeExecutionJournalValue(intent),
        processWitness: executionJournalProcessWitness(),
        target: {
          targetId: readiness.targetId,
          identityId: readiness.identityId,
          deploymentId: readiness.deploymentId,
          connectionGeneration: readiness.connectionGeneration,
          physicalEpoch: readiness.physicalEpoch,
        },
      });
      if (admittedJson === null) throw new Error('Image intent acknowledgement is missing.');
      const admitted = decodeExecutionJournalInvocation(admittedJson);
      if (!imageExecution.authorize()) {
        await abandonImageExecution(coreDb, admitted.ref, false);
        throw new Error('Image execution provenance is unavailable.');
      }
      return {
        originalExecution: admitted.ref,
        abandon: (accepted) => abandonImageExecution(coreDb, admitted.ref, accepted),
      };
    },
    async readSettledPreparedImage(requestId, meta) {
      const storage = readNativeStorageForObjects();
      if (!storage) return null;
      const known = await afterAdmittedNanoHostAcknowledgement(storage, () => {
        const read = storage.owner.read((sqlite) =>
          readWorkerImageSettlement({ sqlite }, requestId)
        );
        if (read.state !== 'ready') throw new WorkerImageSettlementDeferred();
        return read.value;
      });
      if (!known) return null;
      return settledImageResult(known, meta, requestId, meta.operation);
    },
    async settlePreparedImage({ objectId, meta, outcome, readiness, originalExecution }) {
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
        ...(originalExecution ? { originalExecution: originalExecution as ExecutionStepRef } : {}),
      });
      const storage = readiness.nativeStorage ?? readNativeStorageForObjects();
      if (!storage) throw new WorkerImageSettlementDeferred();
      const retained = await afterAdmittedNanoHostAcknowledgement(storage, () => {
        const read = storage.owner.read((sqlite) =>
          readWorkerImageSettlement({ sqlite }, objectId)
        );
        if (read.state !== 'ready') throw new WorkerImageSettlementDeferred();
        return read.value;
      });
      if (!retained) throw new WorkerImageSettlementDeferred();
      if (JSON.stringify(retained) !== JSON.stringify(settlement)) {
        throw new WorkerImageSettlementConflict();
      }
    },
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
      const durableOriginal = readRuntimeTargetOwner(
        physicalReadiness.runtimeTarget,
        ({ sqlite }) => readDurableOriginalCommitByRequestId(sqlite, spec.createRequestId)
      );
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
        readNative: (read) =>
          readRuntimeTargetOwner(physicalReadiness.runtimeTarget, ({ sqlite }) => read(sqlite)),
        exactRequestId: spec.createRequestId,
        retained: [{ requestId: spec.createRequestId, attemptId: spec.attemptId }],
        seen: new Set(),
        budget: 1,
      });
      const subject = recovered.queries.find((entry) => entry.requestId === spec.createRequestId);
      if (!subject) return;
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
    },
    async settleSandboxStopReceipt({
      physicalConnection,
      readiness,
      resultOnly,
      result,
      idleDeleteReceiptRequired,
    }) {
      const physicalReadiness = readyPhysicalConnections.get(physicalConnection);
      const journalOwner = physicalReadiness?.runtimeTarget.nativeStorage?.owner;
      const receiveEffectResult = journalOwner?.receiveEffectResult;
      if (!receiveEffectResult || !physicalReadiness) {
        if (idleDeleteReceiptRequired) {
          throw effectTransportError(503, 'NanoHost effect receipt owner is unavailable.');
        }
        return false;
      }
      const receipt: NanoHostJournalResult = {
        kind: 'idle-delete-result',
        resultOnly,
        receiptStoreId: physicalReadiness.receiptStoreId,
        receipt: CoreIdleDeleteReceiptSchema.parse({
          result,
          observer: {
            targetId: readiness.targetId,
            identityId: readiness.identityId,
            deploymentId: readiness.deploymentId,
            physicalEpoch: readiness.physicalEpoch,
            connectionGeneration: readiness.connectionGeneration,
          },
        }),
      };
      try {
        return await receiveEffectResult(
          physicalConnection,
          input.sessionAuthority,
          receipt,
          () => {
            assertCurrentCarriage(physicalConnection, physicalReadiness);
          }
        );
      } catch (error) {
        if (
          error instanceof ControlStoreWorkerError &&
          ['busy', 'unavailable', 'owner-recovery-required', 'owner-missing', 'not-open'].includes(
            error.code
          )
        ) {
          throw new NanoHostAcknowledgementUnavailable(error);
        }
        throw error;
      }
    },
    createNotEnqueuedError: (operation, objectId, message) =>
      new NanoHostEffectNotEnqueuedError(operation, objectId, message),
  });

  return {
    objectExchange,
    ...(input.orderReleaseRefusalRecycle
      ? {
          async recordSandboxReleaseRefusal(
            physicalConnection: object,
            integrationBindingRef: string,
            sandboxBindingRef: string
          ) {
            const readiness = readyPhysicalConnections.get(physicalConnection);
            if (!readiness) throw new Error('Sandbox release refusal has no Host readiness.');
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
      const assertCurrent = () => {
        try {
          requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
          if (!readiness || readyPhysicalConnections.get(physicalConnection) !== readiness)
            throw new Error('Physical readiness changed.');
          requireCurrentReadiness(readiness);
        } catch {
          throw effectTransportError(409, 'Native Login physical authority is unavailable.');
        }
      };
      assertCurrent();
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
      } catch {
        assertCurrent();
        throw effectTransportError(503, 'Native Login lifecycle failed.');
      }
      assertCurrent();
      return response;
    },
    effect(
      requestOrConnection: object | NanoHostSessionEffectRequest,
      carriedRequest?: NanoHostSessionEffectRequest
    ) {
      const effectPromise = (async () => {
        if (carriedRequest) {
          if (carriedRequest.cleanupCarriage || carriedRequest.volumeTarget)
            throw new Error('NanoHost recovery cleanup requires the queued dispatcher.');
          requireAuthoritativeSession(input.sessionAuthority, requestOrConnection);
          requireEffectRequest(carriedRequest);
          if (!input.effectHandler) {
            throw new Error('NanoHost direct effect handler is not configured.');
          }
          return input.effectHandler(carriedRequest);
        }

        const request = requestOrConnection as NanoHostSessionEffectRequest;
        const { operation, requestId } = requireEffectRequest(request);
        const key = effectOccurrenceKey(operation, requestId);
        if (
          pendingEffects.size >= NANO_HOST_EFFECT_OPERATIONS.length ||
          effectOccurrenceIsReserved(pendingEffects, requestId) ||
          selectCommandEffect(pendingEffects, operation)
        ) {
          if (operation === 'file.export' && request.input.purpose === 'artifact-submission')
            throw new OperationError(
              'artifact_capture_busy',
              'Another file capture is still in progress. Use a new request after it settles.',
              409
            );
          throw new NanoHostEffectNotEnqueuedError(operation, requestId);
        }
        // Reserve before either the retained image lookup or Core intent can yield.
        const preparing: PendingNanoHostEffect = {
          operation,
          requestId,
          accepted: false,
          command: null,
          reject: () => {},
          resolve: () => {},
        };
        pendingEffects.set(key, preparing);
        const originalReadiness = currentReadiness;
        try {
          const liveFileExport =
            operation === 'file.export' && request.input.purpose === 'artifact-submission';
          if (
            holdFirstCarriage &&
            !(request.signal && Number.isFinite(request.deliveryDeadlineUnixMs)) &&
            operation !== 'workspace.collect' &&
            !liveFileExport
          ) {
            // These producers have no existing owner to end an undeliverable queue wait.
            throw new NanoHostEffectNotEnqueuedError(
              operation,
              requestId,
              'NanoHost effect first carriage is held.'
            );
          }
          const { backendSessionId, sandboxId } = request.input;
          if (
            (backendSessionId !== undefined && !isEntityId('sbxi', backendSessionId)) ||
            (sandboxId !== undefined &&
              (!isEntityId('sbxi', sandboxId) ||
                (backendSessionId !== undefined && backendSessionId !== sandboxId)))
          )
            throw effectTransportError(
              400,
              'NanoHost command requires the Core Sandbox incarnation.'
            );
          let command: Readonly<Record<string, unknown>>;
          let deliveryDeadlineUnixMs = request.deliveryDeadlineUnixMs;
          if (operation === 'reference.import') {
            const file = requireReferenceImportCommand(request.input, requestId);
            const providerExpiry = file.providerBinding?.expiresAtMs;
            if (providerExpiry !== undefined)
              deliveryDeadlineUnixMs = Math.min(deliveryDeadlineUnixMs ?? Infinity, providerExpiry);
            command = file;
          } else if (operation === 'workspace.collect') {
            command = WorkspaceCollectCommandSchema.parse({ ...request.input, requestId });
            if (Buffer.byteLength(JSON.stringify(command)) > 512 * 1024)
              throw effectTransportError(413, 'Workspace collection command is too large.');
          } else if (operation === 'file.export') {
            command = requireFileExportCommand(request.input, requestId);
          } else {
            command = requireStorageCommand(request.input, requestId);
          }
          const readiness = originalReadiness;
          if (!readiness) {
            throw new Error('NanoHost effect dispatch has no current physical Epoch authority.');
          }
          if (currentReadiness !== readiness || pendingEffects.get(key) !== preparing)
            throw new NanoHostEffectNotEnqueuedError(operation, requestId);
          if (
            request.volumeTarget &&
            (operation !== 'storage.purge' ||
              !matchesCleanupTarget(request.volumeTarget, readiness) ||
              readiness.receiptStoreId !== request.volumeTarget.hostStoreId)
          )
            throw new NanoHostEffectNotEnqueuedError(operation, requestId);
          const retirementInspection = request.retirementInspection;
          if (
            retirementInspection &&
            (operation !== 'storage.inspect' ||
              retirementInspection.requestId !== requestId ||
              retirementInspection.storageRef !== command.storageRef ||
              retirementInspection.attachmentGeneration !== command.attachmentGeneration ||
              !matchesRetirementInspectionTarget(retirementInspection, readiness))
          )
            throw new NanoHostEffectNotEnqueuedError(operation, requestId);
          const observingPhysicalEpoch = retirementInspection
            ? readiness.physicalEpoch
            : requireCurrentReadiness(readiness);
          const originPhysicalEpoch = observingPhysicalEpoch;
          if (
            request.signal?.aborted ||
            (deliveryDeadlineUnixMs !== undefined && deliveryDeadlineUnixMs <= Date.now())
          ) {
            throw new NanoHostEffectNotEnqueuedError(operation, requestId);
          }
          if (request.cleanupCarriage) {
            throw new NanoHostEffectNotEnqueuedError(operation, requestId);
          }
          return new Promise<unknown>((resolve, reject) => {
            const collectionAbort =
              operation === 'workspace.collect' ? new AbortController() : undefined;
            pendingEffects.set(key, {
              operation,
              telemetryContext: captureTelemetryContext(),
              ...(retirementInspection ? { retirementInspection } : {}),
              ...(collectionAbort ? { collectionAbort } : {}),
              accepted: false,
              signal: request.signal,
              deliveryDeadlineUnixMs,
              deliveryDeadlineMonotonicMs:
                operation === 'workspace.collect'
                  ? performance.now() + WORKSPACE_COLLECTION_POLL_MS
                  : liveFileExport
                    ? performance.now() + LIVE_FILE_EXPORT_WAIT_MS
                    : undefined,
              beforeDelivery: request.beforeDelivery,
              consumeResult: request.consumeResult,
              command,
              originPhysicalEpoch,
              reject,
              requestId,
              resolve,
            });
            if (liveFileExport) {
              armLiveFileExportWait(pendingEffects, pendingEffects.get(key)!, request.signal);
            } else if (request.signal) {
              const pending = pendingEffects.get(key)!;
              const abandon = () => {
                if (pendingEffects.get(key) !== pending) return;
                pending.collectionAbort?.abort();
                const finish = async () => {
                  if (!pending.accepted || pending.retirementInspection) {
                    await removePendingEffectGroup(pendingEffects, operation, pending);
                  }
                  pending.reject(
                    new Error(
                      'NanoHost original effect allowance ended; outcome requires inspection.'
                    )
                  );
                };
                void finish().catch(() => pending.reject(new WorkerImageSettlementDeferred()));
              };
              pending.fileExportWaitCleanup = () =>
                request.signal?.removeEventListener('abort', abandon);
              request.signal.addEventListener('abort', abandon, { once: true });
              if (request.signal.aborted) abandon();
            }
            if (operation === 'workspace.collect') {
              // NanoHost owns the scan clock; Core bounds the pre-delivery wait by both fixed phase allowances.
              armWorkspaceCollectionDeadline(
                pendingEffects,
                pendingEffects.get(key)!,
                WORKSPACE_COLLECTION_POLL_MS
              );
            }
          });
        } finally {
          if (pendingEffects.get(key) === preparing) pendingEffects.delete(key);
        }
      })();
      void effectPromise.catch(() => undefined);
      return effectPromise;
    },

    async poll(physicalConnection, operation, telemetryHeaders, recheckAdmission, send) {
      requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
      recheckAdmission?.();
      const pollingReadiness = readyPhysicalConnections.get(physicalConnection);
      if (!pollingReadiness) {
        throw new Error('NanoHost physical connection has not completed durable readiness.');
      }
      const inspectionPoll = Boolean(
        selectCommandEffect(pendingEffects, operation)?.retirementInspection
      );
      const assertPoll = () =>
        assertCurrentCarriage(physicalConnection, pollingReadiness, inspectionPoll);
      const pollingPhysicalEpoch = inspectionPoll
        ? pollingReadiness.physicalEpoch
        : requireCurrentReadiness(pollingReadiness);
      const priorConnectionEffects = [...pendingEffects.values()].filter(
        (candidate) =>
          !(
            candidate.operation === 'file.export' &&
            candidate.originPhysicalEpoch !== undefined &&
            candidate.originPhysicalEpoch === pollingPhysicalEpoch
          ) &&
          !candidate.retirementInspection &&
          candidate.consumption?.connection !== physicalConnection &&
          candidate.accepted &&
          candidate.acceptedConnection !== physicalConnection
      );
      if (priorConnectionEffects.length > 0) {
        const mutatingOutcomeUnknown = priorConnectionEffects.some(
          (candidate) => !isConnectionEphemeralEffect(candidate.operation)
        );
        const unknown = effectTransportError(
          409,
          mutatingOutcomeUnknown
            ? 'NanoHost accepted effect outcome is unknown; successor connection fenced.'
            : 'NanoHost accepted effect outcome is unknown after connection replacement.'
        );
        for (const candidate of priorConnectionEffects) {
          assertPoll();
          const candidateOperation = candidate.operation;
          if (
            pendingEffects.get(effectOccurrenceKey(candidateOperation, candidate.requestId)) !==
              candidate ||
            candidate.consumption?.connection === physicalConnection
          )
            continue;
          await removePendingEffectGroup(pendingEffects, candidateOperation, candidate);
          assertPoll();
          candidate.reject(unknown);
        }
      }
      assertPoll();
      const pending = selectCommandEffect(pendingEffects, operation);
      if (!pending) {
        completedEffectPollConnections.add(physicalConnection);
        return null;
      }
      if (
        pending.command &&
        pending.originPhysicalEpoch !== undefined &&
        pending.originPhysicalEpoch !== pollingPhysicalEpoch
      ) {
        await removePendingEffectGroup(pendingEffects, operation, pending);
        pending.reject(
          new Error('NanoHost queued effect origin physical Epoch is no longer current.')
        );
        completedEffectPollConnections.add(physicalConnection);
        return null;
      }
      if (pending.accepted || !pending.command || holdFirstCarriage) {
        completedEffectPollConnections.add(physicalConnection);
        return null;
      }
      const originalCommand = pending.command;
      const requestId = pending.requestId;
      const commit: CommitEffectCarriage = async (write) => {
        let assertOwner: (() => void) | undefined;
        try {
          assertOwner = await pending.beforeDelivery?.();
        } catch (cause) {
          // Reject only this unaccepted command. It must never become deliverable on a later poll.
          if (
            pendingEffects.get(effectOccurrenceKey(operation, pending.requestId)) === pending &&
            !pending.accepted
          ) {
            await removePendingEffectGroup(pendingEffects, operation, pending);
            pending.reject(
              cause instanceof Error
                ? cause
                : new Error('Effect delivery authority is unavailable.')
            );
          }
          throw cause;
        }
        if (send && !assertOwner)
          throw effectTransportError(
            409,
            'NanoHost effect first-write owner proof is unavailable.'
          );
        if (
          pendingEffects.get(effectOccurrenceKey(operation, pending.requestId)) !== pending ||
          pending.accepted ||
          pending.requestId !== requestId ||
          pending.command !== originalCommand
        )
          return false;
        assertPoll();
        recheckAdmission?.();
        try {
          assertOwner?.();
        } catch (cause) {
          await removePendingEffectGroup(pendingEffects, operation, pending);
          pending.reject(
            cause instanceof Error ? cause : new Error('Effect owner refused delivery.')
          );
          throw cause;
        }
        if (!effectAllowanceIsLive(pending)) return false;
        const inspection = pending.retirementInspection;
        if (
          inspection &&
          (!matchesRetirementInspectionTarget(inspection, pollingReadiness) ||
            !pollingReadiness.runtimeTarget.nativeStorage?.owner.takeRetirementInspectionCarriage?.(
              inspection
            ))
        ) {
          await removePendingEffectGroup(pendingEffects, operation, pending);
          pending.reject(new NanoHostEffectNotEnqueuedError(operation, requestId));
          return false;
        }
        if (operation === 'storage.inspect') {
          pending.settleWriterHold = captureWriterHoldInspection(
            pollingReadiness,
            originalCommand,
            input.readStorageBinding
          );
        }
        // Set acceptance before the write. A failed native write can leave delivery uncertain.
        pending.accepted = true;
        pending.acceptedConnection = physicalConnection;
        pending.acceptedGeneration = pollingReadiness.connectionGeneration;
        completedEffectPollConnections.add(physicalConnection);
        write();
        return true;
      };
      const command = { ...originalCommand };
      if (telemetryHeaders) {
        injectTelemetryContext(pending.telemetryContext, telemetryHeaders);
      }
      const accepted = send ? await send(command, commit, pending.signal) : await commit(() => {});
      return accepted ? command : null;
    },

    armBootLeaseTimer(runtimeTarget, bootObservedAt) {
      refreshHostLeaseTimer(runtimeTarget, bootObservedAt);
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
      const previous = readyPhysicalConnections.get(physicalConnection);
      if (
        previous &&
        (previous.physicalEpoch !== physicalEpoch || previous.receiptStoreId !== receiptStoreId)
      )
        throw effectTransportError(
          409,
          'NanoHost physical Epoch changed on the original connection.'
        );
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
      const applied = await transitionAdmittedNanoHostRuntimeTarget(native, {
        ...observation,
        kind: 'ready',
      });
      if (applied.state !== 'ready' || !applied.value?.ready)
        throw effectTransportError(503, 'NanoHost RuntimeTarget readiness is unavailable.');
      requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
      const acceptedReadiness = {
        connectionGeneration,
        deleteRepeatSupported: readiness.deleteRepeat === true,
        liveSandboxes: observation.liveSandboxes,
        liveMounts: observation.liveMounts,
        physicalEpoch,
        receiptStoreId,
        runtimeTarget,
      };
      requireCurrentReadiness(acceptedReadiness);
      await native.owner.releaseRefusal?.reconcile();
      requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
      requireCurrentReadiness(acceptedReadiness);
      readyPhysicalConnections.set(physicalConnection, acceptedReadiness);
      const previousEpoch = currentReadiness?.physicalEpoch;
      if (previousEpoch && previousEpoch !== physicalEpoch) {
        dropSettledFileExportEpoch(settledFileExports, previousEpoch);
      }
      currentReadiness = acceptedReadiness;
      refreshHostLeaseTimer(runtimeTarget, observation.observedAt);
    },

    async result(physicalConnection, operation, result, telemetryHeaders, signal) {
      return settleNanoHostCorrelatedResult(
        input.coreDb,
        input.sessionAuthority,
        readyPhysicalConnections,
        pendingEffects,
        seenConnectionDeliveries,
        settledFileExports,
        physicalConnection,
        operation,
        result,
        telemetryHeaders,
        signal
      );
    },

    beginWorkspaceCollectionDelivery(physicalConnection, requestId) {
      return beginNanoHostWorkspaceCollectionDelivery(
        input.sessionAuthority,
        pendingEffects,
        physicalConnection,
        requestId
      );
    },

    async workspaceCollectResult(physicalConnection, request) {
      return settleNanoHostWorkspaceCollection(
        input.coreDb,
        input.fileAdmission,
        requireEffectReadiness,
        pendingEffects,
        physicalConnection,
        request
      );
    },

    async fileExportResult(physicalConnection, request) {
      return settleNanoHostFileExport(
        input.coreDb,
        input.fileAdmission,
        requireEffectReadiness,
        pendingEffects,
        seenConnectionDeliveries,
        settledFileExports,
        physicalConnection,
        request
      );
    },

    async route(physicalConnection, request) {
      requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
      if (request.path === HARNESS_LOGIN_PATH)
        throw effectTransportError(409, 'Native Login requires its private physical route.');
      const isHarnessRoute =
        request.path === HARNESS_POLL_PATH || request.path === HARNESS_RESULT_PATH;
      if (isHarnessRoute) {
        if (
          request.family !== 'worker-control' ||
          request.credentialClass !== 'harness' ||
          !readyPhysicalConnections.has(physicalConnection)
        ) {
          throw new Error('NanoHost private Harness route is not admitted.');
        }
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

/** Samples original producer and dispatcher bounds after the last deciding read. */
function effectAllowanceIsLive(pending: PendingNanoHostEffect): boolean {
  return (
    !pending.signal?.aborted &&
    (pending.deliveryDeadlineUnixMs === undefined || Date.now() < pending.deliveryDeadlineUnixMs) &&
    (pending.deliveryDeadlineMonotonicMs === undefined ||
      performance.now() < pending.deliveryDeadlineMonotonicMs)
  );
}

/** Starts bounded collection delivery and keeps abandonment bound to its original pending object. */
function beginNanoHostWorkspaceCollectionDelivery(
  sessionAuthority: NanoHostTransportSessionAuthority,
  pendingEffects: PendingNanoHostEffects,
  physicalConnection: object,
  requestId?: string
): { abandon: () => void; signal: AbortSignal | undefined } {
  requireAuthoritativeSession(sessionAuthority, physicalConnection);
  if (requestId === undefined) {
    // Before a bounded JSON body identifies its occurrence, borrow only cancellation.
    const current = selectCommandEffect(pendingEffects, 'workspace.collect');
    return { abandon: () => {}, signal: current?.collectionAbort?.signal };
  }
  const pending = pendingEffects.get(effectOccurrenceKey('workspace.collect', requestId));
  if (pending?.acceptedConnection === physicalConnection && !pending.collectionDeliveryStarted) {
    pending.collectionDeliveryStarted = true;
    armWorkspaceCollectionDeadline(pendingEffects, pending, 120_000);
  }
  return {
    signal: pending?.collectionAbort?.signal,
    abandon: () => {
      if (
        !pending ||
        pendingEffects.get(effectOccurrenceKey('workspace.collect', pending.requestId)) !==
          pending ||
        pending.consumption ||
        (pending.acceptedConnection && pending.acceptedConnection !== physicalConnection)
      )
        return;
      pending.command = null;
      removePendingEffectGroup(pendingEffects, 'workspace.collect', pending);
      pending.reject(
        new Error('Workspace collection delivery is unknown; authorize a new request.')
      );
    },
  };
}

/** Stages and settles one collection candidate through the original physical and consumer checks. */
async function settleNanoHostWorkspaceCollection(
  coreDb: CoreDb | undefined,
  fileAdmission: FileStorageAdmission | undefined,
  assertCarriage: (physicalConnection: object) => void,
  pendingEffects: PendingNanoHostEffects,
  physicalConnection: object,
  request: Request
): Promise<void> {
  assertCarriage(physicalConnection);
  const requestId = request.headers.get('x-openkit-request-id') ?? '';
  const key = effectOccurrenceKey('workspace.collect', requestId);
  const pending = pendingEffects.get(key);
  if (!pending?.accepted || !pending.command || pending.consumption)
    throw effectTransportError(409, 'Workspace collection has no available accepted command.');
  const command = WorkspaceCollectCommandSchema.parse(pending.command);
  if (command.mode !== 'capture')
    throw effectTransportError(409, 'Baseline collection cannot return a candidate.');
  const readPair = (name: string) => {
    const wire = request.headers.get(name);
    if (!wire || !/^[0-9a-f]{40} [0-9a-f]{40}$/.test(wire))
      throw effectTransportError(400, 'Workspace collection snapshot header is invalid.');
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
  if (
    request.headers.get('content-type') !== FILE_DATA_CONTENT_TYPE ||
    requestId !== pending.requestId ||
    request.headers.get('content-length') !== String(byteLength) ||
    byteLength === 0 ||
    byteLength > TERMINAL_FILE_MAX_BYTES ||
    (unstable !== 'true' && unstable !== 'false') ||
    !sameWorkspaceSnapshot(previousHead, command.previousHead) ||
    !sameWorkspaceSnapshot(acceptedBase, command.acceptedBase) ||
    sameWorkspaceSnapshot(head, previousHead) ||
    sameWorkspaceSnapshot(head, acceptedBase) ||
    pending.acceptedConnection !== physicalConnection
  ) {
    throw effectTransportError(409, 'Workspace collection candidate disagrees with its command.');
  }
  const assertOccurrence = () => {
    assertCarriage(physicalConnection);
    if (pendingEffects.get(key) !== pending)
      throw effectTransportError(409, 'Workspace collection consumer changed during delivery.');
  };
  const done = Promise.resolve().then(async () => {
    assertOccurrence();
    const staged = await stageFileExport(
      request,
      { byteLength, sha256 },
      {
        dataRoot: coreDb?.dataRoot,
        admission: fileAdmission,
        signal: pending.collectionAbort?.signal,
      }
    );
    try {
      assertOccurrence();
    } catch (error) {
      await removePrivateTree(staged.directory);
      throw error;
    }
    const result = {
      outcome: 'candidate',
      head,
      previousHead,
      acceptedBase,
      unstable: unstable === 'true',
      byteLength,
      sha256,
      stagingPath: staged.path,
    };
    await pending.consumeResult?.(result);
    assertOccurrence();
    clearTimeout(pending.collectionTimeout);
    pending.command = null;
    pendingEffects.delete(key);
    recordNanoHostEffectAcceptance(request.headers);
    pending.resolve(result);
  });
  const consumption = { key, connection: physicalConnection, done };
  pending.consumption = consumption;
  try {
    await done;
  } catch (error) {
    if (pending.consumption === consumption) delete pending.consumption;
    throw error;
  }
}

/** Verifies raw file carriage before the original duplicate, disposal and consumer settlement. */
async function settleNanoHostFileExport(
  coreDb: CoreDb | undefined,
  fileAdmission: FileStorageAdmission | undefined,
  assertCarriage: (physicalConnection: object) => NanoHostPhysicalReadiness,
  pendingEffects: PendingNanoHostEffects,
  seenConnectionDeliveries: SeenConnectionDeliveries,
  settledFileExports: Map<string, NanoHostConnectionDeliveryReceipt>,
  physicalConnection: object,
  request: Request
): Promise<void> {
  const readiness = assertCarriage(physicalConnection);
  const metadata = readFileDataHeaders(request.headers);
  const key = effectOccurrenceKey('file.export', metadata.requestId);
  const pending = pendingEffects.get(key);
  const seenOnConnection = getConnectionDeliveryReceipt(
    seenConnectionDeliveries,
    physicalConnection,
    key
  );
  if (pending) {
    requirePendingFileExport(pending, metadata);
    if (pending.originPhysicalEpoch !== readiness.physicalEpoch || pending.consumption)
      throw effectTransportError(409, 'NanoHost file export is already owned by another delivery.');
  } else if (seenOnConnection) {
    throw effectTransportError(409, 'NanoHost file export cannot retry on one generation.');
  } else {
    const settledMatch = findSettledFileExport(
      settledFileExports,
      readiness.physicalEpoch,
      metadata.requestId
    );
    if (settledMatch && !settledMatch.sameEpoch) {
      throw effectTransportError(409, 'NanoHost file export result conflicts with its original.');
    }
    const settled = settledMatch?.receipt;
    const fileResult = settled?.fileResult;
    if (
      fileResult &&
      fileResult.byteLength === metadata.byteLength &&
      fileResult.relativePath === metadata.relativePath &&
      fileResult.sha256 === metadata.sha256 &&
      fileResult.slot === metadata.slot
    ) {
      recordConnectionDeliveryReceipt(
        seenConnectionDeliveries,
        physicalConnection,
        key,
        settled,
        settledFileExports,
        readiness.physicalEpoch
      );
      settledFileExports.delete(settledFileExportKey(readiness.physicalEpoch, metadata.requestId));
      return;
    }
    throw effectTransportError(
      409,
      settled
        ? 'NanoHost file export result conflicts with its original.'
        : 'NanoHost file export has no matching pending request.'
    );
  }

  const stage = () =>
    stageFileExport(request, metadata, {
      dataRoot: coreDb?.dataRoot,
      admission: fileAdmission,
    });

  const assertOccurrence = () => {
    if (
      assertCarriage(physicalConnection).physicalEpoch !== readiness.physicalEpoch ||
      pendingEffects.get(key) !== pending
    )
      throw effectTransportError(409, 'NanoHost file consumer changed during delivery.');
  };
  const done = Promise.resolve().then(async () => {
    assertOccurrence();
    const staged = await stage();
    try {
      assertOccurrence();
    } catch (error) {
      await removePrivateTree(staged.directory);
      throw error;
    }
    if (pending.fileExportAbandoned) {
      // A complete late copy is verified above and disposed before uncertain admission is freed.
      await removePrivateTree(staged.directory);
      assertOccurrence();
    }
    const result = {
      byteLength: metadata.byteLength,
      relativePath: metadata.relativePath,
      sha256: metadata.sha256,
      slot: metadata.slot,
      stagingPath: staged.path,
    };
    await pending.consumeResult?.(result);
    assertOccurrence();
    removePendingEffectGroup(pendingEffects, 'file.export', pending);
    recordConnectionDeliveryReceipt(
      seenConnectionDeliveries,
      physicalConnection,
      key,
      {
        fileResult: metadata,
        resultJson: JSON.stringify(metadata),
      },
      settledFileExports,
      readiness.physicalEpoch
    );
    recordNanoHostEffectAcceptance(request.headers);
    if (!pending.fileExportAbandoned) pending.resolve(result);
  });
  const consumption = { key, connection: physicalConnection, done };
  pending.consumption = consumption;
  try {
    await done;
  } catch (error) {
    if (pending.consumption === consumption) delete pending.consumption;
    throw error;
  }
}

/** Captures a held attachment before inspecting it; a late result cannot select a newer hold. */
function captureWriterHoldInspection(
  readiness: NanoHostPhysicalReadiness,
  command: Readonly<Record<string, unknown>>,
  readStorageBinding: CreateNanoHostSessionDispatchInput['readStorageBinding']
): ((result: unknown) => Promise<void>) | undefined {
  const { runtimeTarget, physicalEpoch, connectionGeneration } = readiness;
  const { targetId, deploymentId } = runtimeTarget;
  const owner = runtimeTarget.nativeStorage?.owner;
  const { storageRef, attachmentGeneration } = command;
  if (!owner || !readStorageBinding || typeof storageRef !== 'string') return;
  const read = owner.read((sqlite) => readStorageBinding({ sqlite }, { storageRef }));
  const binding = read.state === 'ready' ? read.value : null;
  if (
    !binding?.writerHold ||
    !binding.currentSandboxBindingRef ||
    binding.attachmentGeneration !== attachmentGeneration ||
    binding.runtimeTargetId !== targetId ||
    binding.deploymentId !== deploymentId
  )
    return;
  const sandboxBindingRef = binding.currentSandboxBindingRef;
  return async (body) => {
    const result = RetirementInspectionReceiptSchema.shape.result.safeParse(body);
    if (!result.success || !('storageRef' in result.data)) return;
    const observed = result.data;
    if (observed.storageRef !== storageRef || observed.attachment !== null) return;
    const retainedTargets = new Map(
      binding.targets.map(({ target, volumeRef }) => [target, volumeRef])
    );
    const available =
      observed.state === 'available' &&
      observed.scopeDigest === binding.scopeDigest &&
      observed.layoutDigest === binding.layoutDigest &&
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
      storageRef,
      expectedRevision: binding.revision,
      attachmentGeneration: binding.attachmentGeneration,
      sandboxBindingRef,
      observer: { targetId, physicalEpoch, connectionGeneration },
      outcome: available ? 'available' : 'lost',
      timestamp: new Date().toISOString(),
    });
  };
}

/** Rechecks one process-local readiness observation against its durable current owner. */
function requireCurrentReadiness(readiness: NanoHostPhysicalReadiness): string {
  const { runtimeTarget } = readiness;
  const owner = runtimeTarget.nativeStorage?.owner;
  if (owner?.readRuntimeTarget) {
    const result = owner.readRuntimeTarget(runtimeTarget.targetId);
    if (result.state !== 'ready')
      throw effectTransportError(503, 'NanoHost RuntimeTarget storage is unavailable.');
    return assertCurrentReadiness(readiness, result.value);
  }
  return assertCurrentReadiness(
    readiness,
    readRuntimeTargetOwner(runtimeTarget, (owner) =>
      getNanoHostRuntimeTarget(owner, runtimeTarget.targetId)
    )
  );
}

function assertCurrentReadiness(
  readiness: NanoHostPhysicalReadiness,
  target: ReturnType<typeof getNanoHostRuntimeTarget>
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

function readRuntimeTargetOwner<Value>(
  target: NanoHostReadinessRuntimeTarget,
  read: (owner: { readonly sqlite: CoreDb['sqlite'] }) => Value
): Value {
  if (!target.nativeStorage) return read(target.coreDb);
  const result = target.nativeStorage.owner.read((sqlite) => read({ sqlite }));
  if (result.state !== 'ready')
    throw effectTransportError(503, 'NanoHost RuntimeTarget storage is unavailable.');
  return result.value;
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

/** Settles one exact correlated result through the original physical and pending-effect owners. */
async function settleNanoHostCorrelatedResult(
  sessionCoreDb: CoreDb | undefined,
  sessionAuthority: NanoHostTransportSessionAuthority,
  readyPhysicalConnections: WeakMap<object, NanoHostPhysicalReadiness>,
  pendingEffects: PendingNanoHostEffects,
  seenConnectionDeliveries: SeenConnectionDeliveries,
  settledFileExports: Map<string, NanoHostConnectionDeliveryReceipt>,
  physicalConnection: object,
  operation: NanoHostEffectOperation,
  result: Readonly<Record<string, unknown>>,
  telemetryHeaders: Headers | undefined,
  signal?: AbortSignal
): Promise<void> {
  requireAuthoritativeSession(sessionAuthority, physicalConnection);
  const resultReadiness = readyPhysicalConnections.get(physicalConnection);
  const journalOwner = resultReadiness?.runtimeTarget.nativeStorage?.owner;
  const hasJournalPort = journalOwner !== undefined && 'receiveEffectResult' in journalOwner;
  const receiveEffectResult = journalOwner?.receiveEffectResult;
  let journalResultKind: NanoHostJournalResult['kind'] | undefined;
  const assertResultReadiness = () => {
    requireAuthoritativeSession(sessionAuthority, physicalConnection);
    if (!resultReadiness)
      throw effectTransportError(409, 'NanoHost result readiness is unavailable.');
    if (journalResultKind && hasJournalPort) {
      if (
        readyPhysicalConnections.get(physicalConnection) !== resultReadiness ||
        sessionAuthority.connectionGeneration(physicalConnection) !==
          resultReadiness.connectionGeneration
      )
        throw effectTransportError(409, 'NanoHost effect result readiness changed.');
      return resultReadiness.physicalEpoch;
    }
    return requireCurrentReadiness(resultReadiness);
  };
  const requestId = readRequestId(result);
  const key = effectOccurrenceKey(operation, requestId);
  if (operation === 'workspace.collect') {
    const pending = pendingEffects.get(key);
    if (!pending?.accepted || !pending.command)
      throw effectTransportError(409, 'Workspace collection has no accepted pending command.');
    result = admitWorkspaceCollectJsonResult(
      result,
      WorkspaceCollectCommandSchema.parse(pending.command)
    );
  }
  result = readNanoHostEffectResult(operation, result);
  const resourceSummary = result.resourceSummary;
  // Host observations do not participate in receipt identity or cleanup decisions.
  if (Object.hasOwn(result, 'resourceSummary')) {
    const { resourceSummary: _diagnostic, ...receipt } = result;
    result = receipt;
  }
  const resultNames = Object.keys(result);
  const carriesFailureCode = resultNames.includes('failureCode');
  const isExactEffectFailure =
    carriesFailureCode &&
    resultNames.length === 2 &&
    /^[0-9a-f]{64}$/.test(requestId) &&
    result.failureCode === 'effect_failed';
  const isExactFileAbsence =
    operation === 'file.export' &&
    resultNames.length === 2 &&
    /^[0-9a-f]{64}$/.test(requestId) &&
    result.state === 'absent';
  if (carriesFailureCode && !isExactEffectFailure) {
    throw effectTransportError(409, 'NanoHost effect failure result is invalid.');
  }
  if (isExactEffectFailure && operation === 'file.export') {
    throw effectTransportError(409, 'NanoHost special effect has no JSON failure result.');
  }
  const isExactFileRefusal =
    operation === 'file.export' &&
    resultNames.length === 3 &&
    /^[0-9a-f]{64}$/.test(requestId) &&
    result.state === 'refused' &&
    (result.reasonCode === 'artifact_file_not_regular' || result.reasonCode === 'binding_conflict');
  if (operation === 'file.export' && !isExactFileAbsence && !isExactFileRefusal) {
    throw effectTransportError(409, 'NanoHost file export JSON result is invalid.');
  }
  const resultBody = Object.fromEntries(
    Object.entries(result).filter(([name]) => name !== 'requestId')
  );
  const pending = pendingEffects.get(key);
  if (operation === 'storage.inspect' && (!pending || pending.retirementInspection))
    journalResultKind = 'retirement-inspection-result';
  const resultJson = JSON.stringify(resultBody);
  const admitJournalResult = async (verifyOccurrence: () => void) => {
    if (!journalResultKind) return false;
    if (!receiveEffectResult || !resultReadiness) {
      if (hasJournalPort || pending?.retirementInspection)
        throw effectTransportError(503, 'NanoHost effect receipt owner is unavailable.');
      return false;
    }
    const { runtimeTarget, connectionGeneration, physicalEpoch, receiptStoreId } = resultReadiness;
    const observer = {
      targetId: runtimeTarget.targetId,
      identityId: runtimeTarget.identityId,
      deploymentId: runtimeTarget.deploymentId,
      physicalEpoch,
      connectionGeneration,
    };
    const receipt: NanoHostJournalResult = {
      kind: 'retirement-inspection-result',
      receipt: RetirementInspectionReceiptSchema.parse({
        requestId,
        observer: { ...observer, receiptStoreId },
        result: resultBody,
      }),
    };
    try {
      const accepted = await receiveEffectResult(
        physicalConnection,
        sessionAuthority,
        receipt,
        () => {
          signal?.throwIfAborted();
          assertResultReadiness();
          verifyOccurrence();
        },
        signal
      );
      if (!accepted && pending?.retirementInspection)
        throw effectTransportError(503, 'NanoHost effect receipt occurrence is unavailable.');
      if (!accepted) journalResultKind = undefined;
      return accepted;
    } catch (error) {
      if (
        error instanceof ControlStoreWorkerError &&
        ['busy', 'unavailable', 'owner-recovery-required', 'owner-missing', 'not-open'].includes(
          error.code
        )
      )
        throw new NanoHostAcknowledgementUnavailable(error);
      throw error;
    }
  };
  const seenOnConnection = getConnectionDeliveryReceipt(
    seenConnectionDeliveries,
    physicalConnection,
    key
  );
  if (journalResultKind && isExactEffectFailure && seenOnConnection !== undefined)
    throw effectTransportError(
      409,
      'NanoHost settled effect failure cannot repeat on one generation.'
    );
  const retirementResult = journalResultKind === 'retirement-inspection-result';
  if (retirementResult && pending && !pending.accepted)
    throw effectTransportError(409, 'NanoHost inspection result is not yet admitted.');
  if (retirementResult && (await admitJournalResult(() => {}))) {
    if (pending && pendingEffects.get(key) === pending && pending.settleWriterHold) {
      assertResultReadiness();
      await pending.settleWriterHold(resultBody);
      assertResultReadiness();
    }
    recordConnectionDeliveryReceipt(seenConnectionDeliveries, physicalConnection, key, {
      resultJson,
    });
    if (pending && pendingEffects.get(key) === pending) {
      removePendingEffectGroup(pendingEffects, operation, pending);
      if (isExactEffectFailure)
        pending.reject(effectTransportError(500, 'NanoHost effect failed: effect_failed.'));
      else pending.resolve(resultBody);
    }
    return;
  }
  if (!pending) {
    if (sessionCoreDb) {
      const retained = sessionCoreDb.sqlite
        .prepare(`SELECT execution_id, step_id
        FROM control_execution_steps
        WHERE json_extract(control_json, '$.definitionVersion') = ?
          AND json_extract(invocation_json, '$.carriage.operation') = ?
          AND json_extract(invocation_json, '$.carriage.requestId') = ?
          AND json_extract(control_json, '$.kind') <> 'consume-receipt'`)
        .all(CORE_IDLE_CLEANUP_EXECUTION_DEFINITION, operation, requestId) as {
        execution_id: string;
        step_id: string;
      }[];
      if (retained.length > 0) {
        if (retained.length !== 1)
          throw effectTransportError(409, 'NanoHost idle cleanup receipt identity conflicts.');
        const selected = retained[0]!;
        const ref = { owner: { kind: 'server' as const }, executionId: selected.execution_id };
        const reader = createExecutionStepJournalReader(sessionCoreDb, ref.owner);
        const original = await reader.readInvocation({
          execution: ref,
          stepId: selected.step_id,
        });
        const linked = await reader.readLinkedInspections({
          execution: ref,
          stepId: selected.step_id,
        });
        requireAuthoritativeSession(sessionAuthority, physicalConnection);
        const readiness = readyPhysicalConnections.get(physicalConnection);
        const epoch = readiness ? requireCurrentReadiness(readiness) : null;
        const fingerprint = commandInputHash(resultBody);
        if (
          !readiness ||
          epoch === null ||
          original.control.target?.targetId !== readiness.runtimeTarget.targetId ||
          !original.control.physicalFenceRefs.includes(epoch) ||
          !['completed', 'failed', 'unknown'].includes(original.state) ||
          (original.state !== 'unknown' &&
            (original.control.outputRefs.length !== 1 ||
              original.control.outputRefs[0] !== fingerprint)) ||
          !linked.some(
            ({ inspection: step }) =>
              step.control.kind === 'consume-receipt' &&
              step.state === 'completed' &&
              step.control.operationId === requestId &&
              step.control.outputRefs.length === 1 &&
              step.control.outputRefs[0] === fingerprint
          )
        )
          throw effectTransportError(409, 'NanoHost idle cleanup retained consumption conflicts.');
        return;
      }
    }
    if (seenOnConnection && seenOnConnection.resultJson === resultJson) {
      assertResultReadiness();
      if (isExactEffectFailure || isExactFileAbsence) {
        throw effectTransportError(
          409,
          isExactEffectFailure
            ? 'NanoHost settled effect failure duplicate cannot retry on one generation.'
            : 'NanoHost optional absence result cannot retry on one generation.'
        );
      }
      return;
    }
    const command = selectCommandEffect(pendingEffects, operation);
    if (command)
      throw effectTransportError(
        400,
        'NanoHost effect result requestId or operation does not match.'
      );
    if (operation === 'file.export' && resultReadiness) {
      const settledMatch = findSettledFileExport(
        settledFileExports,
        resultReadiness.physicalEpoch,
        requestId
      );
      if (settledMatch && !settledMatch.sameEpoch) {
        throw effectTransportError(409, 'NanoHost file export result conflicts with its original.');
      }
      const settled = settledMatch?.receipt;
      if (settled?.resultJson === resultJson) {
        assertResultReadiness();
        recordConnectionDeliveryReceipt(
          seenConnectionDeliveries,
          physicalConnection,
          key,
          { resultJson },
          settledFileExports,
          resultReadiness.physicalEpoch
        );
        settledFileExports.delete(settledFileExportKey(resultReadiness.physicalEpoch, requestId));
        return;
      }
      if (settled) {
        throw effectTransportError(409, 'NanoHost file export result conflicts with its original.');
      }
    }
    throw new Error('NanoHost effect result does not match a pending request.');
  }
  if (!pending.accepted)
    throw effectTransportError(409, 'NanoHost effect result is not yet admitted.');
  if (
    isExactFileRefusal &&
    resultBody.reasonCode === 'artifact_file_not_regular' &&
    (pending.command?.purpose !== 'artifact-submission' || pending.command?.presence !== 'optional')
  )
    throw effectTransportError(409, 'NanoHost refusal has no admitted live request.');
  if (isExactFileAbsence && pending.command?.presence !== 'optional') {
    throw effectTransportError(409, 'NanoHost required file export cannot be absent.');
  }
  const assertReadiness = () => {
    const epoch = assertResultReadiness();
    const selectedEpoch = pending.originPhysicalEpoch;
    if (selectedEpoch !== undefined && epoch !== selectedEpoch)
      throw effectTransportError(409, 'NanoHost result has lost its original physical authority.');
  };
  const assertOccurrence = () => {
    assertReadiness();
    if (pendingEffects.get(key) !== pending)
      throw effectTransportError(409, 'NanoHost effect consumer changed during acknowledgement.');
  };
  assertOccurrence();
  const receipt = `${key}:${resultJson}`;
  const original = pending.consumption;
  if (original) {
    if (original.key !== receipt)
      throw effectTransportError(409, 'NanoHost result conflicts with its in-progress receipt.');
    await original.done;
    if (
      journalResultKind &&
      isExactEffectFailure &&
      getConnectionDeliveryReceipt(seenConnectionDeliveries, physicalConnection, key) !== undefined
    )
      throw effectTransportError(
        409,
        'NanoHost settled effect failure cannot repeat on one generation.'
      );
    assertReadiness();
    return;
  }
  const done = Promise.resolve().then(async () => {
    assertOccurrence();
    if (isExactEffectFailure) {
      await admitJournalResult(assertOccurrence);
      assertOccurrence();
      await pending.consumeResult?.(resultBody);
      assertOccurrence();
      removePendingEffectGroup(pendingEffects, operation, pending);
      recordConnectionDeliveryReceipt(seenConnectionDeliveries, physicalConnection, key, {
        resultJson,
      });
      pending.reject(effectTransportError(500, 'NanoHost effect failed: effect_failed.'));
      return;
    }
    if (operation === 'reference.import') {
      if (!pending.command) {
        throw effectTransportError(500, 'NanoHost import command is unavailable.');
      }
      const expectedReference = `sandbox://${String(pending.command.sandboxId)}/${String(
        pending.command.slot
      )}/${String(pending.command.relativePath)}`;
      if (
        resultBody.byteLength !==
          (pending.command.entryKind === 'directory' ? 0 : pending.command.byteLength) ||
        resultBody.reference !== expectedReference
      ) {
        throw effectTransportError(409, 'NanoHost import result disagrees with its command.');
      }
    }
    const callerResult =
      resourceSummary === undefined ? resultBody : { ...resultBody, resourceSummary };
    await admitJournalResult(assertOccurrence);
    assertOccurrence();
    if (pending.settleWriterHold) {
      await pending.settleWriterHold(resultBody);
      assertOccurrence();
    }
    await pending.consumeResult?.(callerResult);
    assertOccurrence();
    removePendingEffectGroup(pendingEffects, operation, pending);
    recordConnectionDeliveryReceipt(
      seenConnectionDeliveries,
      physicalConnection,
      key,
      { resultJson },
      settledFileExports,
      operation === 'file.export' ? resultReadiness?.physicalEpoch : undefined
    );
    pending.resolve(callerResult);
  });
  const consumption = { key: receipt, connection: physicalConnection, done };
  pending.consumption = consumption;
  try {
    await done;
  } catch (error) {
    if (pending.consumption === consumption) delete pending.consumption;
    throw error;
  }
  assertReadiness();
  recordNanoHostEffectAcceptance(telemetryHeaders);
}

/** Identifies effects without successor replay; purge remains fenced by its Core purge-pending owner. */
function isConnectionEphemeralEffect(operation: NanoHostEffectOperation): boolean {
  return (
    operation === 'workspace.collect' ||
    operation === 'storage.inspect' ||
    operation === 'storage.purge'
  );
}

/** Arms the existing collection cancellation timer; delivery gets one absolute allowance without renewal. */
function armWorkspaceCollectionDeadline(
  pendingEffects: PendingNanoHostEffects,
  pending: PendingNanoHostEffect,
  milliseconds: number
): void {
  clearTimeout(pending.collectionTimeout);
  pending.collectionTimeout = setTimeout(() => {
    if (pendingEffects.get(effectOccurrenceKey('workspace.collect', pending.requestId)) !== pending)
      return;
    removePendingEffectGroup(pendingEffects, 'workspace.collect', pending);
    pending.reject(new Error('Workspace collection delivery is unknown.'));
  }, milliseconds);
  pending.collectionTimeout.unref();
}

/** Bounds the live caller by NanoHost's existing 300-second file-effect deadline without abandoning accepted effect ownership. */
function armLiveFileExportWait(
  pendingEffects: PendingNanoHostEffects,
  pending: PendingNanoHostEffect,
  signal?: AbortSignal
): void {
  const abandon = () => {
    if (
      pendingEffects.get(effectOccurrenceKey('file.export', pending.requestId)) !== pending ||
      pending.fileExportAbandoned
    )
      return;
    pending.fileExportAbandoned = true;
    pending.fileExportWaitCleanup?.();
    // An undelivered command has no uncertain effect; an accepted command stays busy for late disposal.
    if (!pending.accepted) removePendingEffectGroup(pendingEffects, 'file.export', pending);
    pending.reject(
      new OperationError('recovery_required', 'Worker file capture outcome is unknown.', 409)
    );
  };
  // Matches ExecSandboxRequest.timeout_seconds in NanoHost openshell_client.rs.
  const timeout = setTimeout(abandon, LIVE_FILE_EXPORT_WAIT_MS);
  timeout.unref();
  pending.fileExportWaitCleanup = () => {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abandon);
  };
  signal?.addEventListener('abort', abandon, { once: true });
  if (signal?.aborted) abandon();
}

/** Removes one pending effect and cleans up its live timers or collection controllers. */
function removePendingEffectGroup(
  pendingEffects: PendingNanoHostEffects,
  operation: NanoHostEffectOperation,
  pending: PendingNanoHostEffect
): void {
  const key = effectOccurrenceKey(operation, pending.requestId);
  if (pendingEffects.get(key) !== pending) return;
  clearTimeout(pending.collectionTimeout);
  pending.fileExportWaitCleanup?.();
  if (operation === 'workspace.collect') {
    pending.command = null;
    pending.collectionAbort?.abort();
  }
  pendingEffects.delete(key);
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
  /** Drops private bytes and both bounded timers after settlement or loss of the live owner. */
  const releaseDelivery = (delivery: HarnessDelivery) => {
    if (deliveries.get(delivery.command.harnessInstanceId) !== delivery) return;
    deliveries.delete(delivery.command.harnessInstanceId);
    clearTimeout(delivery.releaseTimer);
    if (delivery.proofTimer) clearTimeout(delivery.proofTimer);
  };
  /** Reads exact dispatched authority; an accepted result or fenced successor always wins. */
  const pendingDelivery = async (command: NanoHostHarnessCommand, signal?: AbortSignal) => {
    const read = (sqlite: CoreDb['sqlite']) =>
      sqlite
        .prepare(
          `SELECT harness_binding_ref AS harnessBindingRef FROM harness_instance_records
         WHERE harness_instance_id = ? AND operation_id = ? AND operation_state = 'dispatched'`
        )
        .get(command.harnessInstanceId, command.operationId) as
        | { harnessBindingRef: string }
        | undefined;
    if (!input.nativeStorage && !input.coreDb) return undefined;
    if (!input.nativeStorage && input.coreDb) {
      const result = readNanoHostObservation(input.coreDb.dataRoot, read);
      if (result.state === 'ready') return result.value;
    }
    if (input.nativeStorage?.state === 'ready') {
      const storage = input.nativeStorage.value;
      const result = await afterAdmittedNanoHostAcknowledgement(
        storage,
        () => storage.owner.read(read),
        signal
      );
      if (result.state === 'ready') return result.value;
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
      return privateEffectError(error);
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
          try {
            requireMatchingWorkerReleaseIdentity(input.releaseIdentity, value.releaseIdentity);
          } catch (error) {
            if (recordRefusal && error instanceof WorkerReleaseIncompatibleError) {
              try {
                await recordRefusal(
                  physicalConnection,
                  sandboxIntegrationBindingRef,
                  sandboxBindingRef
                );
              } catch {
                throw effectTransportError(503, 'NanoHost Sandbox release refusal is unavailable.');
              }
            }
            throw error;
          }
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
            check?: (adoptionContradicted?: boolean) => void;
            workspaceId?: string;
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
                (check, workspaceId) => {
                  launch.check = check;
                  if (workspaceId) launch.workspaceId = workspaceId;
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
          if (cancelled() || !(await pendingDelivery(command, request.signal)))
            return context.body(null, 204);
          await checkHarnessCarriage();
          const handed = command;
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
          const handoff = (fenced: boolean): Response => {
            if (fenced) return context.body(null, 204);
            if (cancelled() || (delivery && deliveries.get(handed.harnessInstanceId) !== delivery))
              return context.body(null, 204);
            if (refusal) input.dispatch.assertHarnessHandoff?.(physicalConnection);
            try {
              launch.check?.(adoptionContradicted);
            } catch {
              // This writer emitted no bytes. An earlier carriage, if any, remains unknown.
              if (preBind) void failDelivery(handed);
              return context.body(null, 204);
            }
            const wire = JSON.stringify(handed);
            if (delivery && delivery.wire !== wire)
              throw new Error('NanoHost Harness repeated carriage changed its exact handed.');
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
                wire,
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
          const carry = () =>
            refusal
              ? refusal.withCarriage(sandboxIntegrationBindingRef, sandboxBindingRef, handoff)
              : handoff(false);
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
      return privateEffectError(error);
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
 * Registers the sixteen private fixed effect paths on the native NanoHost session.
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
      return privateEffectError(error);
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
      return refuseNativeEffect(outgoing, error);
    } finally {
      release?.();
    }
  });

  for (const operation of NANO_HOST_EFFECT_OPERATIONS) {
    const { command: commandPath, result: resultPath } = NANO_HOST_EFFECT_PATHS[operation];

    input.app.post(commandPath, async (context) => {
      let outgoing: Http2ServerResponse | undefined;
      let release: (() => void) | undefined;
      try {
        outgoing = requireNativeEffectResponse(context.env);
        const native = outgoing;
        if (operation === 'reference.import') release = reserveFileData(native);
        await readBoundedJsonObject(context.req.raw);
        const physicalConnection = requirePhysicalConnection(context.env);
        const telemetryHeaders: Record<string, string> = {};
        const recheckAdmission = () => {
          assertExposureAvailable(`POST ${commandPath}`);
          assertNativeEffectWritable(native);
        };
        recheckAdmission();
        const command = await input.dispatch.poll(
          physicalConnection,
          operation,
          telemetryHeaders,
          recheckAdmission,
          (command, commit, signal) => {
            if (operation === 'reference.import')
              return sendNativeReferenceImport(native, command, telemetryHeaders, commit, signal);
            const body = Buffer.from(JSON.stringify(command), 'utf8');
            const headers = {
              ...telemetryHeaders,
              'content-length': String(body.byteLength),
              'content-type': 'application/json',
            };
            validateEffectHeaders(headers);
            return commit(() => {
              native.writeHead(200, headers);
              native.write(body);
              native.end();
            });
          }
        );
        if (!command) return context.body(null, 204);
        if (!native.headersSent)
          throw effectTransportError(503, 'NanoHost effect first-write owner is unavailable.');
        return RESPONSE_ALREADY_SENT;
      } catch (error) {
        return refuseNativeEffect(outgoing, error);
      } finally {
        release?.();
      }
    });

    input.app.post(resultPath, async (context) => {
      let collectionDelivery: { abandon: () => void; signal: AbortSignal | undefined } | undefined;
      try {
        const physicalConnection = requirePhysicalConnection(context.env);
        assertExposureAvailable(`POST ${resultPath}`);
        if (operation === 'workspace.collect')
          collectionDelivery = input.dispatch.beginWorkspaceCollectionDelivery?.(
            physicalConnection,
            context.req.header('content-type') === FILE_DATA_CONTENT_TYPE
              ? context.req.header('x-openkit-request-id')
              : undefined
          );
        if (
          operation === 'workspace.collect' &&
          context.req.header('content-type') === FILE_DATA_CONTENT_TYPE
        ) {
          const release = reserveFileData();
          try {
            await input.dispatch.workspaceCollectResult(physicalConnection, context.req.raw);
          } finally {
            release();
          }
          assertExposureAvailable(`POST ${resultPath}`);
          return context.body(null, 204);
        }
        if (
          operation === 'file.export' &&
          context.req.header('content-type') === 'application/json'
        ) {
          if (
            Object.values(FILE_DATA_HEADERS).some(
              (header) => context.req.header(header) !== undefined
            )
          ) {
            throw effectTransportError(
              400,
              'NanoHost optional absence result has forbidden file metadata.'
            );
          }
          const result = await readBoundedJsonObject(context.req.raw);
          assertExposureAvailable(`POST ${resultPath}`);
          await input.dispatch.result(
            physicalConnection,
            operation,
            result,
            context.req.raw.headers,
            context.req.raw.signal
          );
          assertExposureAvailable(`POST ${resultPath}`);
          return context.body(null, 204);
        }
        if (operation === 'file.export') {
          const release = reserveFileData();
          try {
            await input.dispatch.fileExportResult(physicalConnection, context.req.raw);
          } finally {
            release();
          }
          assertExposureAvailable(`POST ${resultPath}`);
          return context.body(null, 204);
        }
        const result =
          operation === 'workspace.collect'
            ? await readWorkspaceCollectionJson(
                context.req.raw,
                collectionDelivery?.signal,
                (requestId) => {
                  collectionDelivery = input.dispatch.beginWorkspaceCollectionDelivery?.(
                    physicalConnection,
                    requestId
                  );
                }
              )
            : await readBoundedJsonObject(context.req.raw);
        assertExposureAvailable(`POST ${resultPath}`);
        await input.dispatch.result(
          physicalConnection,
          operation,
          result,
          context.req.raw.headers,
          context.req.raw.signal
        );
        assertExposureAvailable(`POST ${resultPath}`);
        return context.body(null, 204);
      } catch (error) {
        if (operation === 'workspace.collect') {
          collectionDelivery?.abandon();
        }
        if (
          operation === 'file.export' &&
          context.req.header('content-type') === FILE_DATA_CONTENT_TYPE &&
          error instanceof Error &&
          error.message.includes('cannot retry on one generation')
        ) {
          return closeRejectedNativeFileStream(context.env, 409);
        }
        return privateEffectError(error);
      }
    });
  }
}

/** Validates one fixed effect request and returns its operation and identity. */
function requireEffectRequest(request: NanoHostSessionEffectRequest): {
  operation: NanoHostEffectOperation;
  requestId: string;
} {
  if (!isNanoHostEffectOperation(request.kind)) {
    throw new Error('NanoHost effect operation is not enabled.');
  }
  const requestId = request.requestId ?? readRequestId(request.input);
  return { operation: request.kind, requestId };
}

/** Returns whether a string is one of the fixed effect operations. */
function isNanoHostEffectOperation(value: string): value is NanoHostEffectOperation {
  return (NANO_HOST_EFFECT_OPERATIONS as readonly string[]).includes(value);
}

/** Reads one required opaque request identity. */
function readRequestId(value: Readonly<Record<string, unknown>>): string {
  const requestId = value.requestId;
  if (typeof requestId !== 'string' || requestId.trim().length === 0) {
    throw new Error('NanoHost effect requestId is required.');
  }
  return requestId;
}

function isSandboxBridgeBinding(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[^!-~]|,/u.test(value)
  );
}

/** Validates the closed required-or-optional export command projection. */
function requireFileExportCommand(
  value: Readonly<Record<string, unknown>>,
  requestId: string
): Readonly<Record<string, unknown>> {
  if (
    Object.keys(value).some(
      (key) =>
        ![
          'backendSessionId',
          'finalStatusAccepted',
          'leaseId',
          'maxByteLength',
          'packageSnapshotId',
          'presence',
          'purpose',
          'submissionRequestId',
          'turnId',
          'launchId',
          'relativePath',
          'requestId',
          'sandboxId',
          'slot',
          'terminalBarrierProved',
        ].includes(key)
    )
  ) {
    throw effectTransportError(400, 'NanoHost effect command contains an unowned field.');
  }
  if (!/^[0-9a-f]{64}$/.test(requestId)) {
    throw effectTransportError(400, 'NanoHost file export requestId is invalid.');
  }
  if (value.presence !== 'required' && value.presence !== 'optional') {
    throw effectTransportError(400, 'NanoHost file export presence is invalid.');
  }
  const maximum = readCanonicalByteLength(value.maxByteLength);
  const live = value.purpose === 'artifact-submission';
  if (value.purpose !== undefined && value.purpose !== 'terminal' && !live)
    throw effectTransportError(400, 'NanoHost export purpose is invalid.');
  if (
    live &&
    (value.presence !== 'optional' ||
      maximum < 1 ||
      maximum > FILE_DATA_MAX_BYTES ||
      [
        'submissionRequestId',
        'turnId',
        'launchId',
        'packageSnapshotId',
        'leaseId',
        'backendSessionId',
        'sandboxId',
      ].some((key) => typeof value[key] !== 'string' || !(value[key] as string).length) ||
      value.terminalBarrierProved !== undefined ||
      value.finalStatusAccepted !== undefined)
  )
    throw effectTransportError(400, 'NanoHost live export admission is invalid.');
  // Terminal producers and Host admission retain their existing proof owners; live capture adds no terminal gate.
  if (!live && maximum !== TERMINAL_FILE_MAX_BYTES)
    throw effectTransportError(400, 'NanoHost terminal export bound is invalid.');
  return { ...value, requestId };
}

/** Validates one exact retained-storage inspection or purge command. */
function requireStorageCommand(
  value: Readonly<Record<string, unknown>>,
  requestId: string
): Readonly<Record<string, unknown>> {
  if (
    Object.keys(value).sort().join(',') !== 'attachmentGeneration,storageRef' ||
    !Number.isSafeInteger(value.attachmentGeneration) ||
    (value.attachmentGeneration as number) < 1
  ) {
    throw effectTransportError(400, 'NanoHost storage command is invalid.');
  }
  return {
    attachmentGeneration: value.attachmentGeneration,
    storageRef: readBoundedIdentity(value.storageRef, 'Worker storage'),
    requestId,
  };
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

/** Checks fallible header encoding before the dispatch owner can accept the operation. */
function validateEffectHeaders(headers: Readonly<Record<string, string>>): void {
  for (const [name, value] of Object.entries(headers)) {
    validateHeaderName(name);
    validateHeaderValue(name, value);
  }
}

/** Prepares the exact import header and optional bounded provider prefix. */
function sendNativeReferenceImport(
  outgoing: Http2ServerResponse,
  command: Readonly<Record<string, unknown>>,
  telemetryHeaders: Readonly<Record<string, string>>,
  commit: CommitEffectCarriage,
  signal: AbortSignal | undefined
): Promise<boolean> {
  const file = requireReferenceImportCommand(command, readRequestId(command));
  const providerMetadata = file.providerBinding
    ? Buffer.from(JSON.stringify(file.providerBinding), 'utf8')
    : undefined;
  if (providerMetadata && providerMetadata.byteLength > CONTROL_BODY_MAX_BYTES)
    throw effectTransportError(400, 'NanoHost Provider metadata exceeded its control-body bound.');
  const body = file.entryKind === 'file' && file.body ? Buffer.from(file.body) : Buffer.alloc(0);
  return sendNativeEffectFile(
    outgoing,
    {
      ...telemetryHeaders,
      'content-length': String(
        file.entryKind === 'file' ? file.byteLength + (providerMetadata?.byteLength ?? 0) : 0
      ),
      ...(providerMetadata
        ? { 'x-openkit-provider-binding-bytes': String(providerMetadata.byteLength) }
        : {}),
      'content-type': FILE_DATA_CONTENT_TYPE,
      'x-openkit-entry-kind': file.entryKind,
      [REFERENCE_IMPORT_SELECTOR_HEADERS.incarnationId]: file.incarnationId,
      [REFERENCE_IMPORT_SELECTOR_HEADERS.attachmentGeneration]: String(file.attachmentGeneration),
      [FILE_DATA_HEADERS.relativePath]: encodeRelativePath(file.relativePath),
      [FILE_DATA_HEADERS.requestId]: file.requestId,
      [FILE_DATA_HEADERS.slot]: file.slot,
      ...(file.entryKind === 'file'
        ? {
            [FILE_DATA_HEADERS.byteLength]: String(file.byteLength),
            [FILE_DATA_HEADERS.sha256]: file.sha256,
            'x-openkit-executable': String(file.executable),
          }
        : {}),
    },
    (transfer) =>
      file.entryKind === 'file' && file.source
        ? verifiedImportChunks(file.source, file.byteLength, file.sha256, transfer)
        : fileDataChunks(body, transfer),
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
  } catch {
    throw effectTransportError(500, 'NanoHost import source is unavailable.');
  }
  if (received !== byteLength || `sha256:${hash.digest('hex')}` !== sha256)
    throw effectTransportError(409, 'NanoHost import bytes do not match their identity.');
}

/**
 * Validates one raw import command and preserves its exact bytes.
 * @param value Internal fixed-effect input.
 * @param requestId Deterministic effect identity.
 * @returns Canonical raw import command.
 * @throws A 400 or 409 transport error when metadata or bytes disagree.
 */
function requireReferenceImportCommand(
  value: Readonly<Record<string, unknown>>,
  requestId: string
): Readonly<{
  incarnationId: string;
  attachmentGeneration: number;
  providerBinding?: z.infer<typeof WorkerProviderEffectIntentSchema>;
  relativePath: string;
  requestId: string;
  sandboxId: string;
  slot: string;
}> &
  (
    | Readonly<{ entryKind: 'directory' }>
    | (Readonly<{
        entryKind: 'file';
        executable: boolean;
        byteLength: number;
        sha256: string;
      }> &
        (
          | Readonly<{ body: Buffer; source?: never }>
          | Readonly<{ source: NanoHostFileImportSource; body?: never }>
        ))
  ) {
  if (
    Object.keys(value).some(
      (key) =>
        ![
          'attachmentGeneration',
          'backendSessionId',
          'body',
          'source',
          'byteLength',
          'entryKind',
          'executable',
          'incarnationId',
          'leaseId',
          'packageSnapshotId',
          'providerBinding',
          'relativePath',
          'requestId',
          'sandboxId',
          'sha256',
          'slot',
        ].includes(key)
    )
  ) {
    throw effectTransportError(400, 'NanoHost effect command contains an unowned field.');
  }
  if (!/^[0-9a-f]{64}$/.test(requestId)) {
    throw effectTransportError(400, 'NanoHost file effect requestId is invalid.');
  }
  const relativePath = readRelativePath(value.relativePath);
  const sandboxId = readBoundedIdentity(value.sandboxId, 'sandbox');
  const selector = SandboxAttachmentSelectorSchema.safeParse({
    incarnationId: value.incarnationId,
    attachmentGeneration: value.attachmentGeneration,
  });
  if (!selector.success || selector.data.incarnationId !== sandboxId)
    throw effectTransportError(400, 'NanoHost import attachment selector is invalid.');
  const slot = readSlot(value.slot);
  const providerBinding =
    value.providerBinding === undefined
      ? undefined
      : WorkerProviderEffectIntentSchema.parse(value.providerBinding);
  if (
    providerBinding &&
    (slot !== 'runtime-credential' ||
      value.entryKind !== 'file' ||
      value.executable !== false ||
      !Buffer.isBuffer(value.body) ||
      value.source !== undefined ||
      typeof value.byteLength !== 'number' ||
      value.byteLength < 1 ||
      value.byteLength > 1024 * 1024)
  )
    throw effectTransportError(
      400,
      'NanoHost Provider import must use bounded private credential carriage.'
    );
  if (value.entryKind === 'directory') {
    if (
      slot !== 'worker-supply' ||
      ['body', 'source', 'byteLength', 'sha256', 'executable'].some((key) =>
        Object.hasOwn(value, key)
      )
    ) {
      throw effectTransportError(
        400,
        'NanoHost directory import requires worker-supply and no file metadata.'
      );
    }
    return { ...selector.data, entryKind: 'directory', relativePath, requestId, sandboxId, slot };
  }
  if (
    value.entryKind !== 'file' ||
    typeof value.executable !== 'boolean' ||
    (value.executable && slot !== 'worker-supply')
  ) {
    throw effectTransportError(400, 'NanoHost file import kind or executable flag is invalid.');
  }
  const bodyValue = value.body;
  const body = Buffer.isBuffer(bodyValue)
    ? bodyValue
    : bodyValue instanceof Uint8Array
      ? Buffer.from(bodyValue)
      : null;
  const byteLength = readCanonicalByteLength(value.byteLength);
  const sha256 = readSha256(value.sha256);
  const source = value.source;
  if (source !== undefined) {
    if (
      bodyValue !== undefined ||
      !source ||
      typeof source !== 'object' ||
      Object.keys(source).length !== 1 ||
      typeof (source as NanoHostFileImportSource).open !== 'function'
    )
      throw effectTransportError(400, 'NanoHost import source is invalid.');
    return {
      ...selector.data,
      entryKind: 'file',
      executable: value.executable,
      source: source as NanoHostFileImportSource,
      ...(providerBinding ? { providerBinding } : {}),
      byteLength,
      relativePath,
      requestId,
      sandboxId,
      sha256,
      slot,
    };
  }
  if (
    !body ||
    body.byteLength !== byteLength ||
    `sha256:${createHash('sha256').update(body).digest('hex')}` !== sha256
  )
    throw effectTransportError(409, 'NanoHost import bytes do not match their identity.');
  return {
    ...selector.data,
    body,
    ...(providerBinding ? { providerBinding } : {}),
    byteLength,
    entryKind: 'file',
    executable: value.executable,
    relativePath,
    requestId,
    sandboxId,
    sha256,
    slot,
  };
}

/**
 * Reads one bounded internal lineage identity without accepting path syntax.
 * @param value Candidate identity value.
 * @param name Diagnostic identity class.
 * @returns Validated identity.
 * @throws A 400 transport error for invalid input.
 */
function readBoundedIdentity(value: unknown, name: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 4096 ||
    value.includes('/') ||
    value.includes('\\') ||
    [...value].some((character) => (character.codePointAt(0) ?? 0) <= 31)
  ) {
    throw effectTransportError(400, `NanoHost file-data ${name} identity is invalid.`);
  }
  return value;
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

/**
 * Requires one raw result to match its accepted path-only export command.
 * @param pending Accepted pending export.
 * @param metadata Verified raw result metadata.
 * @throws A 409 or 413 transport error when lineage, proof, or bounds disagree.
 */
function requirePendingFileExport(
  pending: PendingNanoHostEffect,
  metadata: NanoHostFileResultIdentity & { readonly requestId: string }
): void {
  if (!pending.accepted || pending.requestId !== metadata.requestId || !pending.command) {
    throw effectTransportError(409, 'NanoHost file export is not the accepted pending command.');
  }
  if (
    pending.command.slot !== metadata.slot ||
    pending.command.relativePath !== metadata.relativePath ||
    (pending.command.purpose !== 'artifact-submission' &&
      pending.command.terminalBarrierProved !== true)
  ) {
    throw effectTransportError(409, 'NanoHost file export metadata disagrees with its command.');
  }
  const maximum = readCanonicalByteLength(pending.command.maxByteLength);
  if (metadata.byteLength > maximum) {
    throw effectTransportError(413, 'NanoHost file export exceeds its bound.');
  }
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
    throw effectTransportError(500, 'NanoHost file export staging failed.');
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
  } catch {
    throw effectTransportError(400, 'NanoHost file-data relative path is invalid.');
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
function effectTransportError(status: 400 | 403 | 409 | 413 | 500 | 503, message: string): Error {
  return Object.assign(new Error(message), { status });
}

/**
 * Sends and closes one rejected native H2 stream before an invalid surplus body can be admitted.
 *
 * @param environment Native Hono Node adapter bindings for the accepted physical connection.
 * @param status Exact private transport rejection status.
 * @returns Adapter sentinel response proving the native response was already sent.
 */
function closeRejectedNativeFileStream(environment: unknown, status: 409): Response {
  const bindings = environment as
    | {
        readonly incoming?: {
          readonly stream?: {
            readonly closed: boolean;
            readonly destroyed: boolean;
            close(code?: number): void;
          };
        };
        readonly outgoing?: { end(): void; writeHead(status: number, headers: object): void };
      }
    | undefined;
  if (!bindings?.outgoing || !bindings.incoming?.stream) {
    return privateEffectError(effectTransportError(status, 'NanoHost file export retry rejected.'));
  }
  const stream = bindings.incoming.stream;
  bindings.outgoing.writeHead(status, { 'content-length': '0' });
  bindings.outgoing.end();
  // Reset the unread request body on the next turn: Node 26 drops the queued status frame when
  // the stream closes in the same turn as end().
  setImmediate(() => {
    if (!stream.closed && !stream.destroyed) stream.close(0);
  });
  // A plain `new Response` takes the adapter's cached path, which ignores the already-sent marker
  // and writes a second head.
  return RESPONSE_ALREADY_SENT;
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

/** Reads one bounded JSON object without accepting control-plane bulk bytes. */
async function readBoundedJsonObject(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (Buffer.byteLength(text, 'utf8') > CONTROL_BODY_MAX_BYTES) {
    throw new Error('NanoHost effect body exceeds its bound.');
  }
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('NanoHost effect body must be a JSON object.');
  }
  return value as Record<string, unknown>;
}

/** Reads collection control bytes within the owner ceiling and rejects duplicate decoded core keys. */
async function readWorkspaceCollectionJson(
  request: Request,
  signal?: AbortSignal,
  identified?: (requestId: string) => void
): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error('Workspace collection result body is absent.');
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 512 * 1024) throw new Error('Workspace collection result exceeds its bound.');
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  signal?.throwIfAborted();
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Workspace collection result must be an object.');
  const rootCore = new Set([
    'requestId',
    'outcome',
    'cause',
    'head',
    'previousHead',
    'acceptedBase',
    'unstable',
  ]);
  const pairCore = new Set(['tree', 'manifest']);
  const frames: Array<{
    object: boolean;
    expectKey: boolean;
    field: string | null;
    core: Set<string> | null;
    seen: Set<string> | null;
  }> = [];
  // jsonc-parser declares SyntaxKind as an ambient const enum, unavailable with verbatimModuleSyntax. These are its fixed scanner codes, not a new wire vocabulary.
  const SyntaxKind = {
    OpenBraceToken: 1,
    CloseBraceToken: 2,
    OpenBracketToken: 3,
    CloseBracketToken: 4,
    CommaToken: 5,
    StringLiteral: 10,
    EOF: 17,
  } as const;
  let duplicateCore = false;
  let duplicateRequest = false;
  const scanner = createScanner(text, true);
  for (let token = scanner.scan(); token !== SyntaxKind.EOF; token = scanner.scan()) {
    const parent = frames.at(-1);
    if (token === SyntaxKind.OpenBraceToken || token === SyntaxKind.OpenBracketToken) {
      const core =
        frames.length === 0
          ? rootCore
          : frames.length === 1 &&
              parent?.field &&
              ['head', 'previousHead', 'acceptedBase'].includes(parent.field)
            ? pairCore
            : null;
      if (parent) parent.field = null;
      frames.push({
        object: token === SyntaxKind.OpenBraceToken,
        expectKey: true,
        field: null,
        core,
        seen: core ? new Set() : null,
      });
    } else if (token === SyntaxKind.CloseBraceToken || token === SyntaxKind.CloseBracketToken)
      frames.pop();
    else if (token === SyntaxKind.CommaToken && parent?.object) parent.expectKey = true;
    else if (token === SyntaxKind.StringLiteral && parent?.object && parent.expectKey) {
      const name = scanner.getTokenValue();
      parent.expectKey = false;
      parent.field = name;
      if (parent.core?.has(name)) {
        if (parent.seen?.has(name)) {
          duplicateCore = true;
          if (frames.length === 1 && name === 'requestId') duplicateRequest = true;
        }
        parent.seen?.add(name);
      }
    }
  }
  const result = value as Record<string, unknown>;
  if (!duplicateRequest && typeof result.requestId === 'string') identified?.(result.requestId);
  if (duplicateCore) throw new Error('Workspace collection result duplicates a core member.');
  return result;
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

/** Admits effect fields used for legacy receipt identity. */
function readNanoHostEffectResult(
  operation: NanoHostEffectOperation,
  result: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  if (Object.hasOwn(result, 'failureCode')) {
    if (
      ['digest', 'state', 'sandboxId', 'accepted', 'integrationReady'].some((name) =>
        Object.hasOwn(result, name)
      )
    )
      throw effectTransportError(409, 'NanoHost effect failure conflicts with success fields.');
    return resultFields(result, ['requestId', 'failureCode']);
  }
  switch (operation) {
    case 'reference.import':
      return resultFields(result, [
        'requestId',
        'byteLength',
        'reference',
        'credentialProtection',
        'providerProtection',
      ]);
    case 'file.export':
      return resultFields(result, ['requestId', 'state', 'reasonCode']);
    case 'storage.purge':
      return resultFields(result, ['requestId', 'state', 'storageRef']);
    case 'storage.inspect': {
      const core = resultFields(result, [
        'requestId',
        'attachment',
        'capacity',
        'layoutDigest',
        'scopeDigest',
        'state',
        'storageRef',
        'targets',
      ]);
      if (core.attachment !== null && core.attachment !== undefined) {
        const attachment = resultFields(core.attachment, ['generation', 'sandboxId']);
        if (!isEntityId('sbxi', attachment.sandboxId))
          throw effectTransportError(
            409,
            'NanoHost storage attachment has an invalid Sandbox identity.'
          );
        core.attachment = attachment;
      }
      core.capacity = resultFields(core.capacity, ['availableBytes', 'totalBytes']);
      if (Array.isArray(core.targets))
        core.targets = core.targets.map((target) =>
          resultFields(target, ['initialized', 'target', 'volumeRef'])
        );
      return core;
    }
    case 'workspace.collect':
      // Its existing wire reader already admitted the collection core above.
      return { ...result };
  }
}

/** Selects only known descriptive fields without inventing missing required values. */
function resultFields(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw effectTransportError(409, 'NanoHost effect result object is invalid.');
  return Object.fromEntries(Object.entries(value).filter(([name]) => fields.includes(name)));
}
