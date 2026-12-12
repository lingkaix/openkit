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
import {
  AgentEnvironmentDockerfileInputSchema,
  DOCKERFILE_INPUT_MAX_BYTES,
  WorkerCredentialBindingsSchema,
} from '@openkit/config-schema';
import type { NanoHostCleanupCarriage } from '@openkit/protocol';
import {
  type ActorRef,
  ActorRefSchema,
  isEntityId,
  REFERENCE_IMPORT_SELECTOR_HEADERS,
  SandboxAttachmentSelectorSchema,
  SandboxPhysicalStopResultSchema,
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
} from '@openkit/worker-protocol';
import type { Context as TelemetryContext } from '@opentelemetry/api';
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
  readExecutionJournalInvocation,
} from './execution-journal.js';
import {
  CoreIdleDeleteReceiptSchema,
  type ExecutionJournalIntent,
  type ExecutionJournalSpan,
  type ExecutionStepRef,
} from './execution-step-journal.js';
import { commandInputHash } from './idempotent-command.js';
import {
  CREATE_RECEIPT_REPORT_MAX_BYTES,
  CreateReceiptLiveResultSchema,
  type CreateReceiptOutcome,
  CreateReceiptPollSchema,
  type CreateReceiptRecoveryLookup,
  CreateReceiptReportSchema,
  liveCreateReceiptOutcome,
  NanoHostSha256Schema,
  type ReadCreateReceiptRecovery,
} from './nanohost-create-receipt.js';
import { nanoHostIncarnationIdFromBackendSessionId } from './nanohost-effect-identity.js';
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
  getNanoHostRuntimeTarget,
  isNanoHostReadyObservation,
  NanoHostCleanupFencePendingError,
  requireNanoHostPhysicalEpoch,
  requireStoredNanoHostPhysicalEpoch,
} from './nanohost-runtime-target.js';
import { WorkerProviderEffectIntentSchema } from './provider-credential-binding.js';
import {
  BackendSessionRefusal,
  listWorkerBackendSessions,
} from './worker-backend-session-records.js';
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
  WorkerImageSettlementIdentitySchema,
  WorkerImageSettlementSchema,
} from './worker-image-settlements.js';
import {
  projectWorkerReleaseIdentity,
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

/** Closed NanoHost-owned runtime effect vocabulary. */
export const NANO_HOST_EFFECT_OPERATIONS = [
  'sandbox.create',
  'sandbox.delete',
  'bridge.open',
  'bridge.close',
  'image.acquire',
  'image.build',
  'image.inspect',
  'storage.inspect',
  'storage.purge',
  'file.export',
  'reference.import',
  'workspace.collect',
] as const;

/** Complete owned key set for the authority-bearing sandbox create instruction. */
const SANDBOX_CREATE_INPUT_KEYS = [
  'backendSessionId',
  'credentialBindings',
  'environment',
  'imageDigest',
  'incarnationId',
  'leaseId',
  'packageSnapshotId',
  'policyIntent',
  'requestId',
  'sandboxId',
  'storage',
] as const;

/** One fixed NanoHost-owned runtime effect operation. */
export type NanoHostEffectOperation = (typeof NANO_HOST_EFFECT_OPERATIONS)[number];

/** Definite local refusal of this exact effect before it enters the transport queue. */
export class NanoHostEffectNotEnqueuedError extends Error {
  /** Creates a correlated refusal; timeouts and transport failures never use this proof. */
  public constructor(
    public readonly operation: NanoHostEffectOperation,
    public readonly requestId: string,
    message = `NanoHost effect ${operation} already has a pending command.`
  ) {
    super(message);
  }
}

/** Exact private command/result paths for the closed NanoHost effect vocabulary. */
const NANO_HOST_EFFECT_PATHS = {
  'workspace.collect': {
    command: '/api/nanohost/transport/effects/workspace.collect',
    result: '/api/nanohost/transport/effects/workspace.collect/result',
  },
  'bridge.close': {
    command: '/api/nanohost/transport/effects/bridge.close',
    result: '/api/nanohost/transport/effects/bridge.close/result',
  },
  'bridge.open': {
    command: '/api/nanohost/transport/effects/bridge.open',
    result: '/api/nanohost/transport/effects/bridge.open/result',
  },
  'file.export': {
    command: '/api/nanohost/transport/effects/file.export',
    result: '/api/nanohost/transport/effects/file.export/result',
  },
  'image.acquire': {
    command: '/api/nanohost/transport/effects/image.acquire',
    result: '/api/nanohost/transport/effects/image.acquire/result',
  },
  'image.build': {
    command: '/api/nanohost/transport/effects/image.build',
    result: '/api/nanohost/transport/effects/image.build/result',
  },
  'image.inspect': {
    command: '/api/nanohost/transport/effects/image.inspect',
    result: '/api/nanohost/transport/effects/image.inspect/result',
  },
  'reference.import': {
    command: '/api/nanohost/transport/effects/reference.import',
    result: '/api/nanohost/transport/effects/reference.import/result',
  },
  'sandbox.create': {
    command: '/api/nanohost/transport/effects/sandbox.create',
    result: '/api/nanohost/transport/effects/sandbox.create/result',
  },
  'sandbox.delete': {
    command: '/api/nanohost/transport/effects/sandbox.delete',
    result: '/api/nanohost/transport/effects/sandbox.delete/result',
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
  /** Private preparation lineage; never copied into a command body. */
  readonly imageSettlement?: WorkerImageSettlementIdentity;
  /** Authenticated administrative provenance and current authorization; never carried on the wire. */
  readonly imageExecution?: {
    readonly actor: Readonly<ActorRef>;
    readonly workId: string;
    readonly authorize: () => boolean;
  };
  /** Prepares the original owner's proof and returns its synchronous first-write recheck. */
  readonly beforeDelivery?: (() => (() => void) | Promise<() => void>) | undefined;
  /** Holds HTTP acknowledgement until the original server idle Delete receipt commits. */
  readonly idleDeleteReceiptRequired?: true;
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

/** One exact accepted cleanup identity reconstructed without replay authority. */
interface NanoHostCleanupResultOnlyExpectation {
  readonly imageSettlement?: never;
  readonly kind: 'bridge.close' | 'sandbox.delete';
  /** Immutable origin of the physical cleanup target. */
  readonly originPhysicalEpoch: string;
  readonly requestId: string;
  readonly idleDeleteReceiptRequired?: true;
  /** Consumes the retained result only on the original recovery transport pin. */
  readonly cleanupTarget?: NanoHostCleanupTarget;
  /** Settles a poll-first unknown only under this exact registered target pin. */
  readonly consumeUnknown?: () => Promise<void>;
  /** Existing owning journal must consume this exact recovered result before HTTP acknowledgement. */
  readonly consumeResult?: (result: Readonly<Record<string, unknown>>) => Promise<void>;
}

/** One exact accepted preparation-image identity reconstructed without replay authority. */
interface NanoHostImageResultOnlyExpectation {
  /** Immutable provenance reconstructed from the authored preparation candidate. */
  readonly imageSettlement?: WorkerImageSettlementIdentity;
  readonly kind: 'image.acquire' | 'image.build';
  readonly originPhysicalEpoch?: never;
  readonly requestId: string;
}

/** One exact accepted effect identity reconstructed without replay authority. */
export type NanoHostResultOnlyExpectation =
  | NanoHostCleanupResultOnlyExpectation
  | NanoHostImageResultOnlyExpectation;

/** One exact retained result matched to its reconstructed effect identity. */
export interface NanoHostResultOnlySettlement {
  readonly kind: NanoHostResultOnlyExpectation['kind'];
  readonly result: unknown;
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
function assertOriginalEffectIngress(
  readiness: NanoHostPhysicalReadiness,
  operation: NanoHostEffectOperation,
  requestId: string,
  command: Readonly<Record<string, unknown>>,
  cleanupCarriage?: Pick<NanoHostCleanupCarriage, 'assertCurrent'>
): void {
  const incarnationId = command.incarnationId;
  if (
    !isEntityId('sbxi', incarnationId) ||
    !['sandbox.create', 'sandbox.delete', 'bridge.open', 'bridge.close'].includes(operation)
  )
    return;
  const owner = readiness.runtimeTarget.nativeStorage?.owner;
  if (!owner) return;
  const read = owner.readIngressSealed(incarnationId);
  if (read.state !== 'ready') throw new NanoHostEffectNotEnqueuedError(operation, requestId);
  if (!read.value) return;
  // The carriage admits only its exact first command or the Delete that follows it, once.
  if (cleanupCarriage) {
    cleanupCarriage.assertCurrent();
    return;
  }
  if (
    readiness.runtimeTarget.coreDb.sqlite
      .prepare('SELECT state FROM control_execution_steps WHERE execution_id = ? AND step_id = ?')
      .pluck()
      .get(`idle-cleanup:${requestId}`, `effect:${requestId}`) === 'intent'
  )
    return;
  throw new NanoHostEffectNotEnqueuedError(
    operation,
    requestId,
    'Original NanoHost incarnation no longer admits commands.'
  );
}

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

/** Retained exact Delete can be read on a later connection, never carried there. */
function matchesCleanupResultTarget(
  target: NanoHostCleanupTarget,
  ready: NanoHostPhysicalReadiness,
  operation: NanoHostEffectOperation,
  result: Readonly<Record<string, unknown>>
): boolean {
  if (matchesCleanupTarget(target, ready)) return true;
  return (
    operation === 'sandbox.delete' &&
    result.state === 'deleted' &&
    result.proofKind === 'exact' &&
    result.originPhysicalEpoch === target.physicalEpoch &&
    result.observingPhysicalEpoch === target.physicalEpoch &&
    ready.connectionGeneration > target.connectionGeneration &&
    matchesCleanupTarget({ ...target, connectionGeneration: ready.connectionGeneration }, ready)
  );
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

/** Exact bytes and metadata held by the accepted build until first input carriage. */
interface NanoHostImageBuildInput {
  readonly body: Buffer;
  readonly byteLength: number;
  readonly requestId: string;
  readonly sha256: string;
}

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
  /** Awaits one retained result without storing or dispatching its command. */
  expectResultOnly?(
    expectations: readonly NanoHostResultOnlyExpectation[]
  ): Promise<NanoHostResultOnlySettlement>;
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
  /** Exchanges a bounded page of Create receipt keys on the authoritative connection. */
  pollCreateReceipts?(
    physicalConnection: object,
    body: unknown
  ): Promise<Record<string, unknown> | null>;
  /** Consumes only the exact lookup keys requested on this connection. */
  reportCreateReceipts?(physicalConnection: object, body: unknown): Promise<void>;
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
  /** Returns one accepted image build's exact retained Dockerfile bytes once. */
  imageBuildInput(
    physicalConnection: object,
    request: Request,
    recheckAdmission: () => void,
    send: SendEffectCarriage<NanoHostImageBuildInput>
  ): Promise<void>;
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
  readonly idleDeleteReceiptRequired?: true;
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
  imageSettlement?: WorkerImageSettlementIdentity;
  imageSettlementDeferred?: boolean;
  /** Selected administrative acquisition only; lifecycle removal cannot erase its uncertain intent. */
  imageExecution?: {
    readonly ref: ExecutionStepRef;
    readonly authorize: () => boolean;
    readonly abandon: (accepted: boolean) => Promise<void>;
    /** Process-local wake-up only; never transported or treated as execution authority. */
    readonly deadlineMonotonicNano: bigint;
    readonly deadlineUnixNano: bigint;
    timer?: ReturnType<typeof setTimeout>;
  };
  acceptedConnection?: object;
  acceptedGeneration?: number;
  createConsumption?: { readonly key: string; readonly done: Promise<void> };
  command: Readonly<Record<string, unknown>> | null;
  /** Completes the current waiter; an ended cleanup producer can hand off to result-only inspection. */
  reject: (error: Error) => void;
  readonly requestId: string;
  resolve: (result: unknown) => void;
  accepted: boolean;
  imageBuildInputServed?: boolean;
  /** Original physical Epoch. An authorized stop observation can use an authenticated successor. */
  originPhysicalEpoch?: string;
  resultOnlyGroup?: NanoHostResultOnlyGroup;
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
      pending.operation === operation &&
      ((!pending.resultOnlyGroup && !pending.preparingResultOnly) || pending.command)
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
interface NanoHostResultOnlyGroup {
  consumption?: NanoHostResultConsumption;
  readonly expectations: readonly NanoHostResultOnlyExpectation[];
}

/** Joins only an exact cleanup slot whose original producer allowance has ended. */
function canAdoptCleanupResult(
  expectations: readonly NanoHostResultOnlyExpectation[],
  expectation: NanoHostResultOnlyExpectation,
  pending: PendingNanoHostEffect
): boolean {
  return (
    expectations.length === 1 &&
    (expectation.kind === 'bridge.close' || expectation.kind === 'sandbox.delete') &&
    pending.accepted &&
    pending.signal?.aborted === true &&
    pending.resultOnlyGroup === undefined &&
    pending.consumption === undefined &&
    pending.requestId === expectation.requestId &&
    pending.originPhysicalEpoch === expectation.originPhysicalEpoch &&
    (expectation.cleanupTarget
      ? !!pending.cleanupTarget &&
        sameCleanupTarget(expectation.cleanupTarget, pending.cleanupTarget)
      : !pending.cleanupTarget)
  );
}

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

  type ReceiptQuery = {
    readonly lookup: CreateReceiptRecoveryLookup | PendingNanoHostEffect;
    readonly attemptId: string;
    unresolved: boolean;
    settled: boolean;
  };
  const receiptQueries = new WeakMap<object, Map<string, ReceiptQuery>>();

  /** Rechecks current transport and the originally pinned receipt store together. */
  function requireEffectReadiness(physicalConnection: object): NanoHostPhysicalReadiness {
    const readiness = readyPhysicalConnections.get(physicalConnection);
    if (!readiness) throw effectTransportError(409, 'NanoHost effect readiness is unavailable.');
    assertCurrentCarriage(physicalConnection, readiness);
    refreshHostLeaseTimer(readiness.runtimeTarget, new Date().toISOString());
    return readiness;
  }

  /** Acknowledges only the original local consumer and does not wait for another Host effect. */
  async function acceptCreateReceipt(
    physicalConnection: object,
    readiness: NanoHostPhysicalReadiness,
    pending: PendingNanoHostEffect,
    outcome: CreateReceiptOutcome
  ): Promise<void> {
    const consume = pending.consumeResult;
    if (!consume) throw effectTransportError(409, 'NanoHost Create receipt has no local consumer.');
    const occurrence = effectOccurrenceKey('sandbox.create', pending.requestId);
    assertCurrentCarriage(physicalConnection, readiness);
    const value =
      outcome.kind === 'created'
        ? {
            state: 'created',
            outcomeDigest: outcome.outcomeDigest,
            receiptPhysicalEpoch: readiness.physicalEpoch,
          }
        : {
            failureCode: 'effect_failed',
            storageEvidence: outcome.storageEvidence,
            outcomeDigest: outcome.outcomeDigest,
            receiptPhysicalEpoch: readiness.physicalEpoch,
          };
    const key = JSON.stringify(value);
    if (pending.createConsumption && pending.createConsumption.key !== key)
      throw effectTransportError(409, 'NanoHost Create receipt conflicts with consumption.');
    if (!pending.createConsumption && pendingEffects.get(occurrence) !== pending)
      throw effectTransportError(409, 'NanoHost Create receipt has no original occurrence.');
    pending.createConsumption ??= {
      key,
      done: Promise.resolve().then(() => {
        assertCurrentCarriage(physicalConnection, readiness);
        if (pendingEffects.get(occurrence) !== pending)
          throw effectTransportError(409, 'NanoHost Create receipt has no original occurrence.');
        return consume(value);
      }),
    };
    const consumption = pending.createConsumption;
    try {
      await consumption.done;
    } catch (error) {
      if (pending.createConsumption === consumption) delete pending.createConsumption;
      throw error;
    }
    assertCurrentCarriage(physicalConnection, readiness);
    if (pendingEffects.get(occurrence) !== pending) return;
    await removePendingEffectGroup(pendingEffects, 'sandbox.create', pending);
    if (
      outcome.kind === 'effect_failed' ||
      readiness.physicalEpoch !== pending.originPhysicalEpoch
    ) {
      pending.reject(effectTransportError(409, 'NanoHost Create cannot continue this Turn.'));
    } else {
      pending.resolve(value);
    }
  }

  return {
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
          if (request.imageSettlement) {
            WorkerImageSettlementIdentitySchema.parse(request.imageSettlement);
            if (!input.coreDb || !['image.acquire', 'image.build'].includes(operation)) {
              throw new Error('Preparation image settlement is unavailable for this effect.');
            }
            const readiness = originalReadiness;
            const known = await afterAdmittedNanoHostAcknowledgement(
              readiness?.runtimeTarget.nativeStorage,
              () => readPreparedImageSettlement(readiness, requestId),
              request.signal
            );
            if (known)
              return settledImageResult(known, request.imageSettlement, requestId, operation);
            // New carriage needs the original Core decision and a Native settlement ACK.
            requireImageDecidingStorage();
          }
          const liveFileExport =
            operation === 'file.export' && request.input.purpose === 'artifact-submission';
          if (
            holdFirstCarriage &&
            !(request.signal && Number.isFinite(request.deliveryDeadlineUnixMs)) &&
            !request.imageSettlement &&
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
          } else if (operation === 'image.build') {
            command = requireImageBuildCommand(request.input, requestId);
          } else if (operation === 'bridge.open') {
            command = requireBridgeOpenCommand(request.input, requestId);
          } else if (operation === 'workspace.collect') {
            command = WorkspaceCollectCommandSchema.parse({ ...request.input, requestId });
            if (Buffer.byteLength(JSON.stringify(command)) > 512 * 1024)
              throw effectTransportError(413, 'Workspace collection command is too large.');
          } else if (operation === 'file.export') {
            command = requireFileExportCommand(request.input, requestId);
          } else if (operation === 'image.inspect') {
            command = requireImageInspectCommand(request.input, requestId);
          } else if (operation === 'storage.inspect' || operation === 'storage.purge') {
            command = requireStorageCommand(request.input, requestId);
          } else {
            const allowed: readonly string[] =
              operation === 'sandbox.create'
                ? SANDBOX_CREATE_INPUT_KEYS
                : operation === 'image.acquire'
                  ? [
                      'backendSessionId',
                      'imageReference',
                      'leaseId',
                      'packageSnapshotId',
                      'requestId',
                    ]
                  : [
                      'backendSessionId',
                      'incarnationId',
                      'leaseId',
                      'packageSnapshotId',
                      'requestId',
                      'sandboxId',
                      ...(operation === 'bridge.close' ? ['attachmentGeneration'] : []),
                    ];
            if (Object.keys(request.input).some((key) => !allowed.includes(key))) {
              throw effectTransportError(400, 'NanoHost effect command contains an unowned field.');
            }
            if (
              operation === 'sandbox.create' ||
              operation === 'sandbox.delete' ||
              operation === 'bridge.close'
            ) {
              const { incarnationId, sandboxId, backendSessionId, attachmentGeneration } =
                request.input;
              if (
                !isEntityId('sbxi', incarnationId) ||
                backendSessionId !== incarnationId ||
                incarnationId !== sandboxId ||
                (operation === 'bridge.close' &&
                  (typeof attachmentGeneration !== 'number' ||
                    !Number.isSafeInteger(attachmentGeneration) ||
                    attachmentGeneration <= 0))
              ) {
                throw effectTransportError(400, 'NanoHost Sandbox command scope is invalid.');
              }
            }
            command = { ...request.input, requestId };
          }
          if (holdFirstCarriage && request.imageSettlement && operation === 'image.build')
            throw new NanoHostEffectNotEnqueuedError(
              operation,
              requestId,
              'NanoHost effect first carriage is held.'
            );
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
          assertOriginalEffectIngress(
            readiness,
            operation,
            requestId,
            command,
            request.cleanupCarriage
          );
          let imageExecution: PendingNanoHostEffect['imageExecution'];
          if (operation === 'image.acquire' && request.imageSettlement) {
            const coreDb = input.coreDb!;
            const provenance = request.imageExecution;
            if (!provenance || !provenance.authorize())
              throw new Error('Image execution provenance is unavailable.');
            const actor = ActorRefSchema.parse(provenance.actor);
            const workId = z.string().min(1).parse(provenance.workId);
            const previous = coreDb.sqlite
              .prepare(`SELECT execution_id, step_id FROM control_execution_steps
              WHERE json_extract(invocation_json, '$.carriage.operation') = 'image.acquire'
              AND json_extract(invocation_json, '$.carriage.requestId') = ?
              AND json_extract(control_json, '$.kind') = 'resolve-setup'`)
              .all(requestId) as { execution_id: string; step_id: string }[];
            if (previous.length !== 0) {
              if (previous.length !== 1) throw new WorkerImageSettlementConflict();
              const original = previous[0]!;
              await abandonImageExecution(
                coreDb,
                {
                  execution: { owner: { kind: 'server' }, executionId: original.execution_id },
                  stepId: original.step_id,
                },
                true
              );
              throw new Error(
                'Image intent already exists; only result reconciliation is permitted.'
              );
            }
            // Existing intents above remain result-only, even when new carriage is held.
            if (holdFirstCarriage)
              throw new NanoHostEffectNotEnqueuedError(
                operation,
                requestId,
                'NanoHost effect first carriage is held.'
              );
            const executionId = randomUUID();
            const stepId = randomUUID();
            const invocationId = randomUUID();
            const rootSpan = imageExecutionSpan(
              randomBytes(16).toString('hex'),
              'Core image preparation'
            );
            const bindingRef = `nanohost-target/v1:${readiness.runtimeTarget.deploymentId}:${readiness.runtimeTarget.targetId}:${readiness.connectionGeneration}:${originPhysicalEpoch}`;
            const fingerprint = commandInputHash({
              candidate: request.imageSettlement,
              input: request.input,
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
              carriage: { operation, requestId, sequence: null, bindingRef },
              control: {
                definitionVersion: CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
                kind: 'resolve-setup',
                target: {
                  backendKind: 'nanohost',
                  targetId: readiness.runtimeTarget.targetId,
                  allocationRef: null,
                },
                workId,
                operationId: null,
                attemptId: null,
                invocationId,
                actor,
                inputRefs: [
                  `artifact/v1:${request.imageSettlement.authoredArtifactId}:1:${request.imageSettlement.authoredContentDigest}`,
                  `image-input/v1:${request.imageSettlement.inputDigest}`,
                ],
                outputRefs: [],
                fingerprint,
                permittingDecisionRef: null,
                authorityRefs: [`turn/v1:${workId}`, bindingRef],
                retryDeclarationRef: CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
                retryPermitted: false,
                // Reuse the existing 15-minute registry acquisition ceiling (image_acquisition.rs),
                // measured from Core admission, including local wait. Native deadline carriage is a later cut.
                deadlineUnixNano: rootSpan.startTimeUnixNano + 900_000_000_000n,
                physicalFenceRefs: [],
              },
              span: {
                ...imageExecutionSpan(rootSpan.traceId, operation),
                parentSpanId: rootSpan.spanId,
              },
            };
            const admittedJson = await publishCoreJournal(coreDb, {
              kind: 'image-intent',
              intentJson: encodeExecutionJournalValue(intent),
              processWitness: executionJournalProcessWitness(),
              target: {
                targetId: readiness.runtimeTarget.targetId,
                identityId: readiness.runtimeTarget.identityId,
                deploymentId: readiness.runtimeTarget.deploymentId,
                connectionGeneration: readiness.connectionGeneration,
                physicalEpoch: originPhysicalEpoch,
              },
            });
            if (admittedJson === null) throw new Error('Image intent acknowledgement is missing.');
            const admitted = decodeExecutionJournalInvocation(admittedJson);
            let deliverable: boolean;
            try {
              deliverable =
                provenance.authorize() &&
                currentReadiness === readiness &&
                requireCurrentReadiness(readiness) === originPhysicalEpoch &&
                pendingEffects.get(key) === preparing;
            } catch (cause) {
              await abandonImageExecution(coreDb, admitted.ref, false);
              throw cause;
            }
            if (!deliverable) {
              await abandonImageExecution(coreDb, admitted.ref, false);
              throw new Error('Image execution provenance is unavailable.');
            }
            imageExecution = {
              ref: admitted.ref,
              authorize: provenance.authorize,
              abandon: (accepted) => abandonImageExecution(coreDb, admitted.ref, accepted),
              deadlineUnixNano: admitted.control.deadlineUnixNano!,
              deadlineMonotonicNano:
                admitted.clock.admittedMonotonicNano +
                admitted.control.deadlineUnixNano! -
                admitted.clock.admittedUnixNano,
            };
          }
          if (
            request.signal?.aborted ||
            (deliveryDeadlineUnixMs !== undefined && deliveryDeadlineUnixMs <= Date.now())
          ) {
            if (imageExecution) await imageExecution.abandon(false);
            throw new NanoHostEffectNotEnqueuedError(operation, requestId);
          }
          if (request.cleanupCarriage) {
            const { target } = request.cleanupCarriage;
            if (
              (operation !== 'bridge.close' && operation !== 'sandbox.delete') ||
              !matchesCleanupTarget(target, readiness)
            )
              throw new NanoHostEffectNotEnqueuedError(operation, requestId);
            // There is no await between claiming the continuation and queueing the command.
            request.cleanupCarriage.assertCurrent();
            request.cleanupCarriage.admit({ kind: operation, requestId });
          }
          return new Promise<unknown>((resolve, reject) => {
            const collectionAbort =
              operation === 'workspace.collect' ? new AbortController() : undefined;
            pendingEffects.set(key, {
              operation,
              telemetryContext: captureTelemetryContext(),
              ...(request.cleanupCarriage
                ? {
                    cleanupTarget: request.cleanupCarriage.target,
                    cleanupCarriage: request.cleanupCarriage,
                  }
                : {}),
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
              ...(request.idleDeleteReceiptRequired ? { idleDeleteReceiptRequired: true } : {}),
              consumeResult: request.consumeResult,
              ...(request.imageSettlement ? { imageSettlement: request.imageSettlement } : {}),
              ...(imageExecution ? { imageExecution } : {}),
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
                    if (operation === 'image.acquire' || operation === 'image.build') {
                      pending.reject(new NanoHostEffectNotEnqueuedError(operation, requestId));
                      return;
                    }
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
            if (imageExecution) {
              const journal = imageExecution;
              const pending = pendingEffects.get(key)!;
              const wallRemaining = journal.deadlineUnixNano - BigInt(Date.now()) * 1_000_000n;
              const monotonicRemaining = journal.deadlineMonotonicNano - process.hrtime.bigint();
              const remaining =
                wallRemaining < monotonicRemaining ? wallRemaining : monotonicRemaining;
              journal.timer = setTimeout(
                async () => {
                  if (pendingEffects.get(key) !== pending) return;
                  try {
                    if (!pending.accepted)
                      await removePendingEffectGroup(pendingEffects, operation, pending);
                    else await journal.abandon(true);
                    pending.reject(
                      new Error(
                        'Image acquisition deadline ended; result-only reconciliation is required.'
                      )
                    );
                  } catch {
                    // Retain the intent and pending exclusion when its outcome cannot be committed.
                    pending.reject(new WorkerImageSettlementDeferred());
                  }
                },
                Math.max(0, Number(remaining / 1_000_000n))
              );
              journal.timer.unref();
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

    expectResultOnly(expectations) {
      if (
        expectations.length === 0 ||
        expectations.length > NANO_HOST_EFFECT_OPERATIONS.length ||
        new Set(expectations.map(({ kind }) => kind)).size !== expectations.length ||
        new Set(expectations.map(({ requestId }) => requestId)).size !== expectations.length
      ) {
        throw new Error('NanoHost result-only expectations are empty, duplicate, or unbounded.');
      }
      for (const expectation of expectations) {
        const cleanupExpectation =
          expectation.kind === 'bridge.close' || expectation.kind === 'sandbox.delete';
        if (cleanupExpectation !== (expectation.originPhysicalEpoch !== undefined)) {
          throw new Error('NanoHost result-only physical Epoch origin is invalid.');
        }
        if (cleanupExpectation) {
          requireStoredNanoHostPhysicalEpoch(expectation.originPhysicalEpoch);
        }
        if (!expectation.imageSettlement) continue;
        WorkerImageSettlementIdentitySchema.parse(expectation.imageSettlement);
        if (!input.coreDb || !['image.acquire', 'image.build'].includes(expectation.kind)) {
          throw new Error('Preparation image settlement recovery is unavailable.');
        }
      }
      const cleanupExpectations = expectations.filter(
        (expectation): expectation is NanoHostCleanupResultOnlyExpectation =>
          expectation.kind === 'bridge.close' || expectation.kind === 'sandbox.delete'
      );
      if (
        cleanupExpectations.length !== 0 &&
        (cleanupExpectations.length !== expectations.length ||
          new Set(cleanupExpectations.map(({ originPhysicalEpoch }) => originPhysicalEpoch))
            .size !== 1)
      ) {
        throw new Error(
          'NanoHost result-only expectations must be one image group or one cleanup origin group.'
        );
      }
      const readRetainedResult = (): NanoHostResultOnlySettlement | undefined => {
        for (const expectation of expectations) {
          if (!expectation.imageSettlement) continue;
          const known = readPreparedImageSettlement(currentReadiness, expectation.requestId);
          if (known)
            return {
              kind: expectation.kind,
              result: settledImageResult(
                known,
                expectation.imageSettlement,
                expectation.requestId,
                expectation.kind
              ),
            };
        }
      };
      const retainedResult = readRetainedResult();
      if (retainedResult) return Promise.resolve(retainedResult);
      if (expectations.some(({ imageSettlement }) => imageSettlement))
        requireImageDecidingStorage();
      const validateOccurrences = () => {
        let additions = 0;
        for (const expectation of expectations) {
          const retained = pendingEffects.get(
            effectOccurrenceKey(expectation.kind, expectation.requestId)
          );
          const command = selectCommandEffect(pendingEffects, expectation.kind);
          if (!retained) additions += 1;
          if (
            !['bridge.close', 'image.acquire', 'image.build', 'sandbox.delete'].includes(
              expectation.kind
            ) ||
            !/^[0-9a-f]{64}$/.test(expectation.requestId) ||
            (retained
              ? !canAdoptCleanupResult(expectations, expectation, retained)
              : (command && !command.resultOnlyGroup) ||
                effectOccurrenceIsReserved(pendingEffects, expectation.requestId))
          ) {
            throw new Error(
              'NanoHost result-only expectation conflicts with current effect state.'
            );
          }
        }
        if (pendingEffects.size + additions > NANO_HOST_EFFECT_OPERATIONS.length)
          throw new Error('NanoHost result-only expectations exceed the pending effect bound.');
      };
      validateOccurrences();
      const register = () => {
        const retained = readRetainedResult();
        if (retained) return Promise.resolve(retained);
        validateOccurrences();
        const resultPromise = new Promise<NanoHostResultOnlySettlement>((resolve, reject) => {
          const group: NanoHostResultOnlyGroup = { expectations: [...expectations] };
          for (const expectation of expectations) {
            const retained = pendingEffects.get(
              effectOccurrenceKey(expectation.kind, expectation.requestId)
            );
            if (retained) {
              // Keep the exact accepted slot, command and original receipt consumer. Its
              // producer already ended; only its waiter changes, without renewed delivery.
              retained.reject = reject;
              retained.resolve = (value) => resolve(value as NanoHostResultOnlySettlement);
              retained.resultOnlyGroup = group;
              continue;
            }
            pendingEffects.set(effectOccurrenceKey(expectation.kind, expectation.requestId), {
              operation: expectation.kind,
              accepted: false,
              command: null,
              ...(expectation.imageSettlement
                ? { imageSettlement: expectation.imageSettlement }
                : {}),
              reject,
              requestId: expectation.requestId,
              ...('idleDeleteReceiptRequired' in expectation &&
              expectation.idleDeleteReceiptRequired
                ? { idleDeleteReceiptRequired: true as const }
                : {}),
              ...('consumeResult' in expectation
                ? { consumeResult: expectation.consumeResult }
                : {}),
              resolve: (value) => resolve(value as NanoHostResultOnlySettlement),
              resultOnlyGroup: group,
              ...(expectation.originPhysicalEpoch !== undefined
                ? { originPhysicalEpoch: expectation.originPhysicalEpoch }
                : {}),
              ...('cleanupTarget' in expectation && expectation.cleanupTarget
                ? { cleanupTarget: expectation.cleanupTarget }
                : {}),
            });
          }
        });
        void resultPromise.catch(() => undefined);
        return resultPromise;
      };
      if (
        input.coreDb &&
        expectations.some((value) => value.kind === 'image.acquire' && value.imageSettlement)
      ) {
        const reservations = new Map<string, PendingNanoHostEffect>();
        for (const expectation of expectations) {
          const key = effectOccurrenceKey(expectation.kind, expectation.requestId);
          const reservation: PendingNanoHostEffect = {
            operation: expectation.kind,
            requestId: expectation.requestId,
            preparingResultOnly: true,
            accepted: false,
            command: null,
            reject: () => {},
            resolve: () => {},
          };
          reservations.set(key, reservation);
          pendingEffects.set(key, reservation);
        }
        const releaseReservations = () => {
          for (const [key, reservation] of reservations)
            if (pendingEffects.get(key) === reservation) pendingEffects.delete(key);
        };
        return (async () => {
          try {
            for (const expectation of expectations) {
              if (expectation.kind !== 'image.acquire' || !expectation.imageSettlement) continue;
              const rows = input
                .coreDb!.sqlite.prepare(`SELECT execution_id, step_id FROM control_execution_steps
            WHERE json_extract(invocation_json, '$.carriage.operation') = 'image.acquire'
            AND json_extract(invocation_json, '$.carriage.requestId') = ?
            AND json_extract(control_json, '$.kind') = 'resolve-setup'`)
                .all(expectation.requestId) as { execution_id: string; step_id: string }[];
              if (rows.length > 1) throw new WorkerImageSettlementConflict();
              if (rows[0])
                await abandonImageExecution(
                  input.coreDb!,
                  {
                    execution: { owner: { kind: 'server' }, executionId: rows[0].execution_id },
                    stepId: rows[0].step_id,
                  },
                  true
                );
            }
            releaseReservations();
            return register();
          } finally {
            releaseReservations();
          }
        })();
      }
      return register();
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
      for (const candidate of [...pendingEffects.values()]) {
        assertPoll();
        const candidateOperation = candidate.operation;
        if (
          pendingEffects.get(effectOccurrenceKey(candidateOperation, candidate.requestId)) !==
            candidate ||
          !candidate.resultOnlyGroup ||
          candidate.originPhysicalEpoch === undefined ||
          candidate.originPhysicalEpoch === pollingPhysicalEpoch
        ) {
          continue;
        }
        await removePendingEffectGroup(pendingEffects, candidateOperation, candidate);
        candidate.reject(
          new Error(
            'NanoHost cleanup result-only origin physical Epoch is absent from the current coordinator.'
          )
        );
      }
      const priorConnectionEffects = [...pendingEffects.values()].filter(
        (candidate) =>
          candidate.operation !== 'sandbox.create' &&
          !(
            candidate.operation === 'file.export' &&
            candidate.originPhysicalEpoch !== undefined &&
            candidate.originPhysicalEpoch === pollingPhysicalEpoch
          ) &&
          !candidate.retirementInspection &&
          (candidate.resultOnlyGroup?.consumption ?? candidate.consumption)?.connection !==
            physicalConnection &&
          ((candidate.resultOnlyGroup && !completedEffectPollConnections.has(physicalConnection)) ||
            (candidate.accepted && candidate.acceptedConnection !== physicalConnection))
      );
      if (priorConnectionEffects.length > 0) {
        const mutatingOutcomeUnknown = priorConnectionEffects.some(
          (candidate) =>
            candidate.resultOnlyGroup || !isConnectionEphemeralEffect(candidate.operation)
        );
        const unknown = effectTransportError(
          409,
          mutatingOutcomeUnknown
            ? 'NanoHost accepted effect outcome is unknown; successor connection fenced.'
            : 'NanoHost accepted effect outcome is unknown after connection replacement.'
        );
        const rejectedResultOnlyGroups = new Set<NanoHostResultOnlyGroup>();
        for (const candidate of priorConnectionEffects) {
          assertPoll();
          const candidateOperation = candidate.operation;
          if (
            pendingEffects.get(effectOccurrenceKey(candidateOperation, candidate.requestId)) !==
              candidate ||
            (candidate.resultOnlyGroup?.consumption ?? candidate.consumption)?.connection ===
              physicalConnection
          )
            continue;
          if (
            candidate.resultOnlyGroup &&
            rejectedResultOnlyGroups.has(candidate.resultOnlyGroup)
          ) {
            continue;
          }
          const original = candidate.resultOnlyGroup?.expectations.find(
            (expectation) =>
              expectation.kind === candidateOperation &&
              expectation.requestId === candidate.requestId
          );
          const canRepeatDelete =
            candidateOperation !== 'bridge.close' &&
            pollingReadiness.deleteRepeatSupported &&
            ((original &&
              'cleanupTarget' in original &&
              original.cleanupTarget &&
              matchesCleanupTarget(original.cleanupTarget, pollingReadiness)) ||
              (candidate.cleanupTarget !== undefined &&
                matchesCleanupTarget(candidate.cleanupTarget, pollingReadiness)));
          if (canRepeatDelete) {
            // G4 (r08) + D16: Host remains Online on origin_physical_epoch with delete_repeat;
            // reserve the durable backoff window via Worker P03 owner and keep the original
            // Stopping pending eligible instead of dropping or rejecting on packet loss.
            const nowIso = new Date().toISOString();
            const decisionKind = pollingReadiness.runtimeTarget.nativeStorage
              ? await pollingReadiness.runtimeTarget.nativeStorage.owner
                  .harnessLifecycle({
                    kind: 'sandbox.reserve-delete-repeat',
                    runtimeTargetId: pollingReadiness.runtimeTarget.targetId,
                    originPhysicalEpoch: pollingPhysicalEpoch,
                    stopRequestId: candidate.requestId,
                    deleteRepeatSupported: true,
                    timestamp: nowIso,
                  })
                  .catch(() => 'wait' as const)
              : 'result_only_fallback';
            if (decisionKind === 'dispatch' || decisionKind === 'wait') {
              if (decisionKind === 'dispatch' && candidate.command) {
                candidate.accepted = false;
                delete candidate.acceptedConnection;
              }
              continue;
            }
          }
          if (candidate.resultOnlyGroup) {
            rejectedResultOnlyGroups.add(candidate.resultOnlyGroup);
          }
          await removePendingEffectGroup(pendingEffects, candidateOperation, candidate);
          assertPoll();
          if (
            original &&
            'cleanupTarget' in original &&
            original.cleanupTarget &&
            original.consumeUnknown &&
            matchesCleanupTarget(original.cleanupTarget, pollingReadiness)
          ) {
            // D16 (P1): hold only the affected Sandbox instance via consumeUnknown;
            // never fence or close the whole Host connection or sibling instances.
            await original.consumeUnknown().catch(() => undefined);
          }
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
        !(operation === 'sandbox.create' && pending.accepted) &&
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
        const image = pending.imageExecution;
        const original = image
          ? await createExecutionStepJournalReader(input.coreDb!, {
              kind: 'server',
            }).readInvocation(image.ref)
          : undefined;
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
        if (send && !image && !assertOwner)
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
          if (
            pending.cleanupTarget &&
            !matchesCleanupTarget(pending.cleanupTarget, pollingReadiness)
          )
            throw new Error('NanoHost recovery cleanup generation changed before delivery.');
          assertOriginalEffectIngress(
            pollingReadiness,
            operation,
            requestId,
            originalCommand,
            pending.cleanupCarriage
          );
          assertOwner?.();
        } catch (cause) {
          await removePendingEffectGroup(pendingEffects, operation, pending);
          pending.reject(
            cause instanceof Error ? cause : new Error('Effect owner refused delivery.')
          );
          throw cause;
        }
        if (
          image &&
          (!image.authorize() ||
            original?.state !== 'intent' ||
            original.remainingMs <= 0 ||
            readExecutionJournalInvocation(input.coreDb!, image.ref).remainingMs <= 0 ||
            BigInt(Date.now()) * 1_000_000n >= image.deadlineUnixNano ||
            process.hrtime.bigint() >= image.deadlineMonotonicNano)
        ) {
          await removePendingEffectGroup(pendingEffects, operation, pending);
          pending.reject(new Error('Image delivery authority is no longer usable.'));
          return false;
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
      let command = { ...originalCommand };
      if (telemetryHeaders) {
        injectTelemetryContext(pending.telemetryContext, telemetryHeaders);
        if (operation === 'sandbox.create' || operation === 'sandbox.delete')
          telemetryHeaders['x-openkit-origin-physical-epoch'] = pending.originPhysicalEpoch!;
      }
      if (operation === 'image.build') {
        const { dockerfile: _dockerfile, ...metadata } = command;
        command = metadata;
      }
      const accepted = send ? await send(command, commit, pending.signal) : await commit(() => {});
      return accepted ? command : null;
    },

    async imageBuildInput(physicalConnection, request, recheckAdmission, send) {
      requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
      if (holdFirstCarriage)
        throw effectTransportError(503, 'NanoHost image input first carriage is held.');
      const readiness = readyPhysicalConnections.get(physicalConnection);
      if (!readiness)
        throw effectTransportError(
          409,
          'NanoHost physical connection has not completed durable readiness.'
        );
      const requestId = await readImageBuildInputRequest(request);
      const pending = pendingEffects.get(effectOccurrenceKey('image.build', requestId));
      const command = pending?.command;
      if (
        !pending ||
        !command ||
        !pending.accepted ||
        pending.acceptedConnection !== physicalConnection ||
        pending.requestId !== requestId ||
        pending.imageBuildInputServed
      ) {
        throw effectTransportError(409, 'NanoHost image build input has no matching request.');
      }
      const {
        dockerfile: body,
        dockerfileByteLength: byteLength,
        dockerfileDigest: sha256,
      } = command;
      if (!Buffer.isBuffer(body) || byteLength !== body.byteLength || typeof sha256 !== 'string')
        throw effectTransportError(500, 'NanoHost image build input source is unavailable.');
      await send(
        { body, byteLength, requestId, sha256 },
        async (write) => {
          const assertOwner = await pending.beforeDelivery?.();
          if (!assertOwner)
            throw effectTransportError(
              409,
              'NanoHost image input first-write owner proof is unavailable.'
            );
          assertCurrentCarriage(physicalConnection, readiness);
          recheckAdmission();
          if (
            pendingEffects.get(effectOccurrenceKey('image.build', requestId)) !== pending ||
            pending.command !== command ||
            !pending.accepted ||
            pending.acceptedConnection !== physicalConnection ||
            pending.requestId !== requestId ||
            pending.originPhysicalEpoch !== readiness.physicalEpoch ||
            pending.imageBuildInputServed
          ) {
            throw effectTransportError(409, 'NanoHost image build input has no matching request.');
          }
          assertOwner?.();
          if (!effectAllowanceIsLive(pending))
            throw effectTransportError(409, 'NanoHost image build input allowance ended.');
          pending.imageBuildInputServed = true;
          write();
          return true;
        },
        pending.signal
      );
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

    async pollCreateReceipts(physicalConnection, body) {
      const readiness = requireEffectReadiness(physicalConnection);
      const poll = CreateReceiptPollSchema.safeParse(body);
      if (
        !poll.success ||
        new Set(poll.data.retained.map(({ requestId }) => requestId)).size !==
          poll.data.retained.length
      )
        throw effectTransportError(409, 'NanoHost Create receipt inventory is invalid.');
      const create = selectCommandEffect(pendingEffects, 'sandbox.create');
      const prior = receiptQueries.get(physicalConnection) ?? new Map<string, ReceiptQuery>();
      receiptQueries.set(physicalConnection, prior);
      const retained = new Map(
        poll.data.retained.map(({ requestId, attemptId }) => [requestId, attemptId])
      );
      const queries: string[] = [];
      if (input.readCreateReceiptRecovery) {
        for (const [requestId, attemptId] of retained) {
          const item = prior.get(requestId);
          // Re-select the journal owner after the original live producer has ended.
          if (
            item?.unresolved &&
            !item.settled &&
            item.attemptId === attemptId &&
            !('accept' in item.lookup)
          )
            prior.delete(requestId);
        }
      }
      const retries = [...prior].filter(
        ([requestId, item]) =>
          item.unresolved && !item.settled && retained.get(requestId) === item.attemptId
      );
      const addLookup = (lookup: ReceiptQuery['lookup'], attemptId: string) => {
        if (prior.has(lookup.requestId)) return;
        prior.set(lookup.requestId, {
          lookup,
          attemptId,
          unresolved: false,
          settled: false,
        });
        queries.push(lookup.requestId);
      };
      if (
        queries.length < 8 &&
        create?.accepted &&
        create.acceptedConnection !== physicalConnection &&
        typeof create.command?.leaseId === 'string'
      )
        addLookup(create, create.command.leaseId);
      const seen = new Set(prior.keys());
      if (create) seen.add(create.requestId);
      const recovered = await input.readCreateReceiptRecovery?.({
        coreDb: readiness.runtimeTarget.coreDb,
        target: readiness.runtimeTarget,
        currentPhysicalEpoch: readiness.physicalEpoch,
        readNative: (read) =>
          readRuntimeTargetOwner(readiness.runtimeTarget, ({ sqlite }) => read(sqlite)),
        retained: poll.data.retained,
        seen,
        budget: 8 - queries.length - Number(retries.length > 0),
      });
      for (const lookup of recovered?.queries ?? []) addLookup(lookup, lookup.attemptId);
      for (const [requestId, item] of retries) {
        if (queries.length >= 8) break;
        if (!item.unresolved || item.settled) continue;
        item.unresolved = false;
        // Rotate the retry queue so a repeatedly unreadable key cannot starve the next one.
        prior.delete(requestId);
        prior.set(requestId, item);
        queries.push(requestId);
      }
      const ackRequestIds = recovered?.ackRequestIds ?? [];
      assertCurrentCarriage(physicalConnection, readiness);
      return queries.length || ackRequestIds.length
        ? { schemaVersion: 1, queries, ackRequestIds }
        : null;
    },

    async reportCreateReceipts(physicalConnection, body) {
      const readiness = requireEffectReadiness(physicalConnection);
      const report = CreateReceiptReportSchema.safeParse(body);
      if (
        !report.success ||
        report.data.storeInstanceId !== readiness.receiptStoreId ||
        report.data.currentPhysicalEpoch !== readiness.physicalEpoch ||
        report.data.lastReadinessGeneration !== readiness.connectionGeneration ||
        new Set(report.data.reports.map(({ requestId }) => requestId)).size !==
          report.data.reports.length
      )
        throw effectTransportError(
          409,
          'NanoHost Create receipt report conflicts with current readiness.'
        );
      const requested = receiptQueries.get(physicalConnection);
      for (const entry of report.data.reports) {
        const item = requested?.get(entry.requestId);
        if (!item) throw effectTransportError(409, 'NanoHost Create receipt was not requested.');
        const { lookup: query } = item;
        const subject = 'accept' in query ? query : undefined;
        const live = 'accept' in query ? undefined : query;
        if (
          live &&
          (live.acceptedGeneration === undefined ||
            live.acceptedGeneration > report.data.lastReadinessGeneration)
        )
          throw effectTransportError(
            409,
            'NanoHost Create receipt predates the original delivery.'
          );
        const storage = live?.command?.storage as
          | { storageRef?: unknown; attachmentGeneration?: unknown }
          | undefined;
        const record = entry.record;
        const origin = subject?.originPhysicalEpoch ?? live?.originPhysicalEpoch;
        if (
          (entry.status === 'settled' || entry.status === 'admitted') !== (record !== null) ||
          (record &&
            (record.requestId !== entry.requestId ||
              record.identityId !== readiness.runtimeTarget.identityId ||
              record.deploymentId !== readiness.runtimeTarget.deploymentId ||
              record.originPhysicalEpoch !== origin ||
              record.attemptId !== (subject?.attemptId ?? live?.command?.leaseId) ||
              record.sandboxId !== (subject?.sandboxId ?? live?.command?.sandboxId) ||
              record.storageRef !== (subject?.storageRef ?? storage?.storageRef) ||
              record.attachmentGeneration !==
                (subject?.attachmentGeneration ?? storage?.attachmentGeneration) ||
              (entry.status === 'settled') !== (record.outcome !== null)))
        )
          throw effectTransportError(409, 'NanoHost Create receipt lineage conflicts.');
        if (entry.status === 'admitted' && origin === readiness.physicalEpoch)
          throw effectTransportError(409, 'NanoHost Create is still admitted on this Epoch.');
        if (record?.outcome && live) {
          await acceptCreateReceipt(physicalConnection, readiness, live, record.outcome);
        } else if (record?.outcome && subject) {
          await subject.accept(record.outcome);
        } else if (!item.settled) {
          if (live) {
            // A Host lookup cannot prove that a possibly written frame never entered admission.
            await removePendingEffectGroup(pendingEffects, 'sandbox.create', live);
            live.reject(effectTransportError(409, 'NanoHost Create outcome is unknown.'));
          } else if (subject && entry.status !== 'settled') {
            await subject.hold(entry.status);
          }
          item.unresolved = true;
        }
        if (record?.outcome) item.settled = true;
        assertCurrentCarriage(physicalConnection, readiness);
      }
    },

    async result(physicalConnection, operation, result, telemetryHeaders, signal) {
      if (operation === 'sandbox.create') {
        const readiness = requireEffectReadiness(physicalConnection);
        const parsed = CreateReceiptLiveResultSchema.safeParse(result);
        if (!parsed.success) {
          throw effectTransportError(409, 'NanoHost Create result payload is invalid.');
        }
        const pending = pendingEffects.get(effectOccurrenceKey(operation, parsed.data.requestId));
        const outcome = liveCreateReceiptOutcome(parsed.data);
        if (
          pending?.accepted &&
          pending.acceptedConnection === physicalConnection &&
          pending.requestId === parsed.data.requestId
        ) {
          await acceptCreateReceipt(physicalConnection, readiness, pending, outcome);
          recordNanoHostEffectAcceptance(telemetryHeaders);
          return;
        }
        // S-1: late Create result finds its original durably by requestId in lifecycle_original_commits
        // (never via a process-local map or Workspace DB scan).
        const requestId = parsed.data.requestId;
        const readOriginal = () =>
          readRuntimeTargetOwner(readiness.runtimeTarget, ({ sqlite }) =>
            readDurableOriginalCommitByRequestId(sqlite, requestId)
          );
        const durableOriginal = readOriginal();
        if (
          durableOriginal?.ownerModule === 'Execution' &&
          durableOriginal.objectName === 'Sandbox'
        ) {
          if (durableOriginal.originalKey.startsWith('create-settle:')) {
            if (durableOriginal.receiptDigest === outcome.outcomeDigest) {
              assertCurrentCarriage(physicalConnection, readiness);
              recordNanoHostEffectAcceptance(telemetryHeaders);
              return;
            }
            throw effectTransportError(
              409,
              'NanoHost late Create result contradicts its durable settled receipt.'
            );
          }
          if (pending?.requestId === parsed.data.requestId) {
            await acceptCreateReceipt(physicalConnection, readiness, pending, outcome);
            assertCurrentCarriage(physicalConnection, readiness);
            recordNanoHostEffectAcceptance(telemetryHeaders);
            return;
          }
          if (
            durableOriginal.originalKey === `create:${requestId}` &&
            input.readCreateReceiptRecovery
          ) {
            const recovered = await input.readCreateReceiptRecovery({
              coreDb: readiness.runtimeTarget.coreDb,
              target: readiness.runtimeTarget,
              currentPhysicalEpoch: readiness.physicalEpoch,
              readNative: (read) =>
                readRuntimeTargetOwner(readiness.runtimeTarget, ({ sqlite }) => read(sqlite)),
              exactRequestId: requestId,
              retained: [{ requestId }],
              seen: new Set(),
              budget: 1,
            });
            const subject = recovered.queries.length === 1 ? recovered.queries[0] : undefined;
            if (subject?.requestId === requestId) {
              assertCurrentCarriage(physicalConnection, readiness);
              const failure = await subject.accept(outcome).then(
                () => undefined,
                (error: unknown) => ({ error })
              );
              const settled = readOriginal();
              if (
                settled?.originalKey.startsWith('create-settle:') &&
                settled.receiptDigest === outcome.outcomeDigest
              ) {
                assertCurrentCarriage(physicalConnection, readiness);
                recordNanoHostEffectAcceptance(telemetryHeaders);
                return;
              }
              if (failure) throw failure.error;
            }
          }
          throw effectTransportError(409, 'NanoHost late Create result has no durable settlement.');
        }
        throw effectTransportError(409, 'NanoHost Create has no exact live result owner.');
      }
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
        input.settlePreparedImage,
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

/** Samples receipts only on the acknowledged owner of the current physical connection. */
function readPreparedImageSettlement(
  readiness: NanoHostPhysicalReadiness | null | undefined,
  requestId: string
): WorkerImageSettlement | null {
  if (!readiness?.runtimeTarget.nativeStorage) throw new WorkerImageSettlementDeferred();
  const receipt = readiness.runtimeTarget.nativeStorage.owner.read((sqlite) =>
    sqlite
      .transaction(() => {
        const owner = { sqlite };
        assertCurrentReadiness(
          readiness,
          getNanoHostRuntimeTarget(owner, readiness.runtimeTarget.targetId)
        );
        return readWorkerImageSettlement(owner, requestId);
      })
      .deferred()
  );
  if (receipt.state !== 'ready') throw new WorkerImageSettlementDeferred();
  return receipt.value;
}

/**
 * Checks disposal eligibility only. The result is discarded only when the row that holds its stored
 * Delete occurrence, claimed or idle, has settled; cleaned state alone never proves dispatch.
 */
function canDiscardCleanedDeleteResult(
  coreDb: CoreDb | undefined,
  readiness: NanoHostPhysicalReadiness | undefined,
  requestId: string,
  result: Readonly<Record<string, unknown>>
): boolean {
  if (
    !coreDb ||
    !readiness ||
    readiness.runtimeTarget.coreDb !== coreDb ||
    !/^[0-9a-f]{64}$/.test(requestId) ||
    typeof result.sandboxId !== 'string' ||
    result.state !== 'deleted' ||
    result.proofKind !== 'exact'
  )
    return false;
  requireCurrentReadiness(readiness);
  // The original idle journal keys its Delete step by the request; its control names the holder.
  const idleHolder = coreDb.sqlite
    .prepare(`SELECT json_extract(control_json, '$.attemptId') FROM control_execution_steps
      WHERE execution_id = ? AND step_id = ?`)
    .pluck()
    .get(`idle-cleanup:${requestId}`, `effect:${requestId}`);
  const read = readRuntimeTargetOwner(readiness.runtimeTarget, (owner) => {
    try {
      return {
        sessions: listWorkerBackendSessions(owner),
        claimed: owner.sqlite
          .prepare(`SELECT attempt_id FROM worker_backend_sessions WHERE json_extract(
            worker_recovery_json, '$.cleanupOccurrence.deleteRequestId') = ?`)
          .pluck()
          .all(requestId),
      };
    } catch (error) {
      if (
        error instanceof BackendSessionRefusal ||
        error instanceof SyntaxError ||
        (error instanceof TypeError && error.message === 'Unsupported retained record format.')
      )
        return null;
      throw error;
    }
  });
  if (read === null)
    throw effectTransportError(409, 'NanoHost delete correlation lineage is incomplete.');
  const holders = new Set([...read.claimed, ...(idleHolder === undefined ? [] : [idleHolder])]);
  const matches = read.sessions.filter((row) => {
    if (
      row.backendKind !== 'openshell' ||
      row.deploymentId !== readiness.runtimeTarget.deploymentId ||
      row.runtimeTargetId !== readiness.runtimeTarget.targetId
    )
      return false;
    if (!row.attemptId.trim() || !row.packageSnapshotId.trim()) {
      throw effectTransportError(409, 'NanoHost delete correlation lineage is incomplete.');
    }
    return (
      holders.has(row.attemptId) &&
      row.originPhysicalEpoch === result.originPhysicalEpoch &&
      row.originPhysicalEpoch === readiness.physicalEpoch &&
      nanoHostIncarnationIdFromBackendSessionId(row.backendSessionId) === result.incarnationId &&
      result.incarnationId === result.sandboxId
    );
  });
  return (
    matches.length === 1 &&
    (matches[0]!.state === 'physical-cleaned' || matches[0]!.state === 'cleaned')
  );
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
  settlePreparedImage: SettleNanoHostPreparedImage | undefined,
  signal?: AbortSignal
): Promise<void> {
  requireAuthoritativeSession(sessionAuthority, physicalConnection);
  const isPreparedImageOperation = operation === 'image.acquire' || operation === 'image.build';
  const resultReadiness = readyPhysicalConnections.get(physicalConnection);
  const imageReadiness = isPreparedImageOperation ? resultReadiness : undefined;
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
  if (isPreparedImageOperation && !imageReadiness) throw new WorkerImageSettlementDeferred();
  const retainedImageReceipt = (readiness: NanoHostPhysicalReadiness, requestId: string) =>
    afterAdmittedNanoHostAcknowledgement(
      readiness.runtimeTarget.nativeStorage,
      () => {
        requireAuthoritativeSession(sessionAuthority, physicalConnection);
        return readPreparedImageSettlement(readiness, requestId);
      },
      signal
    );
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
  if (isExactEffectFailure && (operation === 'bridge.open' || operation === 'file.export')) {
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
  if (operation === 'sandbox.delete' && (resultBody.proofKind === 'exact' || isExactEffectFailure))
    journalResultKind = 'idle-delete-result';
  if (operation === 'storage.inspect' && (!pending || pending.retirementInspection))
    journalResultKind = 'retirement-inspection-result';
  if (operation === 'sandbox.delete' && resultBody.state === 'deleted') {
    if (assertResultReadiness() !== resultBody.observingPhysicalEpoch)
      throw effectTransportError(
        409,
        'NanoHost stop proof observer does not match authenticated readiness.'
      );
  }
  const resultJson = JSON.stringify(resultBody);
  const admitJournalResult = async (resultOnly: boolean, verifyOccurrence: () => void) => {
    if (!journalResultKind) return false;
    if (!receiveEffectResult || !resultReadiness) {
      if (hasJournalPort || pending?.idleDeleteReceiptRequired || pending?.retirementInspection)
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
    const receipt: NanoHostJournalResult =
      journalResultKind === 'idle-delete-result'
        ? {
            kind: journalResultKind,
            resultOnly,
            receiptStoreId,
            receipt: CoreIdleDeleteReceiptSchema.parse({ result, observer }),
          }
        : {
            kind: journalResultKind,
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
      if (!accepted && (pending?.idleDeleteReceiptRequired || pending?.retirementInspection))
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
  const idleResultOnly =
    journalResultKind === 'idle-delete-result' &&
    (!pending ||
      (pending.acceptedConnection !== undefined &&
        pending.acceptedConnection !== physicalConnection));
  if (
    (retirementResult || idleResultOnly) &&
    (await admitJournalResult(idleResultOnly, () => {}))
  ) {
    if (
      retirementResult &&
      pending &&
      pendingEffects.get(key) === pending &&
      pending.settleWriterHold
    ) {
      assertResultReadiness();
      await pending.settleWriterHold(resultBody);
      assertResultReadiness();
    }
    recordConnectionDeliveryReceipt(seenConnectionDeliveries, physicalConnection, key, {
      resultJson,
    });
    if (retirementResult && pending && pendingEffects.get(key) === pending) {
      removePendingEffectGroup(pendingEffects, operation, pending, false);
      if (isExactEffectFailure)
        pending.reject(effectTransportError(500, 'NanoHost effect failed: effect_failed.'));
      else pending.resolve(resultBody);
    }
    return;
  }
  if (!pending) {
    if (imageReadiness) {
      const known = await retainedImageReceipt(imageReadiness, requestId);
      if (known) {
        assertResultReadiness();
        if (
          known.operation !== operation ||
          JSON.stringify(known.outcome) !== JSON.stringify(imageSettlementOutcome(resultBody))
        ) {
          throw new WorkerImageSettlementConflict();
        }
        return;
      }
    }
    if (operation === 'sandbox.delete' && resultBody.state === 'deleted') assertResultReadiness();
    if (sessionCoreDb && !imageReadiness && operation !== 'sandbox.delete') {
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
      if (operation === 'bridge.open' || isExactEffectFailure || isExactFileAbsence) {
        throw effectTransportError(
          409,
          isExactEffectFailure
            ? 'NanoHost settled effect failure duplicate cannot retry on one generation.'
            : isExactFileAbsence
              ? 'NanoHost optional absence result cannot retry on one generation.'
              : 'NanoHost sensitive bridge result cannot retry on one generation.'
        );
      }
      return;
    }
    if (operation === 'sandbox.delete' && seenOnConnection) {
      throw effectTransportError(
        409,
        'NanoHost delete result conflicts with its completed outcome.'
      );
    }
    const command = selectCommandEffect(pendingEffects, operation);
    if (command && !command.resultOnlyGroup)
      throw effectTransportError(
        400,
        'NanoHost effect result requestId or operation does not match.'
      );
    if (
      operation === 'sandbox.delete' &&
      canDiscardCleanedDeleteResult(
        sessionCoreDb,
        readyPhysicalConnections.get(physicalConnection),
        requestId,
        resultBody
      )
    )
      return;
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
  if (!pending.accepted && !pending.resultOnlyGroup)
    throw effectTransportError(409, 'NanoHost effect result is not yet admitted.');
  // A retained reply can arrive before an effect poll checks the original Epoch.
  if (pending.resultOnlyGroup && pending.originPhysicalEpoch !== undefined) {
    const readiness = readyPhysicalConnections.get(physicalConnection);
    if (!readiness || assertResultReadiness() !== pending.originPhysicalEpoch)
      throw effectTransportError(
        409,
        'NanoHost retained effect result has a different physical Epoch.'
      );
  }
  if (pending.cleanupTarget) {
    const readiness = readyPhysicalConnections.get(physicalConnection);
    if (
      !readiness ||
      !(pending.resultOnlyGroup
        ? matchesCleanupResultTarget(pending.cleanupTarget, readiness, operation, resultBody)
        : matchesCleanupTarget(pending.cleanupTarget, readiness))
    )
      throw effectTransportError(
        409,
        'NanoHost cleanup result does not match its original target pin.'
      );
    assertResultReadiness();
  }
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
  const scope = pending.resultOnlyGroup ?? pending;
  const receipt = `${key}:${resultJson}`;
  const original = scope.consumption;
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
  let recordResultCompletion = true;
  const done = Promise.resolve().then(async () => {
    assertOccurrence();
    if (pending.imageSettlement) {
      const settlement = WorkerImageSettlementSchema.parse({
        ...pending.imageSettlement,
        requestId,
        operation,
        outcome: imageSettlementOutcome(resultBody),
      });
      const coreDb = sessionCoreDb;
      if (!coreDb || !imageReadiness?.runtimeTarget.nativeStorage || !settlePreparedImage)
        throw new WorkerImageSettlementDeferred();
      try {
        if (pending.imageExecution) {
          const original = await createExecutionStepJournalReader(coreDb, {
            kind: 'server',
          }).readInvocation(pending.imageExecution.ref);
          assertOccurrence();
          if (original.state === 'intent' && original.remainingMs <= 0)
            await pending.imageExecution.abandon(true);
        }
        assertOccurrence();
        requireCurrentReadiness(imageReadiness);
        const { runtimeTarget, connectionGeneration, physicalEpoch } = imageReadiness;
        await settlePreparedImage({
          settlement,
          target: {
            deploymentId: runtimeTarget.deploymentId,
            identityId: runtimeTarget.identityId,
            targetId: runtimeTarget.targetId,
            connectionGeneration,
            physicalEpoch,
          },
          ...(pending.imageExecution ? { originalExecution: pending.imageExecution.ref } : {}),
        });
        const retained = await retainedImageReceipt(imageReadiness, requestId);
        assertOccurrence();
        if (!retained) throw new WorkerImageSettlementDeferred();
        if (JSON.stringify(retained) !== JSON.stringify(settlement))
          throw new WorkerImageSettlementConflict();
      } catch (error) {
        if (error instanceof WorkerImageSettlementConflict) throw error;
        // The receipt may already exist. Keep its exact waiter for the original carriage retry.
        if (isNativeAcknowledgementUnavailable(error) || signal?.aborted) throw error;
        const deferred = new WorkerImageSettlementDeferred();
        if (!pending.imageSettlementDeferred) {
          pending.imageSettlementDeferred = true;
          console.warn('nanohost image settlement deferred');
          pending.reject(deferred);
        }
        throw deferred;
      }
      if (pending.imageSettlementDeferred || pending.resultOnlyGroup)
        console.info('nanohost image settlement recovered');
    }
    if (operation === 'sandbox.delete' && resultBody.state === 'stop-pending') {
      const readiness = readyPhysicalConnections.get(physicalConnection);
      if (!readiness || requireCurrentReadiness(readiness) !== pending.originPhysicalEpoch)
        throw effectTransportError(409, 'NanoHost pending stop is outside the selected Epoch.');
      await removePendingEffectGroup(pendingEffects, operation, pending);
      recordConnectionDeliveryReceipt(seenConnectionDeliveries, physicalConnection, key, {
        resultJson,
      });
      recordResultCompletion = false;
      // The original allowance and exclusion stay held. This reply settles delivery only.
      pending.reject(new NanoHostCleanupFencePendingError('physical-stop-pending'));
      return;
    }
    if (isExactEffectFailure) {
      await admitJournalResult(false, assertOccurrence);
      assertOccurrence();
      await pending.consumeResult?.(resultBody);
      assertOccurrence();
      removePendingEffectGroup(pendingEffects, operation, pending, false);
      recordConnectionDeliveryReceipt(seenConnectionDeliveries, physicalConnection, key, {
        resultJson,
      });
      pending.reject(effectTransportError(500, 'NanoHost effect failed: effect_failed.'));
      return;
    }
    if (
      operation === 'sandbox.delete' &&
      pending.command &&
      (resultBody.sandboxId !== pending.command.sandboxId ||
        resultBody.incarnationId !== pending.command.incarnationId ||
        resultBody.originPhysicalEpoch !== pending.originPhysicalEpoch ||
        resultBody.proofKind !== 'exact' ||
        resultBody.state !== 'deleted')
    ) {
      throw effectTransportError(409, 'NanoHost delete result disagrees with its command.');
    }
    if (operation === 'bridge.open') {
      if (!pending.command) {
        throw effectTransportError(500, 'NanoHost bridge command is unavailable.');
      }
      requireBridgeOpenResult(resultBody, pending.command);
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
    await admitJournalResult(false, assertOccurrence);
    assertOccurrence();
    if (pending.settleWriterHold) {
      await pending.settleWriterHold(resultBody);
      assertOccurrence();
    }
    await pending.consumeResult?.(callerResult);
    // A live original keeps its journal consumer. A pinned result-only adopter adds only the Native ACK.
    const adopter = pending.resultOnlyGroup?.expectations.find(
      (expectation) => expectation.kind === operation && expectation.requestId === requestId
    );
    if (
      adopter &&
      'cleanupTarget' in adopter &&
      adopter.cleanupTarget &&
      adopter.consumeResult !== pending.consumeResult
    ) {
      assertOccurrence();
      const readiness = readyPhysicalConnections.get(physicalConnection);
      if (
        !readiness ||
        !matchesCleanupResultTarget(adopter.cleanupTarget, readiness, operation, resultBody) ||
        pendingEffects.get(effectOccurrenceKey(operation, pending.requestId)) !== pending
      )
        throw effectTransportError(
          409,
          'NanoHost retained cleanup owner changed during consumption.'
        );
      requireCurrentReadiness(readiness);
      await adopter.consumeResult?.(callerResult);
    }
    assertOccurrence();
    removePendingEffectGroup(pendingEffects, operation, pending, false);
    recordConnectionDeliveryReceipt(
      seenConnectionDeliveries,
      physicalConnection,
      key,
      { resultJson },
      settledFileExports,
      operation === 'file.export' ? resultReadiness?.physicalEpoch : undefined
    );
    pending.resolve(
      pending.resultOnlyGroup ? { kind: operation, result: callerResult } : callerResult
    );
  });
  const consumption = { key: receipt, connection: physicalConnection, done };
  scope.consumption = consumption;
  try {
    await done;
  } catch (error) {
    if (scope.consumption === consumption) delete scope.consumption;
    throw error;
  }
  assertReadiness();
  if (recordResultCompletion) recordNanoHostEffectAcceptance(telemetryHeaders);
}

/** Identifies effects without successor replay; purge remains fenced by its Core purge-pending owner. */
function isConnectionEphemeralEffect(operation: NanoHostEffectOperation): boolean {
  return (
    operation === 'workspace.collect' ||
    operation === 'image.inspect' ||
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

/** Removes one ordinary pending effect or every member of its result-only correlation set. */
function removePendingEffectGroup(
  pendingEffects: PendingNanoHostEffects,
  operation: NanoHostEffectOperation,
  pending: PendingNanoHostEffect,
  abandonImage = true
): void | Promise<void> {
  const key = effectOccurrenceKey(operation, pending.requestId);
  if (pendingEffects.get(key) !== pending) return;
  const finish = () => {
    if (pendingEffects.get(key) !== pending) return;
    clearTimeout(pending.imageExecution?.timer);
    clearTimeout(pending.collectionTimeout);
    pending.fileExportWaitCleanup?.();
    if (operation === 'workspace.collect') {
      pending.command = null;
      pending.collectionAbort?.abort();
    }
    if (!pending.resultOnlyGroup) {
      pendingEffects.delete(key);
      return;
    }
    for (const expectation of pending.resultOnlyGroup.expectations) {
      if (
        pendingEffects.get(effectOccurrenceKey(expectation.kind, expectation.requestId))
          ?.resultOnlyGroup === pending.resultOnlyGroup
      ) {
        pendingEffects.delete(effectOccurrenceKey(expectation.kind, expectation.requestId));
      }
    }
  };
  if (pending.imageExecution && abandonImage) {
    // Fence delivery before the native wait; failed/unknown publication retains this exclusion.
    pending.command = null;
    clearTimeout(pending.imageExecution.timer);
    return pending.imageExecution.abandon(pending.accepted).then(finish);
  }
  return finish();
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

  input.app.use('*', async (context, next) => {
    const path = '/api/nanohost/transport/effects/image.build/input';
    if (context.req.path !== path) return next();
    if (context.req.method !== 'POST') return context.body(null, 405, { allow: 'POST' });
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
      await input.dispatch.imageBuildInput(
        requirePhysicalConnection(context.env),
        context.req.raw,
        recheckAdmission,
        (file, commit, signal) =>
          sendNativeEffectFile(
            native,
            {
              'content-length': String(file.byteLength),
              'content-type': FILE_DATA_CONTENT_TYPE,
              [FILE_DATA_HEADERS.byteLength]: String(file.byteLength),
              [FILE_DATA_HEADERS.requestId]: file.requestId,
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

  for (const action of ['poll', 'report'] as const) {
    const path = `/api/nanohost/transport/receipts/${action}`;
    input.app.post(path, async (context) => {
      try {
        assertExposureAvailable(`POST ${path}`);
        requireNativeEffectResponse(context.env);
        const connection = requirePhysicalConnection(context.env);
        if (context.req.header('content-type') !== 'application/json')
          throw effectTransportError(400, 'NanoHost receipt content type is invalid.');
        const bytes = await readBoundedSemanticBody(
          context.req.raw,
          CREATE_RECEIPT_REPORT_MAX_BYTES
        );
        const body = parseJsonObject(new Uint8Array(bytes), 'NanoHost receipt JSON is invalid.');
        if (action === 'poll' && input.dispatch.pollCreateReceipts) {
          const result = await input.dispatch.pollCreateReceipts(connection, body);
          return result ? context.json(result, 200) : context.body(null, 204);
        }
        if (action === 'report' && input.dispatch.reportCreateReceipts) {
          await input.dispatch.reportCreateReceipts(connection, body);
          return context.body(null, 204);
        }
        throw effectTransportError(503, 'NanoHost Create receipt owner is unavailable.');
      } catch (error) {
        return privateEffectError(error);
      }
    });
  }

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
  if (request.kind === 'sandbox.create') {
    if (
      Object.keys(request.input).some(
        (key) => !(SANDBOX_CREATE_INPUT_KEYS as readonly string[]).includes(key)
      )
    ) {
      throw effectTransportError(400, 'NanoHost effect command contains an unowned field.');
    }
    if (
      request.input.credentialBindings !== undefined &&
      !WorkerCredentialBindingsSchema.safeParse(request.input.credentialBindings).success
    ) {
      throw effectTransportError(400, 'NanoHost credential binding intent is invalid.');
    }
    const intent = WorkerSandboxPolicyIntentSchema.safeParse(request.input.policyIntent);
    if (!intent.success) {
      throw effectTransportError(400, 'NanoHost sandbox policy intent is invalid.');
    }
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

/**
 * Validates the only sensitive fixed-effect command before it can be polled.
 *
 * @param value Internal `bridge.open` input derived from the current attempt lineage.
 * @param requestId Deterministic effect identity.
 * @returns Canonical command carrying exactly two independent route tokens.
 * @throws Error when either token is malformed, equal, or aliases a lineage binding.
 */
function requireBridgeOpenCommand(
  value: Readonly<Record<string, unknown>>,
  requestId: string
): Readonly<Record<string, unknown>> {
  if (
    Object.keys(value).length !== 4 ||
    !isEntityId('sbxi', value.incarnationId) ||
    typeof value.attachmentGeneration !== 'number' ||
    !Number.isSafeInteger(value.attachmentGeneration) ||
    value.attachmentGeneration <= 0 ||
    !Object.hasOwn(value, 'sandboxIntegrationBindingRef') ||
    !isSandboxBridgeBinding(value.sandboxBindingRef)
  ) {
    throw new Error('NanoHost bridge command contains an unowned field.');
  }
  return {
    incarnationId: value.incarnationId,
    attachmentGeneration: value.attachmentGeneration,
    sandboxBindingRef: value.sandboxBindingRef,
    sandboxIntegrationBindingRef: readBoundedIdentity(
      value.sandboxIntegrationBindingRef,
      'Sandbox Integration binding'
    ),
    requestId,
  };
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
          'agentSessionId',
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
        'agentSessionId',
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

/** Validates one exact local immutable-image inspection command. */
function requireImageInspectCommand(
  value: Readonly<Record<string, unknown>>,
  requestId: string
): Readonly<Record<string, unknown>> {
  if (Object.keys(value).length !== 1 || !Object.hasOwn(value, 'imageDigest')) {
    throw effectTransportError(400, 'NanoHost image inspection contains an unowned field.');
  }
  const imageDigest = value.imageDigest;
  if (typeof imageDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(imageDigest)) {
    throw effectTransportError(400, 'NanoHost image inspection digest is invalid.');
  }
  return { imageDigest, requestId };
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

/**
 * Validates the settled redacted bridge result against its accepted command lineage.
 *
 * @param result Candidate operation-specific result without its request id.
 * @param command Accepted command after both raw tokens were discarded.
 * @throws Error when the result is not the exact authenticated starting latch.
 */
function requireBridgeOpenResult(
  result: Readonly<Record<string, unknown>>,
  command: Readonly<Record<string, unknown>>
): void {
  const opened =
    result.accepted === true && result.integrationReady === true && result.state === 'open';
  const bindingConflict =
    result.accepted === false &&
    result.integrationReady === false &&
    result.state === 'binding-conflict';
  if ((!opened && !bindingConflict) || typeof command.sandboxIntegrationBindingRef !== 'string') {
    throw effectTransportError(409, 'NanoHost bridge result disagrees with its command.');
  }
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

/**
 * Retains one exact inline Dockerfile while producing its byte-free wire metadata.
 *
 * @param value Complete immutable image-build input supplied by the existing producer.
 * @param requestId Deterministic identity derived from that complete input.
 * @returns Canonical pending command with exact retained bytes and derived byte length.
 * @throws A 400, 409, or 413 transport error for malformed, conflicting, or oversized input.
 */
function requireImageBuildCommand(
  value: Readonly<Record<string, unknown>>,
  requestId: string
): Readonly<Record<string, unknown>> {
  if (!/^[0-9a-f]{64}$/.test(requestId)) {
    throw effectTransportError(400, 'NanoHost image build requestId is invalid.');
  }
  if (Object.hasOwn(value, 'dockerfileByteLength')) {
    throw effectTransportError(409, 'NanoHost image build byte length must be derived.');
  }
  if (
    Object.keys(value).some(
      (key) =>
        ![
          'arguments',
          'argumentsDigest',
          'backendSessionId',
          'contextDigest',
          'contextRef',
          'dockerfile',
          'dockerfileDigest',
          'egress',
          'layerLimit',
          'leaseId',
          'outputLimitBytes',
          'packageSnapshotId',
          'requestId',
          'timeLimitSeconds',
        ].includes(key)
    )
  ) {
    throw effectTransportError(400, 'NanoHost effect command contains an unowned field.');
  }
  const dockerfile = value.dockerfile;
  const dockerfileDigest = value.dockerfileDigest;
  if (typeof dockerfile !== 'string' || typeof dockerfileDigest !== 'string') {
    throw effectTransportError(400, 'NanoHost image build Dockerfile input is invalid.');
  }
  const dockerfileByteLength = Buffer.byteLength(dockerfile, 'utf8');
  if (dockerfileByteLength > DOCKERFILE_INPUT_MAX_BYTES) {
    throw effectTransportError(413, 'NanoHost image build Dockerfile exceeds its bound.');
  }
  const parsed = AgentEnvironmentDockerfileInputSchema.safeParse({
    content: dockerfile,
    digest: dockerfileDigest,
    kind: 'dockerfile',
  });
  if (!parsed.success) {
    if (!/^sha256:[0-9a-f]{64}$/.test(dockerfileDigest) || dockerfileByteLength < 1) {
      throw effectTransportError(400, 'NanoHost image build Dockerfile input is invalid.');
    }
    throw effectTransportError(409, 'NanoHost image build Dockerfile digest disagrees.');
  }
  const contextDigest = readSha256(value.contextDigest);
  return {
    ...value,
    contextDigest,
    dockerfile: Buffer.from(parsed.data.content, 'utf8'),
    dockerfileByteLength,
    dockerfileDigest: parsed.data.digest,
    requestId,
  };
}

/**
 * Validates the fixed same-connection Dockerfile byte request.
 *
 * @param request Native private request carrying exact empty JSON and request identity.
 * @returns Matching deterministic image-build request identity.
 * @throws A 400, 409, or 500 transport error for noncanonical carriage or read failure.
 */
async function readImageBuildInputRequest(request: Request): Promise<string> {
  if (request.headers.get('content-type') !== 'application/json') {
    throw effectTransportError(400, 'NanoHost image build input content type is invalid.');
  }
  const openKitHeaders: string[] = [];
  request.headers.forEach((_value, name) => {
    if (name.startsWith('x-openkit-')) {
      openKitHeaders.push(name);
    }
  });
  if (openKitHeaders.length !== 1 || openKitHeaders[0] !== FILE_DATA_HEADERS.requestId) {
    throw effectTransportError(400, 'NanoHost image build input headers are noncanonical.');
  }
  const requestId = request.headers.get(FILE_DATA_HEADERS.requestId) ?? '';
  if (!/^[0-9a-f]{64}$/.test(requestId)) {
    throw effectTransportError(409, 'NanoHost image build input has no matching request.');
  }
  const declaredLength = request.headers.get('content-length');
  if (declaredLength !== null && declaredLength !== '2') {
    throw effectTransportError(400, 'NanoHost image build input body is noncanonical.');
  }
  let body: Buffer;
  try {
    body = Buffer.from(await request.arrayBuffer());
  } catch {
    throw effectTransportError(500, 'NanoHost image build input body read failed.');
  }
  if (Buffer.compare(body, Buffer.from('{}')) !== 0) {
    throw effectTransportError(400, 'NanoHost image build input body is noncanonical.');
  }
  return requestId;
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

/** Reads the known image outcome before durable write or replay comparison. */
function imageSettlementOutcome(
  result: Readonly<Record<string, unknown>>
): WorkerImageSettlement['outcome'] {
  if (result.failureCode === 'effect_failed')
    return { kind: 'failure', failureCode: 'effect_failed' };
  if (typeof result.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(result.digest)) {
    throw new WorkerImageSettlementConflict();
  }
  return { kind: 'success', imageDigest: result.digest };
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

/** Closed Host lifetime facts; this diagnostic payload supplies no cleanup or outcome authority. */
const NanoHostResourceSummarySchema = z
  .object({
    memoryPeakBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    oomKillCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    backendOomKilled: z.boolean().optional(),
    cpuUsageSeconds: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    cpuThrottledSeconds: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    pidsPeak: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    exitState: z
      .enum(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead'])
      .optional(),
  })
  .strict()
  .refine((summary) => Buffer.byteLength(JSON.stringify(summary), 'utf8') <= 1024);

/** Admits delete diagnostics separately from the known effect fields used for receipt identity. */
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
    case 'image.acquire':
    case 'image.build':
      return resultFields(result, ['requestId', 'digest']);
    case 'sandbox.delete': {
      if (result.state === 'stop-pending') {
        const pending = SandboxPhysicalStopResultSchema.safeParse(result);
        if (!pending.success)
          throw effectTransportError(409, 'NanoHost pending stop result is invalid.');
        return pending.data;
      }
      const proof = SandboxPhysicalStopResultSchema.safeParse(
        resultFields(result, [
          'requestId',
          'sandboxId',
          'incarnationId',
          'originPhysicalEpoch',
          'observingPhysicalEpoch',
          'proofKind',
          'state',
          'writerObservation',
        ])
      );
      if (
        !proof.success ||
        proof.data.state !== 'deleted' ||
        proof.data.sandboxId !== proof.data.incarnationId ||
        (proof.data.proofKind === 'exact') !==
          (proof.data.originPhysicalEpoch === proof.data.observingPhysicalEpoch)
      )
        throw effectTransportError(409, 'NanoHost stop result has no valid physical proof scope.');
      const summary = NanoHostResourceSummarySchema.safeParse(result.resourceSummary);
      return summary.success ? { ...proof.data, resourceSummary: summary.data } : proof.data;
    }
    case 'bridge.close':
      if (result.sandboxId !== undefined && !isEntityId('sbxi', result.sandboxId))
        throw effectTransportError(409, 'NanoHost bridge result has an invalid Sandbox identity.');
      return resultFields(result, ['requestId', 'sandboxId', 'state']);
    case 'bridge.open':
      return resultFields(result, ['requestId', 'accepted', 'integrationReady', 'state']);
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
    case 'sandbox.create':
      throw effectTransportError(409, 'NanoHost Create requires its keyed receipt consumer.');
    case 'image.inspect': {
      const core = resultFields(result, [
        'requestId',
        'digest',
        'platform',
        'storageLayout',
        'environmentDefaults',
        'releaseIdentity',
      ]);
      // Malformed provenance remains unknown, never a successful build claim.
      core.releaseIdentity = projectWorkerReleaseIdentity(core.releaseIdentity);
      if (core.platform !== undefined)
        core.platform = resultFields(core.platform, ['architecture', 'os']);
      if (core.storageLayout !== undefined) {
        const layout = resultFields(core.storageLayout, [
          'family',
          'gid',
          'uid',
          'version',
          'workingDirectory',
          'targets',
        ]);
        if (Array.isArray(layout.targets))
          layout.targets = layout.targets.map((target) => resultFields(target, ['target']));
        core.storageLayout = layout;
      }
      if (core.environmentDefaults !== undefined)
        core.environmentDefaults = resultFields(core.environmentDefaults, [
          'defaultsDigest',
          'values',
        ]);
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
