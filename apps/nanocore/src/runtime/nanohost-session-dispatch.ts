import { Buffer } from 'node:buffer';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { addAbortListener, once } from 'node:events';
import { open } from 'node:fs/promises';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { Http2ServerResponse, constants as http2Constants } from 'node:http2';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { isDeepStrictEqual, types } from 'node:util';
import { deserialize, serialize } from 'node:v8';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import type { ReleaseBuildIdentity } from '@openkit/app-api-schemas';
import {
  AgentEnvironmentDockerfileInputSchema,
  DOCKERFILE_INPUT_MAX_BYTES,
  WorkerCredentialBindingsSchema,
} from '@openkit/config-schema';
import { type ActorRef, ActorRefSchema } from '@openkit/protocol';
import {
  createPrivateTree,
  ensureCanonicalDirectoryAsync,
  movePrivateTree,
  removePrivateTree,
} from '@openkit/storage';
import { HarnessResultEnvelopeReaderSchema } from '@openkit/worker-protocol';
import { type Context as TelemetryContext, trace } from '@opentelemetry/api';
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
import { OperationError, WorkerControlGatewayError } from '../operation-error.js';
import type { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import type { ControlCoreJournalInput } from '../storage/core-journal-codecs.js';
import { readCoreImageEpochHolds } from '../storage/core-journal-native.js';
import type { CoreDb } from '../storage/db.js';
import { readProvedNanoHostPredecessorEpoch } from '../storage/nanohost-epoch-invalidation-native.js';
import { readNanoHostObservation } from '../storage/nanohost-observation-reader.js';
import {
  type AdmittedNanoHostTransportStorage,
  afterAdmittedNanoHostAcknowledgement,
  NanoHostAcknowledgementUnavailable,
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
  readCorePlacementRetirement,
  readExactEffectReceiptConsumption,
} from './core-journal-records.js';
import {
  OriginalEffectAuthorityChangedError,
  type ReadDecision,
  readEffectFact,
} from './effect-read-decision.js';
import { requireSchedulerExecutionAttempt } from './execution-attempt-records.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
  createExecutionStepJournalReader,
  decodeExecutionJournalInvocation,
  encodeExecutionJournalValue,
  executionJournalProcessWitness,
  readExecutionJournalInvocation,
} from './execution-journal.js';
import type {
  ExecutionJournalIntent,
  ExecutionJournalSpan,
  ExecutionStepRef,
} from './execution-step-journal.js';
import { commandInputHash } from './idempotent-command.js';
import type { NanoHostCleanupCarriage } from './nanohost-cleanup-continuation.js';
import {
  createNanoHostEffectRequest,
  nanoHostCleanupEffectInput,
  stableNanoHostEffectJson,
} from './nanohost-effect-identity.js';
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
  matchConsumedNanoHostDelete,
  readOriginalNanoHostDeleteAddress,
} from './nanohost-harness-records.js';
import {
  getNanoHostRuntimeTarget,
  requireNanoHostPhysicalEpoch,
  requireStoredNanoHostPhysicalEpoch,
  upsertNanoHostRuntimeTarget,
} from './nanohost-runtime-target.js';
import { WorkerProviderEffectIntentSchema } from './provider-credential-binding.js';
import {
  BackendSessionRefusal,
  getWorkerBackendSession,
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
  readScopedHeldWorkerStoragePlacement,
  WorkerStoragePlacementRecordSchema,
  type WorkerStorageReservationAcknowledgement,
  workerStorageProviderAddress,
} from './worker-storage-binding-records.js';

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
const IMAGE_RETIREMENT_RETRY_MS = 100;
const MAX_IMAGE_RETIREMENT_RETRY_MS = 5_000;
const LIVE_FILE_EXPORT_WAIT_MS = 300_000;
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
  'leaseId',
  'packageSnapshotId',
  'policyIntent',
  'requestId',
  'storage',
  'placement',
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
  /** This invocation's FULL reservation acknowledgement; never hashed, serialized or reconstructed by readback. */
  readonly storageReservation?: WorkerStorageReservationAcknowledgement;
  /** Private claim authority for the first recovery cleanup and its exact continuation. */
  readonly cleanupCarriage?: NanoHostCleanupCarriage;
  /** Private preparation lineage; never copied into a command body. */
  readonly imageSettlement?: WorkerImageSettlementIdentity;
  /** Authenticated administrative provenance and current authorization; never carried on the wire. */
  readonly imageExecution?: {
    readonly actor: Readonly<ActorRef>;
    readonly workId: string;
    readonly authorize: () => ReadDecision<void>;
  };
  /** Prepares the original owner's proof and returns its synchronous first-write recheck. */
  readonly beforeDelivery?:
    | (() => FirstWritePreparation | Promise<FirstWritePreparation>)
    | undefined;
  /** Notifies the producer after the synchronous first write of its exact pending occurrence. */
  readonly observeFirstWrite?: (() => void) | undefined;
  /** Original wall deadline of the producer supplying the bounded wait signal. */
  readonly deliveryDeadlineUnixMs?: number;
  /** Consumes the owner's outcome before acknowledgement. Live Create and storage inspection receive the authenticated connection generation. */
  readonly consumeResult?:
    | ((
        result: Readonly<Record<string, unknown>>,
        context?: Readonly<{ readonly connectionGeneration: number }>
      ) => Promise<void>)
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

/** One accepted Create recovered by its original acknowledgement owner. */
interface NanoHostCreateResultOnlyExpectation {
  readonly imageSettlement?: never;
  readonly kind: 'sandbox.create';
  readonly originPhysicalEpoch: string;
  readonly requestId: string;
  readonly consumeResult: (result: Readonly<Record<string, unknown>>) => Promise<void>;
}

/** One exact accepted effect identity reconstructed without replay authority. */
export type NanoHostResultOnlyExpectation =
  | NanoHostCleanupResultOnlyExpectation
  | NanoHostCreateResultOnlyExpectation
  | NanoHostImageResultOnlyExpectation;

/** Captured result-only fields and the original owner of their callbacks. */
type CapturedResultOnlyExpectation = NanoHostResultOnlyExpectation & {
  readonly callbackReceiver: NanoHostResultOnlyExpectation;
};

/** One exact retained result matched to its reconstructed effect identity. */
export interface NanoHostResultOnlySettlement {
  readonly kind: NanoHostResultOnlyExpectation['kind'];
  readonly result: unknown;
}

/** Publishes the original Native result after the matching Core acquisition decision, if required. */
export type SettleNanoHostPreparedImage = (input: {
  readonly settlement: WorkerImageSettlement;
  readonly target: Extract<ControlCoreJournalInput, { kind: 'image-intent' }>['target'];
  readonly originalExecution?: ExecutionStepRef;
}) => Promise<void>;

/** Dependencies for authoritative session dispatch. */
export interface CreateNanoHostSessionDispatchInput {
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
  /** The composition owner's existing shutdown boundary. */
  readonly shutdownSignal?: AbortSignal;
  readonly sessionAuthority: NanoHostTransportSessionAuthority;
}

/** Startup selectors for the durable row allocated during transport admission. */
interface NanoHostReadinessTargetSelection {
  readonly coreDb: CoreDb;
  readonly nativeStorage?: AdmittedNanoHostTransportStorage;
  readonly deploymentId: string;
  readonly targetId: string;
}

/** Admitted Host binding used to recheck durable readiness at effect carriage. */
interface NanoHostReadinessRuntimeTarget extends NanoHostReadinessTargetSelection {
  readonly identityId: string;
}

/** Exact authenticated Core selection; none of these members comes from readiness JSON. */
export interface NanoHostProviderReadinessTarget {
  readonly identityId: string;
  readonly deploymentId: string;
  readonly targetId: string;
  readonly connectionGeneration: number;
  readonly physicalEpoch: string;
}

/** Immutable provider attestation with a repeatable check of its original connection. */
export interface NanoHostAcceptedProviderReadiness {
  readonly providerGatewayRef: string;
  readonly providerWorkspace: string;
  readonly providerMappingVersion: 1;
  readonly createPrincipalRef: string;
  readonly assertCurrent: () => void;
}

/** Existing request-local transport refusal representation, not a new wire result. */
export type NanoHostProviderReadinessRefusal = Error & { readonly status: 400 | 409 | 503 };

const providerReadinessFields = {
  providerGatewayRef: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  providerWorkspace: z
    .string()
    .min(1)
    .max(512)
    .refine((value) =>
      Array.from(value).every(
        (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127
      )
    ),
  providerMappingVersion: z.literal(1),
  createPrincipalRef: z.string().regex(/^sha256:[0-9a-f]{64}$/),
};
const ProviderReadinessBodySchema = z
  .object({ physicalEpoch: z.string(), ...providerReadinessFields })
  .strict();
type ProviderReadinessFacts = z.infer<typeof ProviderReadinessBodySchema>;

/** One accepted connection observation, never an independent provider registry. */
interface NanoHostPhysicalReadiness {
  readonly connectionGeneration: number;
  readonly physicalEpoch: string;
  readonly runtimeTarget: NanoHostReadinessRuntimeTarget;
  readonly physicalConnection: object;
  readonly provider: ProviderReadinessFacts;
  providerConflict: boolean;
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

/** Synchronous recheck from the original producer. Assertions with no returned value also prove admission. */
type FirstWriteProof = () => void | ReadDecision<void>;

/** Either an affirmative proof or the typed outcome of preparing it. */
type FirstWritePreparation = FirstWriteProof | ReadDecision<FirstWriteProof>;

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
  /** Stops local effect admission and releases pending timers before storage shutdown. */
  close?(): void;
  /** Reads only a fully accepted exact tuple; the captured assertion never refreshes to a successor. */
  readAcceptedProviderReadiness(
    target: NanoHostProviderReadinessTarget
  ): NanoHostAcceptedProviderReadiness;
  /** Wakes the bound execution owner after readiness is committed for this connection. */
  bindPlacementRecoveryWake?(wake: () => void): void;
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
  /** Accepts one raw correlated file export on its fixed result path. */
  fileExportResult(physicalConnection: object, request: Request): Promise<void>;
  /** Admits one candidate bound to the exact pending snapshot-chain command. */
  workspaceCollectResult(physicalConnection: object, request: Request): Promise<void>;
  /** Clears an unknown collection delivery and its private check values on the exact connection. */
  beginWorkspaceCollectionDelivery?(physicalConnection: object): {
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
   * @param selection Configured key, deployment and owner of the allocated target.
   * @param signal Cancels a pending acknowledged read when the request closes.
   * @returns Completion after the durable projection commits.
   * @throws Error when carriage, authority, body, configuration, or durable projection fails.
   */
  readiness?(
    physicalConnection: object,
    body: Uint8Array,
    selection?: NanoHostReadinessTargetSelection,
    signal?: AbortSignal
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

// V8 deserialization creates data in the Node built-in realm. Under tests it can differ from this module's realm.
const nodeEffectData = deserialize(serialize({ array: [], bytes: new Uint8Array() }));
const recordPrototype = Object.prototype;
const nodeRecordPrototype: object = Object.getPrototypeOf(nodeEffectData);
const arrayPrototype = Array.prototype;
const nodeArrayPrototype: object = Object.getPrototypeOf(nodeEffectData.array);
const bytePrototype = Uint8Array.prototype;
const nodeBytePrototype: object = Object.getPrototypeOf(nodeEffectData.bytes);
const bufferPrototype = Buffer.prototype;

/** Reads the immediate prototype only after ruling out a proxy trap. */
function effectDataPrototype(value: object): object | null {
  if (types.isProxy(value)) throw invalidEffectData();
  return Object.getPrototypeOf(value);
}

/** Reports unsupported snapshot data before effect admission. */
function invalidEffectData(): Error {
  return effectTransportError(400, 'NanoHost effect data must use plain records, arrays or bytes.');
}

/** Reads only an own data field from a caller's request or expectation. */
function readOwnEffectField<T extends object, K extends keyof T>(
  owner: T,
  key: K
): T[K] | undefined {
  if (types.isProxy(owner)) throw invalidEffectData();
  const descriptor = Object.getOwnPropertyDescriptor(owner, key);
  if (!descriptor) return undefined;
  if (!Object.hasOwn(descriptor, 'value')) throw invalidEffectData();
  return descriptor.value;
}

/** Recognizes one of the two admitted array prototype identities. */
function isEffectArrayPrototype(prototype: object | null): boolean {
  return prototype === arrayPrototype || prototype === nodeArrayPrototype;
}

/** Collects own descriptors and rejects accessors before reading their values. */
function effectDataDescriptors(value: object): Record<PropertyKey, PropertyDescriptor> {
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  for (let index = 0; index < keys.length; index++) {
    if (!Object.hasOwn(Reflect.get(descriptors, keys[index]!), 'value')) throw invalidEffectData();
  }
  return descriptors;
}

/** Writes an own data property without consulting inherited setters or descriptor fields. */
function defineEffectData(target: object, key: PropertyKey, value: unknown): void {
  const descriptor = {
    __proto__: null,
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  };
  Object.defineProperty(target, key, descriptor);
}

/** Rejects holes before allocation and copies dense arrays without constructor or species reads. */
function snapshotEffectArray<T, U>(value: readonly T[], copyPart: (part: T) => U): readonly U[] {
  const descriptors = effectDataDescriptors(value);
  const length: number = descriptors.length!.value;
  const keys = Object.keys(descriptors);
  let indexCount = 0;
  for (let offset = 0; offset < keys.length; offset++) {
    const key = keys[offset]!;
    const index = Number(key);
    if (Number.isInteger(index) && index >= 0 && index < length && String(index) === key)
      indexCount++;
  }
  if (indexCount !== length) throw invalidEffectData();
  const copy = new Array<U>(length);
  for (let index = 0; index < length; index++) {
    defineEffectData(copy, index, copyPart(descriptors[index]!.value));
  }
  return Object.freeze(copy);
}

/** Snapshots admitted effect data and retains only the raw import source as a capability. */
function snapshotEffectData<T>(value: T, preserveSource = false): T {
  if (typeof value === 'function') throw invalidEffectData();
  if (value === null || typeof value !== 'object') return value;
  const prototype = effectDataPrototype(value);
  if (types.isUint8Array(value)) {
    if (
      prototype !== bufferPrototype &&
      prototype !== bytePrototype &&
      prototype !== nodeBytePrototype
    )
      throw invalidEffectData();
    // Copy from the typed array's internal slots and restore Buffer behavior on the new view.
    const bytes = new Uint8Array(value);
    return (
      prototype === bufferPrototype ? Object.setPrototypeOf(bytes, bufferPrototype) : bytes
    ) as T;
  }
  if (Array.isArray(value)) {
    if (!isEffectArrayPrototype(prototype)) throw invalidEffectData();
    return snapshotEffectArray(value, (part) => snapshotEffectData(part)) as T;
  }
  if (prototype !== null && prototype !== recordPrototype && prototype !== nodeRecordPrototype)
    throw invalidEffectData();
  const descriptors = effectDataDescriptors(value);
  const record = {};
  const keys = Object.keys(descriptors);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    const { enumerable, value: part } = descriptors[key]!;
    if (enumerable)
      defineEffectData(
        record,
        key,
        preserveSource && key === 'source' ? part : snapshotEffectData(part)
      );
  }
  return Object.freeze(record) as T;
}

/** Captures result-only selectors and callbacks while retaining the original receiver. */
function snapshotResultOnlyExpectation(
  expectation: NanoHostResultOnlyExpectation
): CapturedResultOnlyExpectation {
  const kind = readOwnEffectField(expectation, 'kind');
  const requestId = readOwnEffectField(expectation, 'requestId');
  const originPhysicalEpoch = readOwnEffectField(expectation, 'originPhysicalEpoch');
  const imageSettlement = readOwnEffectField(expectation, 'imageSettlement');
  if (kind === undefined || requestId === undefined) throw invalidEffectData();
  const cleanup = kind === 'bridge.close' || kind === 'sandbox.delete';
  if ((kind === 'sandbox.create' || cleanup) !== (originPhysicalEpoch !== undefined))
    throw new Error('NanoHost result-only physical Epoch origin is invalid.');
  if (imageSettlement && kind !== 'image.acquire' && kind !== 'image.build')
    throw new Error('Preparation image settlement recovery is unavailable.');
  const identity = { requestId, callbackReceiver: expectation };
  if (kind === 'sandbox.create')
    return Object.freeze({
      ...identity,
      kind,
      originPhysicalEpoch: originPhysicalEpoch!,
      consumeResult: (expectation as NanoHostCreateResultOnlyExpectation).consumeResult,
    });
  if (cleanup) {
    const owner = expectation as NanoHostCleanupResultOnlyExpectation;
    const cleanupTarget = snapshotEffectData(readOwnEffectField(owner, 'cleanupTarget'));
    const { consumeResult, consumeUnknown } = owner;
    return Object.freeze({
      ...identity,
      kind,
      originPhysicalEpoch: originPhysicalEpoch!,
      ...(cleanupTarget !== undefined ? { cleanupTarget } : {}),
      ...(consumeResult !== undefined ? { consumeResult } : {}),
      ...(consumeUnknown !== undefined ? { consumeUnknown } : {}),
    });
  }
  return Object.freeze({
    ...identity,
    kind,
    ...(imageSettlement !== undefined
      ? { imageSettlement: snapshotEffectData(imageSettlement) }
      : {}),
  });
}

/** Captures effect data before authority or journal work can suspend admission. */
function snapshotEffectRequest(
  request: NanoHostSessionEffectRequest
): NanoHostSessionEffectRequest & { readonly cleanupTarget?: NanoHostCleanupTarget } {
  const kind = readOwnEffectField(request, 'kind');
  // A raw source is a capability. The store binds its opener when it publishes the command.
  const input = snapshotEffectData(
    readOwnEffectField(request, 'input'),
    kind === 'reference.import'
  );
  if (kind === undefined || input === undefined) throw invalidEffectData();
  const requestId = readOwnEffectField(request, 'requestId');
  const deliveryDeadlineUnixMs = readOwnEffectField(request, 'deliveryDeadlineUnixMs');
  const storageReservation = snapshotEffectData(readOwnEffectField(request, 'storageReservation'));
  const imageSettlement = snapshotEffectData(readOwnEffectField(request, 'imageSettlement'));
  const cleanupCarriage = readOwnEffectField(request, 'cleanupCarriage');
  const cleanupTarget = cleanupCarriage
    ? snapshotEffectData(readOwnEffectField(cleanupCarriage, 'target'))
    : undefined;
  const originalImageExecution = readOwnEffectField(request, 'imageExecution');
  let imageExecution: NanoHostSessionEffectRequest['imageExecution'];
  if (originalImageExecution) {
    const actor = snapshotEffectData(readOwnEffectField(originalImageExecution, 'actor'));
    const workId = readOwnEffectField(originalImageExecution, 'workId');
    if (actor === undefined || workId === undefined) throw invalidEffectData();
    imageExecution = {
      actor,
      workId,
      authorize: originalImageExecution.authorize.bind(originalImageExecution),
    };
  }
  return {
    kind,
    input,
    signal: request.signal,
    beforeDelivery: request.beforeDelivery,
    observeFirstWrite: request.observeFirstWrite,
    consumeResult: request.consumeResult,
    ...(deliveryDeadlineUnixMs !== undefined ? { deliveryDeadlineUnixMs } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(storageReservation !== undefined ? { storageReservation } : {}),
    ...(imageSettlement !== undefined ? { imageSettlement } : {}),
    ...(cleanupCarriage ? { cleanupCarriage } : {}),
    ...(cleanupTarget !== undefined ? { cleanupTarget } : {}),
    ...(imageExecution ? { imageExecution } : {}),
  };
}

/** Immutable view of one original pending slot. Only the store holds its waiter and timers. */
interface PendingEffectView {
  readonly token: symbol;
  readonly state: 'reserving' | 'queued' | 'accepted' | 'resultOnly' | 'retiring';
  readonly storageReservation?: WorkerStorageReservationAcknowledgement;
  readonly cleanupTarget?: NanoHostCleanupTarget | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly deliveryDeadlineUnixMs?: number | undefined;
  readonly deliveryDeadlineMonotonicMs?: number | undefined;
  readonly beforeDelivery?: NanoHostSessionEffectRequest['beforeDelivery'];
  readonly observeFirstWrite?: NanoHostSessionEffectRequest['observeFirstWrite'];
  readonly consumeResult?: NanoHostSessionEffectRequest['consumeResult'];
  /** Original owner of queued or retained result methods. */
  readonly callbackReceiver?: NanoHostSessionEffectRequest | NanoHostResultOnlyExpectation;
  readonly telemetryContext?: TelemetryContext | undefined;
  readonly fileExportAbandoned?: boolean;
  readonly collectionSignal?: AbortSignal;
  readonly imageSettlement?: WorkerImageSettlementIdentity | undefined;
  readonly imageSettlementDeferred?: boolean;
  readonly imageExecution?: Readonly<{
    ref: ExecutionStepRef;
    readState: () => ReturnType<typeof readExecutionJournalInvocation>['state'];
    authorize: () => ReadDecision<void>;
    abandon: (accepted: boolean) => Promise<void>;
    deadlineMonotonicNano: bigint;
    deadlineUnixNano: bigint;
  }>;
  readonly originReadiness?: NanoHostPhysicalReadiness;
  readonly acceptedConnection?: object;
  readonly command: Readonly<Record<string, unknown>> | null;
  readonly requestId: string;
  readonly imageBuildInputServed?: boolean;
  readonly originPhysicalEpoch?: string | undefined;
  readonly resultOnlyGroup?: NanoHostResultOnlyGroup;
}

/** One producer or result-only waiter for a private pending slot. */
interface EffectWaiter {
  readonly reject: (error: Error) => void;
  readonly resolve: (value: unknown) => void;
}

/** Private mutable state owned by PendingEffectStore. */
interface PendingSlot {
  view: PendingEffectView;
  waiter: EffectWaiter | undefined;
  releaseProducer?: () => void;
  collection?: AbortController | undefined;
  collectionTimer?: ReturnType<typeof setTimeout>;
  imageTimer?: ReturnType<typeof setTimeout>;
  collectionDeliveryStarted?: boolean;
  retirement?: {
    readonly exit: UnsentExitFact;
    attempted: boolean;
    retryMs: number;
    inFlight?: Promise<void>;
  };
}

/** Terminal result or uncertain-outcome refusal for one accepted slot. */
type EffectOutcome =
  | { readonly operation: NanoHostEffectOperation; readonly value: unknown }
  | { readonly error: Error };

/** Process-local correlation shared by one bounded result-only expectation set. */
interface NanoHostResultOnlyGroup {
  readonly expectations: readonly CapturedResultOnlyExpectation[];
}

/** Joins only an exact cleanup slot whose original producer allowance has ended. */
function canAdoptCleanupResult(
  expectations: readonly NanoHostResultOnlyExpectation[],
  expectation: NanoHostResultOnlyExpectation,
  pending: PendingEffectView
): boolean {
  return (
    expectations.length === 1 &&
    (expectation.kind === 'bridge.close' || expectation.kind === 'sandbox.delete') &&
    pending.state === 'accepted' &&
    pending.signal?.aborted === true &&
    pending.resultOnlyGroup === undefined &&
    pending.requestId === expectation.requestId &&
    pending.originPhysicalEpoch === expectation.originPhysicalEpoch &&
    (expectation.cleanupTarget
      ? !!pending.cleanupTarget &&
        sameCleanupTarget(expectation.cleanupTarget, pending.cleanupTarget)
      : !pending.cleanupTarget)
  );
}

/** One bounded completed result retained for exact duplicate recognition. */
interface CompletedNanoHostEffect {
  readonly requestId: string;
  readonly resultJson: string;
  readonly fileResult?: NanoHostFileResultIdentity;
  redeliveredConnection?: object;
}

/** Closed labels for unavailable command-poll evidence, never error text or request values. */
type PollDenialFact =
  | 'physical_carriage'
  | 'runtime_target'
  | 'route_admission'
  | 'original_placement_authority'
  | 'original_create_binding'
  | 'producer_preparation'
  | 'producer_authority'
  | 'image_invocation'
  | 'native_handoff';

/**
 * Poller-local and exposure refusals never carry an original invalidity fact.
 * `emptyPoll` is a slot race or a foreign selector: 204, and the command stays queued.
 * `pollerLost` refuses this poller with 409 and also leaves the command queued.
 */
type FirstWriteDecision<T> =
  | Exclude<ReadDecision<T>, { kind: 'unknown' }>
  | { readonly kind: 'unknown'; readonly cause: unknown; readonly pollFact?: PollDenialFact }
  | { readonly kind: 'pollerLost' | 'emptyPoll' | 'refused'; readonly error: Error };

/** Carries affirmative local admission through a temporarily unavailable durable carriage read. */
type CarriageDecision =
  | FirstWriteDecision<void>
  | (Extract<FirstWriteDecision<void>, { kind: 'unknown' }> & {
      readonly admitted: true;
    });

/** The deciding fact for original invalidity. Poller scope and unavailable reads never produce this fact. */
type InvalidFact = Extract<ReadDecision<never>, { kind: 'invalid' }>;

/** Exact original events that can retire a command before its first write. */
type UnsentExitFact =
  | { readonly kind: 'originalInvalid'; readonly fact: InvalidFact }
  | { readonly kind: 'producerAbort'; readonly signal: AbortSignal; readonly error: Error }
  | { readonly kind: 'deadlineExpired'; readonly error: Error }
  | { readonly kind: 'epochReplaced'; readonly epoch: string; readonly error: Error };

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
        signal?: AbortSignal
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
  let currentReadiness: NanoHostPhysicalReadiness | null = null;
  const currentEpoch = () => currentReadiness?.physicalEpoch;
  const pendingEffects = new PendingEffectStore(
    (item) => createReceipts.retireUnsent(item),
    currentEpoch
  );
  const completedEffects = new Map<NanoHostEffectOperation, CompletedNanoHostEffect>();
  const readyPhysicalConnections = new WeakMap<object, NanoHostPhysicalReadiness>();
  let wakePlacementRecovery: (() => void) | undefined;
  // A completed poll distinguishes a live connection from a poll-first successor.
  const completedEffectPollConnections = new WeakSet<object>();
  const createReceipts = new CreateReceiptStore(pendingEffects, currentEpoch);
  const close = () => {
    input.shutdownSignal?.removeEventListener('abort', close);
    pendingEffects.close();
  };
  input.shutdownSignal?.addEventListener('abort', close, { once: true });
  if (input.shutdownSignal?.aborted) close();
  const requireImageDecidingStorage = () => {
    if (!input.settlePreparedImage)
      throw effectTransportError(503, 'NanoHost image deciding storage is unavailable.');
  };
  let harnessLoginHandler: NanoHostHarnessLoginHandler | undefined;

  /** Requires the admitted Host accessor; generation equality cannot identify a physical Host. */
  function requireBoundIdentity(physical: object, identityId: string): void {
    const authority = input.sessionAuthority as NanoHostTransportSessionAuthority & {
      connectionIdentityId?: (connection: object) => string | null;
    };
    if (typeof authority.connectionIdentityId !== 'function')
      throw effectTransportError(503, 'NanoHost admitted Host identity read is unavailable.');
    if (authority.connectionIdentityId(physical) !== identityId)
      throw lostEffectPoller('NanoHost admitted Host identity changed.');
  }

  /** Reads current physical and durable authority for one exact observed connection. */
  function readCurrentCarriage(
    physical: object,
    readiness: NanoHostPhysicalReadiness
  ): CarriageDecision {
    const admitted = readFirstWriteProof(() => {
      if (
        !input.sessionAuthority.mayCarryWork(physical) ||
        (physical as { destroyed?: boolean; closed?: boolean }).destroyed === true ||
        (physical as { closed?: boolean }).closed === true ||
        readiness.providerConflict ||
        currentReadiness !== readiness ||
        readyPhysicalConnections.get(physical) !== readiness ||
        input.sessionAuthority.connectionGeneration(physical) !== readiness.connectionGeneration
      )
        throw lostEffectPoller('NanoHost effect connection readiness changed.');
      requireBoundIdentity(physical, readiness.runtimeTarget.identityId);
    });
    if (admitted.kind !== 'valid') return labelUnavailablePollFact(admitted, 'physical_carriage');
    const durable = readFirstWriteProof(() => {
      requireCurrentReadiness(readiness);
    });
    return durable.kind === 'unknown'
      ? { ...durable, admitted: true, pollFact: 'runtime_target' }
      : durable;
  }

  /** Requires current physical and durable authority at a carriage barrier. */
  function assertCurrentCarriage(physical: object, readiness: NanoHostPhysicalReadiness): void {
    const decision = readCurrentCarriage(physical, readiness);
    if (decision.kind !== 'valid') throw firstWriteError(decision);
  }

  /** Repeats the committed original claim and complete Create binding at both delivery barriers. */
  function readOriginalPlacement(
    readiness: NanoHostPhysicalReadiness,
    operation: NanoHostEffectOperation,
    command: Readonly<Record<string, unknown>>,
    reservation?: WorkerStorageReservationAcknowledgement,
    firstWrite = true
  ): FirstWriteDecision<number | undefined> {
    if (
      ![
        'sandbox.create',
        'sandbox.delete',
        'bridge.open',
        'bridge.close',
        'reference.import',
        'file.export',
      ].includes(operation)
    )
      return { kind: 'valid', value: undefined };
    const carried =
      command.placement === undefined
        ? undefined
        : WorkerStoragePlacementRecordSchema.safeParse(command.placement);
    if (carried && !carried.success)
      return invalidPlacement(400, 'NanoHost original placement is invalid.');
    const placement = carried?.data;
    const fileEffect = operation === 'reference.import' || operation === 'file.export';
    const providerAddress =
      placement?.providerAddress ?? (fileEffect ? command.sandboxId : undefined);
    if (typeof providerAddress !== 'string')
      return invalidPlacement(400, 'NanoHost original placement is invalid.');
    const { provider, runtimeTarget, physicalEpoch } = readiness;
    if (
      placement &&
      (placement.providerAddress !== workerStorageProviderAddress(placement.sandboxRuntimeId) ||
        placement.releaseProofRef !== null ||
        placement.runtimeTargetId !== runtimeTarget.targetId ||
        placement.originHostEpochId !== physicalEpoch ||
        placement.providerGatewayRef !== provider.providerGatewayRef)
    )
      return invalidPlacement(409, 'NanoHost original placement authority changed.');
    const source = readEffectFact(() =>
      readRuntimeTargetOwner(runtimeTarget, (owner) =>
        readScopedHeldWorkerStoragePlacement(owner, {
          providerGatewayRef: provider.providerGatewayRef,
          providerWorkspace: placement?.providerWorkspace ?? provider.providerWorkspace,
          runtimeTargetId: runtimeTarget.targetId,
          originHostEpochId: physicalEpoch,
          providerAddress,
        })
      )
    );
    if (source.kind !== 'valid') return source;
    const scoped = source.value;
    if (scoped.kind !== 'found')
      return invalidPlacement(409, 'NanoHost original placement is absent or invalid.');
    if (firstWrite && operation !== 'sandbox.delete' && operation !== 'bridge.close') {
      const closure = readEffectFact(() =>
        readCorePlacementRetirement(runtimeTarget.coreDb, null, scoped.placement.sandboxRuntimeId)
      );
      if (closure.kind !== 'valid') return closure;
      if (closure.value)
        return invalidPlacement(409, 'NanoHost original placement ingress is permanently closed.');
    }
    if (fileEffect && firstWrite && scoped.placement.providerNativeId === null)
      return {
        kind: 'unknown',
        cause: new Error('NanoHost original file placement is awaiting Create.'),
        pollFact: 'original_create_binding',
      };
    if (!placement) return { kind: 'valid', value: undefined };
    if (stableNanoHostEffectJson(scoped.placement) !== stableNanoHostEffectJson(placement))
      return invalidPlacement(409, 'NanoHost original placement authority changed.');
    if (operation === 'sandbox.create') {
      if (
        reservation?.firstCommit !== true ||
        reservation.binding.storageRef !== placement.storageRef ||
        reservation.binding.attachmentGeneration !== placement.writerGeneration ||
        reservation.binding.runtimeTargetId !== placement.runtimeTargetId ||
        reservation.binding.state !== 'reserved'
      )
        return invalidPlacement(
          409,
          'NanoHost first Create requires this reservation first-commit acknowledgement.'
        );
      const { placement: _placement, requestId, ...payload } = command;
      const deadline = Date.parse(placement.createDeadline);
      const digest = `sha256:${createHash('sha256').update(stableNanoHostEffectJson(payload)).digest('hex')}`;
      if (
        requestId !== placement.createOperationId ||
        payload.leaseId !== placement.createAttemptId ||
        digest !== placement.createPayloadDigest ||
        placement.createPrincipalRef !== readiness.provider.createPrincipalRef ||
        placement.providerWorkspace !== readiness.provider.providerWorkspace ||
        deadline <= Date.now()
      )
        return invalidPlacement(409, 'NanoHost original Create binding is invalid.');
      const storage = payload.storage as Record<string, unknown> | undefined;
      if (
        !storage ||
        storage.storageRef !== placement.storageRef ||
        storage.attachmentGeneration !== placement.writerGeneration
      )
        return invalidPlacement(409, 'NanoHost original storage binding is invalid.');
      if (firstWrite) {
        // This original Core stop remains authoritative even for a queued command with a live Native reservation.
        const ingress = readEffectFact(() =>
          requireSchedulerExecutionAttempt(runtimeTarget.coreDb, placement.createAttemptId)
        );
        if (ingress.kind !== 'valid') return ingress;
        if (ingress.value.backendId !== 'nanohost' || ingress.value.phase !== 'open')
          return invalidPlacement(409, 'NanoHost original Create ingress is closed.');
      }
      return { kind: 'valid', value: deadline };
    }
    if (operation === 'sandbox.delete' && placement.providerNativeId === null)
      return invalidPlacement(409, 'NanoHost original Delete has no expected native identity.');
    return { kind: 'valid', value: undefined };
  }

  /** Both producer entries check the same pending slot before taking it. */
  function assertEffectSlotFree(
    operation: NanoHostEffectOperation,
    request: NanoHostSessionEffectRequest,
    requestId: string
  ): void {
    if (!pendingEffects.has(operation)) return;
    if (operation === 'file.export' && request.input.purpose === 'artifact-submission')
      throw new OperationError(
        'artifact_capture_busy',
        'Another file capture is still in progress. Use a new request after it settles.',
        409
      );
    throw new NanoHostEffectNotEnqueuedError(operation, requestId);
  }

  return {
    close,
    readAcceptedProviderReadiness(target) {
      if (
        !target ||
        !['identityId', 'deploymentId', 'targetId'].every(
          (key) =>
            typeof target[key as keyof NanoHostProviderReadinessTarget] === 'string' &&
            String(target[key as keyof NanoHostProviderReadinessTarget]).length > 0 &&
            String(target[key as keyof NanoHostProviderReadinessTarget]).length <= 512
        ) ||
        !Number.isSafeInteger(target.connectionGeneration) ||
        target.connectionGeneration < 1
      )
        throw effectTransportError(400, 'NanoHost provider readiness selection is invalid.');
      try {
        requireNanoHostPhysicalEpoch(target.physicalEpoch);
      } catch {
        throw effectTransportError(400, 'NanoHost provider readiness epoch is invalid.');
      }
      const selected = { ...target };
      const accepted = currentReadiness;
      if (!accepted) throw effectTransportError(503, 'NanoHost provider readiness is unavailable.');
      const assertCurrent = () => {
        if (!matchesCleanupTarget(selected, accepted))
          throw effectTransportError(409, 'NanoHost provider readiness selection changed.');
        try {
          assertCurrentCarriage(accepted.physicalConnection, accepted);
        } catch (error) {
          if ((error as { status?: number }).status === 503) throw error;
          throw effectTransportError(409, 'NanoHost provider readiness authority changed.');
        }
      };
      assertCurrent();
      const { physicalEpoch: _epoch, ...provider } = accepted.provider;
      return Object.freeze({ ...provider, assertCurrent });
    },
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
    bindPlacementRecoveryWake(wake) {
      wakePlacementRecovery = wake;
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
      carrier?: NanoHostSessionEffectRequest
    ) {
      const effectPromise = (async () => {
        pendingEffects.assertOpen();
        if (carrier) {
          const carriedRequest = snapshotEffectRequest(carrier);
          if (carriedRequest.cleanupCarriage)
            throw new Error('NanoHost recovery cleanup requires the queued dispatcher.');
          const { operation: carriedOperation, requestId: carriedRequestId } =
            requireEffectRequest(carriedRequest);
          if (
            carriedOperation === 'sandbox.create' &&
            carriedRequest.storageReservation?.firstCommit !== true
          )
            throw effectTransportError(
              409,
              'NanoHost first Create requires this reservation first-commit acknowledgement.'
            );
          const createEpoch = readyPhysicalConnections.get(requestOrConnection)?.physicalEpoch;
          const createClaim =
            carriedOperation === 'sandbox.create'
              ? createReceipts.admitProducer(createEpoch, carriedRequestId)
              : undefined;
          let accepted: NanoHostPhysicalReadiness;
          let handler: NonNullable<CreateNanoHostSessionDispatchInput['effectHandler']>;
          try {
            requireAuthoritativeSession(input.sessionAuthority, requestOrConnection);
            const retirement = pendingEffects.retryRetiring(carriedOperation);
            if (retirement) await retirement;
            if (!createClaim)
              assertEffectSlotFree(carriedOperation, carriedRequest, carriedRequestId);
            const readiness = readyPhysicalConnections.get(requestOrConnection);
            if (!readiness)
              throw effectTransportError(409, 'NanoHost direct effect readiness is unavailable.');
            accepted = readiness;
            assertCurrentCarriage(requestOrConnection, accepted);
            requireEffectRead(
              readOriginalPlacement(
                accepted,
                carriedOperation,
                { ...carriedRequest.input, requestId: carriedRequest.requestId },
                carriedRequest.storageReservation
              )
            );
            if (!input.effectHandler)
              throw new Error('NanoHost direct effect handler is not configured.');
            handler = input.effectHandler;
          } catch (error) {
            if (createClaim) createReceipts.rollbackProducer(createEpoch, createClaim);
            throw error;
          }
          if (!createClaim)
            assertEffectSlotFree(carriedOperation, carriedRequest, carriedRequestId);
          const pending = pendingEffects.admitDirect(
            carriedOperation,
            carriedRequestId,
            requestOrConnection,
            accepted.physicalEpoch,
            createClaim
          );
          if (!createClaim) completedEffects.delete(carriedOperation);
          try {
            const result = await handler(carriedRequest);
            assertCurrentCarriage(requestOrConnection, accepted);
            if (!pendingEffects.owns(carriedOperation, pending))
              throw effectTransportError(409, 'NanoHost direct effect outcome is unknown.');
            if (createClaim) createReceipts.finishDirect(accepted.physicalEpoch, pending);
            pendingEffects.completeNow(carriedOperation, pending, {
              operation: carriedOperation,
              value: result,
            });
            return result;
          } catch (error) {
            if (pendingEffects.owns(carriedOperation, pending)) {
              if (createClaim) createReceipts.fencePending(pending);
              await input.sessionAuthority.closePhysicalConnection(requestOrConnection);
            }
            throw error;
          }
        }

        const originalRequest = requestOrConnection as NanoHostSessionEffectRequest;
        const request = snapshotEffectRequest(originalRequest);
        const { operation, requestId } = requireEffectRequest(request);
        if (request.imageSettlement) {
          WorkerImageSettlementIdentitySchema.parse(request.imageSettlement);
          if (!input.coreDb || !['image.acquire', 'image.build'].includes(operation)) {
            throw new Error('Preparation image settlement is unavailable for this effect.');
          }
          const readiness = currentReadiness;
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
                    'leaseId',
                    'packageSnapshotId',
                    'requestId',
                    'sandboxId',
                    'placement',
                  ];
          if (Object.keys(request.input).some((key) => !allowed.includes(key))) {
            throw effectTransportError(400, 'NanoHost effect command contains an unowned field.');
          }
          command = { ...request.input, requestId };
        }
        if (holdFirstCarriage && request.imageSettlement && operation === 'image.build')
          throw new NanoHostEffectNotEnqueuedError(
            operation,
            requestId,
            'NanoHost effect first carriage is held.'
          );
        if (operation === 'sandbox.create' && request.cleanupCarriage)
          throw new NanoHostEffectNotEnqueuedError(operation, requestId);
        const retirement = pendingEffects.retryRetiring(operation);
        if (retirement) await retirement;
        pendingEffects.assertOpen();
        const createEpoch = currentReadiness?.physicalEpoch;
        const createClaim =
          operation === 'sandbox.create'
            ? createReceipts.admitProducer(createEpoch, requestId)
            : undefined;
        if (!createClaim) assertEffectSlotFree(operation, request, requestId);
        let readiness: NanoHostPhysicalReadiness;
        let createDeadline: number | undefined;
        try {
          if (!currentReadiness)
            throw new Error('NanoHost effect dispatch has no current physical Epoch authority.');
          readiness = currentReadiness;
          assertCurrentCarriage(readiness.physicalConnection, readiness);
          createDeadline = requireEffectRead(
            readOriginalPlacement(readiness, operation, command, request.storageReservation, false)
          );
        } catch (error) {
          if (createClaim) createReceipts.rollbackProducer(createEpoch, createClaim);
          throw error;
        }
        if (createDeadline !== undefined)
          deliveryDeadlineUnixMs = Math.min(deliveryDeadlineUnixMs ?? Infinity, createDeadline);
        const originPhysicalEpoch = readiness.physicalEpoch;
        let imageExecution: PendingEffectView['imageExecution'];
        if (operation === 'image.acquire' && request.imageSettlement) {
          const coreDb = input.coreDb!;
          const provenance = request.imageExecution;
          if (!provenance) throw new Error('Image execution provenance is unavailable.');
          requireEffectRead(readFirstWriteProof(provenance.authorize));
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
            const retirement = pendingEffects.retryRetiring(operation);
            if (retirement) await retirement;
            pendingEffects.assertOpen();
            requireEffectRead(readFirstWriteProof(provenance.authorize));
            deliverable =
              currentReadiness === readiness &&
              requireCurrentReadiness(readiness) === originPhysicalEpoch &&
              !pendingEffects.has(operation);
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
            readState: () => readExecutionJournalInvocation(coreDb, admitted.ref).state,
            authorize: provenance.authorize,
            abandon: (accepted) => abandonImageExecution(coreDb, admitted.ref, accepted),
            deadlineUnixNano: admitted.control.deadlineUnixNano!,
            deadlineMonotonicNano:
              admitted.clock.admittedMonotonicNano +
              admitted.control.deadlineUnixNano! -
              admitted.clock.admittedUnixNano,
          };
        }
        if (request.cleanupCarriage) {
          if (
            (operation !== 'bridge.close' && operation !== 'sandbox.delete') ||
            !request.cleanupTarget ||
            !matchesCleanupTarget(request.cleanupTarget, readiness)
          )
            throw new NanoHostEffectNotEnqueuedError(operation, requestId);
          // There is no await between claiming the continuation and queueing the command.
          request.cleanupCarriage.assertCurrent();
          request.cleanupCarriage.admit({ kind: operation, requestId });
        }
        if (!createClaim) {
          assertEffectSlotFree(operation, request, requestId);
          completedEffects.delete(operation);
        }
        return new Promise<unknown>((resolve, reject) => {
          pendingEffects.enqueue(
            operation,
            {
              ...(request.storageReservation
                ? { storageReservation: request.storageReservation }
                : {}),
              telemetryContext: captureTelemetryContext(),
              ...(request.cleanupTarget ? { cleanupTarget: request.cleanupTarget } : {}),
              signal: request.signal,
              deliveryDeadlineUnixMs,
              deliveryDeadlineMonotonicMs:
                operation === 'workspace.collect'
                  ? performance.now() + WORKSPACE_COLLECTION_POLL_MS
                  : liveFileExport
                    ? performance.now() + LIVE_FILE_EXPORT_WAIT_MS
                    : undefined,
              beforeDelivery: request.beforeDelivery,
              observeFirstWrite: request.observeFirstWrite,
              consumeResult: request.consumeResult,
              ...(request.beforeDelivery || request.consumeResult
                ? { callbackReceiver: originalRequest }
                : {}),
              ...(request.imageSettlement ? { imageSettlement: request.imageSettlement } : {}),
              ...(imageExecution ? { imageExecution: Object.freeze(imageExecution) } : {}),
              command,
              originPhysicalEpoch,
              originReadiness: readiness,
              requestId,
            },
            { resolve, reject },
            createClaim,
            liveFileExport
          );
        });
      })();
      void effectPromise.catch(() => undefined);
      return effectPromise;
    },

    expectResultOnly(originalExpectations) {
      pendingEffects.assertOpen();
      const prototype = effectDataPrototype(originalExpectations);
      if (!isEffectArrayPrototype(prototype) || !Array.isArray(originalExpectations))
        throw invalidEffectData();
      const expectations = snapshotEffectArray(originalExpectations, snapshotResultOnlyExpectation);
      if (
        expectations.length === 0 ||
        expectations.length > NANO_HOST_EFFECT_OPERATIONS.length ||
        new Set(expectations.map(({ kind }) => kind)).size !== expectations.length
      ) {
        throw new Error('NanoHost result-only expectations are empty, duplicate, or unbounded.');
      }
      for (const expectation of expectations) {
        const create = expectation.kind === 'sandbox.create';
        const cleanupExpectation =
          expectation.kind === 'bridge.close' || expectation.kind === 'sandbox.delete';
        if (
          create &&
          (expectations.length !== 1 || typeof expectation.consumeResult !== 'function')
        ) {
          throw new Error('NanoHost Create recovery requires one exact acknowledgement owner.');
        }
        if (create || cleanupExpectation) {
          requireStoredNanoHostPhysicalEpoch(expectation.originPhysicalEpoch);
        }
        if (!expectation.imageSettlement) continue;
        WorkerImageSettlementIdentitySchema.parse(expectation.imageSettlement);
        if (!input.coreDb || !['image.acquire', 'image.build'].includes(expectation.kind)) {
          throw new Error('Preparation image settlement recovery is unavailable.');
        }
      }
      const cleanupExpectations = expectations.filter(
        (expectation) =>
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
      for (const expectation of expectations) {
        if (
          ![
            'bridge.close',
            'image.acquire',
            'image.build',
            'sandbox.create',
            'sandbox.delete',
          ].includes(expectation.kind) ||
          !/^[0-9a-f]{64}$/.test(expectation.requestId)
        ) {
          throw new Error('NanoHost result-only expectation conflicts with current effect state.');
        }
      }
      const checkOccupancy = () => {
        for (const expectation of expectations) {
          const pending = pendingEffects.get(expectation.kind);
          if (pending && !canAdoptCleanupResult(expectations, expectation, pending))
            throw new Error(
              'NanoHost result-only expectation conflicts with current effect state.'
            );
        }
      };
      const afterRetirement = (next: () => Promise<NanoHostResultOnlySettlement>) => {
        const retirements = expectations.flatMap(({ kind }) => {
          const retry = pendingEffects.retryRetiring(kind);
          return retry ? [retry] : [];
        });
        return retirements.length ? Promise.all(retirements).then(next) : next();
      };
      const register = () => {
        const retained = readRetainedResult();
        if (retained) return Promise.resolve(retained);
        checkOccupancy();
        for (const expectation of expectations) {
          if (expectation.kind === 'sandbox.create')
            createReceipts.assertColdAvailable(expectation);
        }
        const resultPromise = new Promise<NanoHostResultOnlySettlement>((resolve, reject) => {
          const group: NanoHostResultOnlyGroup = Object.freeze({ expectations });
          const waiter = {
            reject,
            resolve: (value: unknown) => resolve(value as NanoHostResultOnlySettlement),
          };
          for (const expectation of group.expectations) {
            if (expectation.kind === 'sandbox.create')
              createReceipts.admitCold(expectation, group, waiter);
            else pendingEffects.register(expectation, group, waiter);
          }
        });
        void resultPromise.catch(() => undefined);
        return resultPromise;
      };
      return afterRetirement(() => {
        const coreDb = input.coreDb;
        if (
          coreDb &&
          expectations.some((value) => value.kind === 'image.acquire' && value.imageSettlement)
        ) {
          checkOccupancy();
          return (async () => {
            for (const expectation of expectations) {
              if (expectation.kind !== 'image.acquire' || !expectation.imageSettlement) continue;
              const rows = coreDb.sqlite
                .prepare(`SELECT execution_id, step_id FROM control_execution_steps
            WHERE json_extract(invocation_json, '$.carriage.operation') = 'image.acquire'
            AND json_extract(invocation_json, '$.carriage.requestId') = ?
            AND json_extract(control_json, '$.kind') = 'resolve-setup'`)
                .all(expectation.requestId) as { execution_id: string; step_id: string }[];
              if (rows.length > 1) throw new WorkerImageSettlementConflict();
              if (rows[0])
                await abandonImageExecution(
                  coreDb,
                  {
                    execution: { owner: { kind: 'server' }, executionId: rows[0].execution_id },
                    stepId: rows[0].step_id,
                  },
                  true
                );
            }
            return afterRetirement(register);
          })();
        }
        return register();
      });
    },

    async poll(physicalConnection, operation, telemetryHeaders, recheckAdmission, send) {
      pendingEffects.assertOpen();
      const pollingReadiness = readyPhysicalConnections.get(physicalConnection);
      if (!pollingReadiness) {
        throw new Error('NanoHost physical connection has not completed durable readiness.');
      }
      const carriage = readCurrentCarriage(physicalConnection, pollingReadiness);
      if (carriage.kind !== 'valid') throw firstWriteError(carriage);
      const admission = readFirstWriteProof(recheckAdmission);
      if (admission.kind !== 'valid')
        throw firstWriteError(labelUnavailablePollFact(admission, 'route_admission'));
      const pollingPhysicalEpoch = pollingReadiness.physicalEpoch;
      for (const [candidateOperation, candidate] of pendingEffects.entries()) {
        assertCurrentCarriage(physicalConnection, pollingReadiness);
        if (
          !candidate.resultOnlyGroup ||
          candidate.originPhysicalEpoch === undefined ||
          candidate.originPhysicalEpoch === pollingPhysicalEpoch
        ) {
          continue;
        }
        if (candidateOperation === 'sandbox.create') createReceipts.fencePending(candidate);
        await pendingEffects.complete(candidateOperation, candidate, {
          error: new Error(
            'NanoHost cleanup result-only origin physical Epoch is absent from the current coordinator.'
          ),
        });
      }
      const priorConnectionEffects = pendingEffects
        .entries()
        .filter(([candidateOperation, candidate]) => {
          const completedPoll = completedEffectPollConnections.has(physicalConnection);
          if (candidateOperation === 'sandbox.create')
            return createReceipts.consultCreatePoll(candidate, physicalConnection, completedPoll);
          return (
            (candidate.resultOnlyGroup && !completedPoll) ||
            (candidate.state === 'accepted' && candidate.acceptedConnection !== physicalConnection)
          );
        });
      if (priorConnectionEffects.length > 0) {
        const mutatingOutcomeUnknown = priorConnectionEffects.some(
          ([candidateOperation, candidate]) =>
            candidate.resultOnlyGroup || !isConnectionEphemeralEffect(candidateOperation)
        );
        const unknown = effectTransportError(
          409,
          mutatingOutcomeUnknown
            ? 'NanoHost accepted effect outcome is unknown; successor connection fenced.'
            : 'NanoHost accepted effect outcome is unknown after connection replacement.'
        );
        const rejectedResultOnlyGroups = new Set<NanoHostResultOnlyGroup>();
        for (const [candidateOperation, candidate] of priorConnectionEffects) {
          assertCurrentCarriage(physicalConnection, pollingReadiness);
          if (!pendingEffects.owns(candidateOperation, candidate)) continue;
          if (
            candidate.resultOnlyGroup &&
            rejectedResultOnlyGroups.has(candidate.resultOnlyGroup)
          ) {
            continue;
          }
          if (candidate.resultOnlyGroup) {
            rejectedResultOnlyGroups.add(candidate.resultOnlyGroup);
          }
          if (candidateOperation === 'sandbox.create') createReceipts.fencePending(candidate);
          const original = candidate.resultOnlyGroup?.expectations.find(
            (expectation) =>
              expectation.kind === candidateOperation &&
              expectation.requestId === candidate.requestId
          );
          const consumeUnknown =
            original &&
            'cleanupTarget' in original &&
            original.cleanupTarget &&
            original.consumeUnknown &&
            matchesCleanupTarget(original.cleanupTarget, pollingReadiness)
              ? original.consumeUnknown
              : undefined;
          const outcome =
            candidateOperation === 'sandbox.delete' &&
            candidate.state === 'accepted' &&
            candidate.originPhysicalEpoch !== undefined
              ? new NanoHostAcceptedDeleteOutcomeUnknown(
                  candidate.requestId,
                  candidate.originPhysicalEpoch,
                  unknown.message
                )
              : unknown;
          await pendingEffects.complete(
            candidateOperation,
            candidate,
            { error: outcome },
            true,
            consumeUnknown
              ? async () => {
                  input.sessionAuthority.fencePredecessor(
                    pollingReadiness.runtimeTarget.identityId,
                    pollingReadiness.connectionGeneration
                  );
                  await consumeUnknown.call(original?.callbackReceiver).catch(() => undefined);
                }
              : undefined
          );
        }
        if (mutatingOutcomeUnknown) {
          try {
            await input.sessionAuthority.closePhysicalConnection(physicalConnection);
          } catch (cause) {
            // The authority already fenced this connection. A failed publication cannot change the poll refusal.
            unknown.cause = cause;
          }
          throw unknown;
        }
      }
      assertCurrentCarriage(physicalConnection, pollingReadiness);
      const pending = pendingEffects.get(operation);
      if (!pending) {
        completedEffectPollConnections.add(physicalConnection);
        return null;
      }
      if (pending.state === 'retiring') {
        await pendingEffects.continueRetirement(operation, pending);
        completedEffectPollConnections.add(physicalConnection);
        return null;
      }
      if (
        pending.command &&
        pending.originPhysicalEpoch !== undefined &&
        pending.originPhysicalEpoch !== pollingPhysicalEpoch
      ) {
        if (pending.state === 'queued')
          await pendingEffects.retireUnsent(operation, pending, {
            kind: 'epochReplaced',
            epoch: pollingPhysicalEpoch,
            error: new Error('NanoHost queued effect origin physical Epoch is no longer current.'),
          });
        completedEffectPollConnections.add(physicalConnection);
        return null;
      }
      if (pending.state !== 'queued' || !pending.command || holdFirstCarriage) {
        completedEffectPollConnections.add(physicalConnection);
        return null;
      }
      const originalCommand = pending.command;
      const originalReadiness = pending.originReadiness ?? pollingReadiness;
      const ownsUnsent = () => {
        const current = pendingEffects.get(operation);
        return current?.token === pending.token && current.state === 'queued';
      };
      const preflight = (): FirstWriteDecision<void> => {
        if (!ownsUnsent())
          return { kind: 'emptyPoll', error: lostEffectPoller('NanoHost effect slot changed.') };
        const current = readCurrentCarriage(physicalConnection, pollingReadiness);
        if (current.kind !== 'valid') return current;
        const originalProvider = originalReadiness.provider;
        const pollingProvider = pollingReadiness.provider;
        if (
          pollingReadiness.runtimeTarget.targetId !== originalReadiness.runtimeTarget.targetId ||
          pollingReadiness.runtimeTarget.identityId !==
            originalReadiness.runtimeTarget.identityId ||
          pollingReadiness.runtimeTarget.deploymentId !==
            originalReadiness.runtimeTarget.deploymentId ||
          pollingProvider.providerGatewayRef !== originalProvider.providerGatewayRef ||
          (['sandbox.create', 'reference.import', 'file.export'].includes(operation) &&
            pollingProvider.providerWorkspace !== originalProvider.providerWorkspace) ||
          (operation === 'sandbox.create' &&
            pollingProvider.createPrincipalRef !== originalProvider.createPrincipalRef)
        )
          return {
            kind: 'emptyPoll',
            error: lostEffectPoller('NanoHost effect poller does not match the original selector.'),
          };
        if (
          pending.cleanupTarget &&
          !matchesCleanupTarget(pending.cleanupTarget, pollingReadiness)
        ) {
          // Contract violation: current authority proved a later generation of this same pin.
          // A foreign selector already returned empty above, so it cannot retire this command.
          const pin = pending.cleanupTarget;
          const provedSuccessor =
            pollingReadiness.runtimeTarget.targetId === pin.targetId &&
            pollingReadiness.runtimeTarget.identityId === pin.identityId &&
            pollingReadiness.runtimeTarget.deploymentId === pin.deploymentId &&
            pollingReadiness.physicalEpoch === pin.physicalEpoch &&
            pollingReadiness.connectionGeneration > pin.connectionGeneration;
          if (!provedSuccessor)
            return {
              kind: 'pollerLost',
              error: lostEffectPoller('NanoHost effect connection readiness changed.'),
            };
          const error = new Error('NanoHost recovery cleanup generation changed before delivery.');
          void pendingEffects.retireUnsent(operation, pending, {
            kind: 'originalInvalid',
            fact: { kind: 'invalid', error },
          });
          throw error;
        }
        if (!effectAllowanceIsLive(pending))
          return {
            kind: 'invalid',
            error: effectTransportError(409, 'NanoHost original effect allowance ended.'),
          };
        const placement = readOriginalPlacement(
          originalReadiness,
          operation,
          originalCommand,
          pending.storageReservation
        );
        if (placement.kind !== 'valid')
          return labelUnavailablePollFact(placement, 'original_placement_authority');
        return labelUnavailablePollFact(readFirstWriteProof(recheckAdmission), 'route_admission');
      };
      const refuseWrite = async (
        decision: Exclude<FirstWriteDecision<void>, { kind: 'valid' }>
      ) => {
        if (!ownsUnsent()) return false;
        switch (decision.kind) {
          case 'unknown':
          case 'refused':
          case 'pollerLost':
            // Contract violation: refuse this poller. Slot and selector loss stay empty below.
            throw firstWriteError(decision);
          case 'emptyPoll':
            return false;
          case 'invalid': {
            const signal = pending.signal;
            const exit: UnsentExitFact = signal?.aborted
              ? { kind: 'producerAbort', signal, error: decision.error }
              : effectDeadlineExpired(pending)
                ? { kind: 'deadlineExpired', error: decision.error }
                : { kind: 'originalInvalid', fact: decision };
            await pendingEffects.retireUnsent(operation, pending, exit);
            return false;
          }
        }
      };
      const initial = preflight();
      if (initial.kind !== 'valid') {
        await refuseWrite(initial);
        return null;
      }
      const commit: CommitEffectCarriage = async (write) => {
        if (!ownsUnsent()) return false;
        const image = pending.imageExecution;
        let original:
          | Awaited<
              ReturnType<ReturnType<typeof createExecutionStepJournalReader>['readInvocation']>
            >
          | undefined;
        if (image) {
          try {
            original = await createExecutionStepJournalReader(input.coreDb!, {
              kind: 'server',
            }).readInvocation(image.ref);
          } catch (cause) {
            return refuseWrite({ kind: 'unknown', cause, pollFact: 'image_invocation' });
          }
        }
        const proof = await prepareFirstWriteProof(
          pending.beforeDelivery,
          pending.callbackReceiver
        );
        const current = preflight();
        if (current.kind !== 'valid') return refuseWrite(current);
        if (proof.kind !== 'valid')
          return refuseWrite(labelUnavailablePollFact(proof, 'producer_preparation'));
        if (send && !image && !proof.value)
          throw effectTransportError(
            409,
            'NanoHost effect first-write owner proof is unavailable.'
          );
        const owner = readFirstWriteProof(proof.value);
        if (owner.kind !== 'valid')
          return refuseWrite(labelUnavailablePollFact(owner, 'producer_authority'));
        if (image) {
          const authority = image.authorize();
          if (authority.kind !== 'valid')
            return refuseWrite(labelUnavailablePollFact(authority, 'producer_authority'));
          const currentIntent = readEffectFact(() =>
            readExecutionJournalInvocation(input.coreDb!, image.ref)
          );
          if (currentIntent.kind !== 'valid')
            return refuseWrite(labelUnavailablePollFact(currentIntent, 'image_invocation'));
          if (
            original?.state !== 'intent' ||
            original.remainingMs <= 0 ||
            currentIntent.value.state !== 'intent' ||
            currentIntent.value.remainingMs <= 0 ||
            effectDeadlineExpired(pending)
          )
            return refuseWrite({
              kind: 'invalid',
              error: effectTransportError(409, 'Image delivery authority is no longer usable.'),
            });
        }
        const final = preflight();
        if (final.kind !== 'valid') return refuseWrite(final);
        // Acceptance and the first physical write share one synchronous turn.
        return pendingEffects.commitFirstWrite(operation, pending, physicalConnection, () => {
          if (operation === 'sandbox.create')
            createReceipts.onCreateAccepted(pending, pollingReadiness);
          completedEffectPollConnections.add(physicalConnection);
          write();
          pending.observeFirstWrite?.();
        });
      };
      let command = { ...snapshotEffectData(originalCommand, operation === 'reference.import') };
      if (operation === 'image.build') {
        const { dockerfile: _dockerfile, ...metadata } = command;
        command = metadata;
      }
      try {
        if (telemetryHeaders) injectTelemetryContext(pending.telemetryContext, telemetryHeaders);
        const accepted = send
          ? await send(command, commit, pending.signal)
          : await commit(() => {});
        return accepted ? command : null;
      } catch (error) {
        throw ownsUnsent() ? firstWriteCallbackError(error) : error;
      }
    },

    async imageBuildInput(physicalConnection, request, recheckAdmission, send) {
      pendingEffects.assertOpen();
      if (holdFirstCarriage)
        throw effectTransportError(503, 'NanoHost image input first carriage is held.');
      const readiness = readyPhysicalConnections.get(physicalConnection);
      if (!readiness)
        throw effectTransportError(
          409,
          'NanoHost physical connection has not completed durable readiness.'
        );
      assertCurrentCarriage(physicalConnection, readiness);
      requireEffectRead(readFirstWriteProof(recheckAdmission));
      const requestId = await readImageBuildInputRequest(request);
      const pending = pendingEffects.get('image.build');
      const command = pending?.command;
      if (
        !pending ||
        !command ||
        pending.state !== 'accepted' ||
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
      try {
        await send(
          { body: Buffer.from(body), byteLength, requestId, sha256 },
          async (write) => {
            const proof = await prepareFirstWriteProof(
              pending.beforeDelivery,
              pending.callbackReceiver
            );
            if (proof.kind !== 'valid') throw firstWriteError(proof);
            if (!proof.value)
              throw effectTransportError(
                409,
                'NanoHost image input first-write owner proof is unavailable.'
              );
            assertCurrentCarriage(physicalConnection, readiness);
            requireEffectRead(readFirstWriteProof(recheckAdmission));
            if (
              !pendingEffects.owns('image.build', pending) ||
              pending.command !== command ||
              pending.state !== 'accepted' ||
              pending.acceptedConnection !== physicalConnection ||
              pending.requestId !== requestId ||
              pending.originPhysicalEpoch !== readiness.physicalEpoch ||
              pending.imageBuildInputServed
            ) {
              throw effectTransportError(
                409,
                'NanoHost image build input has no matching request.'
              );
            }
            requireEffectRead(readFirstWriteProof(proof.value));
            if (!effectAllowanceIsLive(pending))
              throw effectTransportError(409, 'NanoHost image build input allowance ended.');
            return pendingEffects.writeBuildInput(pending, physicalConnection, write);
          },
          pending.signal
        );
      } catch (error) {
        const current = pendingEffects.get('image.build');
        if (current?.token === pending.token && !current.imageBuildInputServed)
          throw firstWriteCallbackError(error);
        throw error;
      }
    },

    async readiness(physicalConnection, body, selection, signal) {
      if (!isNanoHostPhysicalConnectionContext(physicalConnection)) {
        throw new Error('NanoHost readiness requires a native physical connection.');
      }
      requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
      const parsed = ProviderReadinessBodySchema.safeParse(
        parseJsonObject(body, 'NanoHost readiness body is invalid.')
      );
      if (!parsed.success)
        throw effectTransportError(400, 'NanoHost provider readiness body is invalid.');
      const readiness = Object.freeze(parsed.data);
      const physicalEpoch = requireNanoHostPhysicalEpoch(readiness.physicalEpoch);
      const previous = readyPhysicalConnections.get(physicalConnection);
      if (previous) {
        if (
          previous.providerConflict ||
          stableNanoHostEffectJson(previous.provider) !== stableNanoHostEffectJson(readiness)
        ) {
          previous.providerConflict = true;
          throw effectTransportError(
            409,
            'NanoHost provider readiness conflicts on the original connection.'
          );
        }
        assertCurrentCarriage(physicalConnection, previous);
        return;
      }
      if (!selection) {
        throw new Error('NanoHost RuntimeTarget readiness composition is unavailable.');
      }
      const allocated = await afterAdmittedNanoHostAcknowledgement(
        selection.nativeStorage,
        () => readSelectedRuntimeTarget(selection),
        signal
      );
      requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
      const connectionGeneration = input.sessionAuthority.connectionGeneration(physicalConnection);
      if (
        !allocated ||
        allocated.targetId !== selection.targetId ||
        allocated.deploymentId !== selection.deploymentId ||
        allocated.connectionGeneration !== connectionGeneration
      ) {
        throw lostEffectPoller('NanoHost readiness has no matching allocated RuntimeTarget.');
      }
      requireBoundIdentity(physicalConnection, allocated.identityId);
      const runtimeTarget = { ...selection, identityId: allocated.identityId };
      const observation = {
        connectionGeneration: allocated.connectionGeneration,
        deploymentId: runtimeTarget.deploymentId,
        freshEmpty: true,
        identityId: runtimeTarget.identityId,
        observedAt: new Date().toISOString(),
        physicalEpoch,
        predecessorFenced: true,
        ready: true,
        targetId: runtimeTarget.targetId,
      };
      const native = runtimeTarget.nativeStorage;
      if (native) {
        const applied = await transitionAdmittedNanoHostRuntimeTarget(native, {
          ...observation,
          kind: 'ready',
        });
        if (applied.state !== 'ready' || !applied.value?.ready)
          throw effectTransportError(503, 'NanoHost RuntimeTarget readiness is unavailable.');
        requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
      } else {
        await upsertNanoHostRuntimeTarget(runtimeTarget.coreDb, observation);
      }
      const acceptedReadiness: NanoHostPhysicalReadiness = {
        connectionGeneration: allocated.connectionGeneration,
        physicalEpoch,
        runtimeTarget,
        physicalConnection,
        provider: readiness,
        providerConflict: false,
      };
      if (native) {
        requireCurrentReadiness(acceptedReadiness);
        await native.owner.releaseRefusal?.reconcile();
        const fence = native.owner.read((sqlite) =>
          readProvedNanoHostPredecessorEpoch(sqlite, observation.targetId)
        );
        if (fence.state === 'ready' && fence.value) {
          for (const ref of readCoreImageEpochHolds(runtimeTarget.coreDb, fence.value)) {
            requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
            requireCurrentReadiness(acceptedReadiness);
            await abandonImageExecution(runtimeTarget.coreDb, ref, true);
          }
        }
        requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
        requireCurrentReadiness(acceptedReadiness);
      }
      createReceipts.evictPriorEpochs(physicalEpoch);
      readyPhysicalConnections.set(physicalConnection, acceptedReadiness);
      currentReadiness = acceptedReadiness;
      // Do not join work on the readiness response path. All physical delivery still needs a poll.
      if (wakePlacementRecovery) setImmediate(wakePlacementRecovery).unref();
    },

    async result(physicalConnection, operation, result, telemetryHeaders, signal) {
      pendingEffects.assertOpen();
      return settleNanoHostCorrelatedResult(
        input.coreDb,
        input.sessionAuthority,
        readyPhysicalConnections,
        pendingEffects,
        completedEffects,
        createReceipts,
        physicalConnection,
        operation,
        result,
        telemetryHeaders,
        input.settlePreparedImage,
        readCurrentCarriage,
        signal
      );
    },

    beginWorkspaceCollectionDelivery(physicalConnection) {
      requireAuthoritativeSession(input.sessionAuthority, physicalConnection);
      return pendingEffects.beginCollection(physicalConnection);
    },

    async workspaceCollectResult(physicalConnection, request) {
      return settleNanoHostWorkspaceCollection(
        input.coreDb,
        input.fileAdmission,
        input.sessionAuthority,
        pendingEffects,
        physicalConnection,
        request
      );
    },

    async fileExportResult(physicalConnection, request) {
      return settleNanoHostFileExport(
        input.coreDb,
        input.fileAdmission,
        input.sessionAuthority,
        pendingEffects,
        completedEffects,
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

/** Samples the original absolute wall, monotonic and journal limits. */
function effectDeadlineExpired(pending: PendingEffectView): boolean {
  const image = pending.imageExecution;
  return (
    (pending.deliveryDeadlineUnixMs !== undefined &&
      Date.now() >= pending.deliveryDeadlineUnixMs) ||
    (pending.deliveryDeadlineMonotonicMs !== undefined &&
      performance.now() >= pending.deliveryDeadlineMonotonicMs) ||
    (image !== undefined &&
      (BigInt(Date.now()) * 1_000_000n >= image.deadlineUnixNano ||
        process.hrtime.bigint() >= image.deadlineMonotonicNano))
  );
}

/** Samples original producer and dispatcher bounds after the last deciding read. */
function effectAllowanceIsLive(pending: PendingEffectView): boolean {
  return !pending.signal?.aborted && !effectDeadlineExpired(pending);
}

/** Stages and settles one collection candidate through the original physical and consumer checks. */
async function settleNanoHostWorkspaceCollection(
  coreDb: CoreDb | undefined,
  fileAdmission: FileStorageAdmission | undefined,
  sessionAuthority: NanoHostTransportSessionAuthority,
  pendingEffects: PendingEffectStore,
  physicalConnection: object,
  request: Request
): Promise<void> {
  requireAuthoritativeSession(sessionAuthority, physicalConnection);
  const pending = pendingEffects.get('workspace.collect');
  if (pending?.state !== 'accepted' || !pending.command)
    throw effectTransportError(409, 'Workspace collection has no accepted pending command.');
  const command = WorkspaceCollectCommandSchema.parse(pending.command);
  if (command.mode !== 'capture')
    throw effectTransportError(409, 'Baseline collection cannot return a candidate.');
  const requestId = request.headers.get('x-openkit-request-id');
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
  const staged = await stageFileExport(
    request,
    { byteLength, sha256 },
    {
      dataRoot: coreDb?.dataRoot,
      admission: fileAdmission,
      signal: pending.collectionSignal,
    }
  );
  try {
    requireAuthoritativeSession(sessionAuthority, physicalConnection);
    if (!pendingEffects.owns('workspace.collect', pending))
      throw effectTransportError(409, 'Workspace collection delivery became unknown.');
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
  await pending.consumeResult?.call(pending.callbackReceiver ?? pending, result);
  requireAuthoritativeSession(sessionAuthority, physicalConnection);
  if (!pendingEffects.owns('workspace.collect', pending))
    throw effectTransportError(
      409,
      'Workspace collection consumer changed during acknowledgement.'
    );
  pendingEffects.completeNow('workspace.collect', pending, {
    operation: 'workspace.collect',
    value: result,
  });
  recordNanoHostEffectAcceptance(request.headers);
}

/** Verifies raw file carriage before the original duplicate, disposal and consumer settlement. */
async function settleNanoHostFileExport(
  coreDb: CoreDb | undefined,
  fileAdmission: FileStorageAdmission | undefined,
  sessionAuthority: NanoHostTransportSessionAuthority,
  pendingEffects: PendingEffectStore,
  completedEffects: Map<NanoHostEffectOperation, CompletedNanoHostEffect>,
  physicalConnection: object,
  request: Request
): Promise<void> {
  requireAuthoritativeSession(sessionAuthority, physicalConnection);
  const metadata = readFileDataHeaders(request.headers);
  const pending = pendingEffects.get('file.export');
  const completed = completedEffects.get('file.export');
  if (pending) {
    requirePendingFileExport(pending, metadata);
  } else if (!completed?.fileResult || completed.requestId !== metadata.requestId) {
    throw effectTransportError(409, 'NanoHost file export has no matching pending request.');
  }
  if (!pending && completed?.redeliveredConnection === physicalConnection) {
    throw effectTransportError(409, 'NanoHost file export cannot retry on one generation.');
  }

  const staged = await stageFileExport(request, metadata, {
    dataRoot: coreDb?.dataRoot,
    admission: fileAdmission,
  });
  if (!pending) {
    const matchesCompleted = sameFileResult(completed?.fileResult, metadata);
    await removePrivateTree(staged.directory);
    if (!matchesCompleted) {
      throw effectTransportError(409, 'NanoHost file export duplicate conflicts.');
    }
    if (completed) {
      completed.redeliveredConnection = physicalConnection;
    }
    return;
  }

  if (pendingEffects.get('file.export')?.fileExportAbandoned) {
    // A complete late copy is verified above and disposed before uncertain admission is freed.
    await removePrivateTree(staged.directory);
  }
  const result = {
    byteLength: metadata.byteLength,
    relativePath: metadata.relativePath,
    sha256: metadata.sha256,
    slot: metadata.slot,
    stagingPath: staged.path,
  };
  await pending.consumeResult?.call(pending.callbackReceiver ?? pending, result);
  requireAuthoritativeSession(sessionAuthority, physicalConnection);
  if (!pendingEffects.owns('file.export', pending))
    throw effectTransportError(409, 'NanoHost file consumer changed during acknowledgement.');
  pendingEffects.completeNow('file.export', pending, { operation: 'file.export', value: result });
  completedEffects.set('file.export', {
    fileResult: metadata,
    redeliveredConnection: physicalConnection,
    requestId: metadata.requestId,
    resultJson: JSON.stringify(metadata),
  });
  recordNanoHostEffectAcceptance(request.headers);
}

/** Explicit physical refusal from the session or native response owner. */
class NanoHostPollerLost extends Error {
  readonly status = 409;
}

/** Carries proved poller loss without assigning it to the original queued item. */
function lostEffectPoller(message: string): Error {
  return new NanoHostPollerLost(message);
}

/** Creates a definite refusal only from a successfully read original placement. */
function invalidPlacement(status: 400 | 409, message: string): ReadDecision<never> {
  return { kind: 'invalid', error: effectTransportError(status, message) };
}

/** Separates explicit authority facts from exceptions that cannot decide retirement. */
function readFirstWriteProof(proof: FirstWriteProof | undefined): FirstWriteDecision<void> {
  const read = readEffectFact(() => proof?.());
  if (read.kind === 'unknown') {
    if (read.cause instanceof NanoHostPollerLost) return { kind: 'pollerLost', error: read.cause };
    if (read.cause instanceof OriginalEffectAuthorityChangedError)
      return { kind: 'invalid', error: read.cause };
    if (read.cause instanceof NanoHostExposureDenied) return { kind: 'refused', error: read.cause };
    return read;
  }
  return read.kind === 'valid' && read.value ? read.value : { kind: 'valid', value: undefined };
}

/** Reads the producer's bounded pre-write proof without changing an unavailable original. */
async function prepareFirstWriteProof(
  prepare: NanoHostSessionEffectRequest['beforeDelivery'],
  receiver: PendingEffectView['callbackReceiver']
): Promise<ReadDecision<FirstWriteProof | undefined>> {
  try {
    const proof = await prepare?.call(receiver);
    return typeof proof === 'function' || !proof ? { kind: 'valid', value: proof } : proof;
  } catch (cause) {
    if (cause instanceof OriginalEffectAuthorityChangedError)
      return { kind: 'invalid', error: cause };
    return { kind: 'unknown', cause };
  }
}

/** Adds a fallback diagnostic label without changing the decision or replacing a more specific label. */
function labelUnavailablePollFact<T extends FirstWriteDecision<unknown>>(
  decision: T,
  pollFact: PollDenialFact
): T {
  return decision.kind === 'unknown' && decision.pollFact === undefined
    ? { ...decision, pollFact }
    : decision;
}

/** Projects typed decisions through the private transport without disclosing a reader exception. */
function firstWriteError(decision: Exclude<FirstWriteDecision<unknown>, { kind: 'valid' }>): Error {
  return decision.kind === 'unknown'
    ? effectTransportError(
        503,
        'NanoHost effect first-write authority is unavailable.',
        decision.pollFact
      )
    : decision.error;
}

/** Requires a valid read when the caller does not own queue admission. */
function requireEffectRead<T>(decision: FirstWriteDecision<T>): T {
  if (decision.kind !== 'valid') throw firstWriteError(decision);
  return decision.value;
}

/** Rechecks one process-local readiness observation against its durable current owner. */
function requireCurrentReadiness(readiness: NanoHostPhysicalReadiness): string {
  return assertCurrentReadiness(readiness, readSelectedRuntimeTarget(readiness.runtimeTarget));
}

/** Reads the selected row through the same admitted owner for readiness and effect rechecks. */
function readSelectedRuntimeTarget(selection: NanoHostReadinessTargetSelection) {
  const owner = selection.nativeStorage?.owner;
  if (owner?.readRuntimeTarget) {
    const result = owner.readRuntimeTarget(selection.targetId);
    if (result.state !== 'ready')
      throw effectTransportError(503, 'NanoHost RuntimeTarget storage is unavailable.');
    return result.value;
  }
  return readRuntimeTargetOwner(selection, (owner) =>
    getNanoHostRuntimeTarget(owner, selection.targetId)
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
    !target.predecessorFenced ||
    !target.ready ||
    !target.freshEmpty ||
    target.physicalEpoch !== readiness.physicalEpoch
  ) {
    throw lostEffectPoller('NanoHost effect dispatch has no current physical Epoch authority.');
  }
  return readiness.physicalEpoch;
}

function readRuntimeTargetOwner<Value>(
  target: NanoHostReadinessTargetSelection,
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

/** Checks disposal eligibility only; cleaned state is not proof of prior dispatch or settlement. */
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
    result.state !== 'deleted'
  )
    return false;
  requireCurrentReadiness(readiness);
  const sessions = readRuntimeTargetOwner(readiness.runtimeTarget, (owner) => {
    try {
      return listWorkerBackendSessions(owner);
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
  if (sessions === null)
    throw effectTransportError(409, 'NanoHost delete correlation lineage is incomplete.');
  const matches = sessions.filter((row) => {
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
      createNanoHostEffectRequest(
        row,
        row.attemptId,
        'sandbox.delete',
        nanoHostCleanupEffectInput(row, row.attemptId)
      ).requestId === requestId
    );
  });
  const original = matches[0];
  if (
    matches.length !== 1 ||
    !original ||
    (original.state !== 'physical-cleaned' && original.state !== 'cleaned')
  )
    return false;
  const address = readRuntimeTargetOwner(readiness.runtimeTarget, (owner) =>
    readOriginalNanoHostDeleteAddress(owner, original)
  );
  // A cleaned row alone cannot prove historical receipt consumption.
  return address !== null && result.sandboxId === address;
}

/** Original Create scope. An authoritative successor may present another physical generation. */
interface CreateScope {
  readonly epoch: string;
  readonly targetId: string;
  readonly identityId: string;
  readonly deploymentId: string;
  readonly gateway: string;
  readonly workspace: string;
  readonly principal: string;
}

/** Private Create receipt state scoped to the original operation slot and one Epoch. */
interface CreateReceiptRecord {
  readonly token: symbol;
  readonly epoch: string;
  readonly mode: 'live' | 'cold';
  readonly submitted: WeakSet<object>;
  readonly failureAcknowledgements: WeakMap<object, 'pending' | 'confirmed'>;
  state: 'registered' | 'consuming' | 'retryable' | 'completed' | 'used';
  acceptingConnection?: object;
  scope?: CreateScope;
  receipt?: Readonly<{ json: string; failed: boolean }>;
  claim?: ReturnType<typeof Promise.withResolvers<void>>;
}

/** Pure projection of the current physical pin used by every receipt admission and ACK. */
function createScope(readiness: NanoHostPhysicalReadiness): CreateScope {
  return {
    epoch: readiness.physicalEpoch,
    targetId: readiness.runtimeTarget.targetId,
    identityId: readiness.runtimeTarget.identityId,
    deploymentId: readiness.runtimeTarget.deploymentId,
    gateway: readiness.provider.providerGatewayRef,
    workspace: readiness.provider.providerWorkspace,
    principal: readiness.provider.createPrincipalRef,
  };
}

/** Owns Create production exclusion, submitted connections and claim/ACK transitions. */
class CreateReceiptStore {
  readonly #records = new Map<string, CreateReceiptRecord>();

  constructor(
    private readonly pending: PendingEffectStore,
    private readonly currentEpoch: () => string | undefined
  ) {}

  /** Reserves the slot and receipt key in the same synchronous entry. */
  admitProducer(epoch: string | undefined, requestId: string): PendingEffectView {
    if (epoch && this.#find(epoch, requestId))
      throw new NanoHostEffectNotEnqueuedError('sandbox.create', requestId);
    const item = this.pending.reserveCreate(requestId);
    if (epoch) this.#register(epoch, item, 'live');
    return item;
  }

  rollbackProducer(epoch: string | undefined, item: PendingEffectView): void {
    this.pending.rollbackCreate(item);
    if (epoch) this.#dropRegistered(epoch, item);
  }

  /** Refuses to reopen a cold key before allocating its result-only waiter. */
  assertColdAvailable(expectation: NanoHostCreateResultOnlyExpectation): void {
    if (this.#find(expectation.originPhysicalEpoch, expectation.requestId))
      throw effectTransportError(
        409,
        'NanoHost result-only expectation conflicts with current effect state.'
      );
  }

  /** Keeps cold registration possible without current readiness. */
  admitCold(
    expectation: Extract<CapturedResultOnlyExpectation, { kind: 'sandbox.create' }>,
    group: NanoHostResultOnlyGroup,
    waiter: EffectWaiter
  ): void {
    this.assertColdAvailable(expectation);
    const item = this.pending.register(expectation, group, waiter);
    this.#register(expectation.originPhysicalEpoch, item, 'cold');
  }

  /** Pins the connection as part of the synchronous first-write transition. */
  onCreateAccepted(item: PendingEffectView, ready: NanoHostPhysicalReadiness): void {
    const record = this.#find(ready.physicalEpoch, item.requestId);
    if (!record || record.token !== item.token || record.state !== 'registered')
      throw new Error('NanoHost Create acceptance has no exact receipt owner.');
    record.acceptingConnection = ready.physicalConnection;
    record.scope = Object.freeze(createScope(item.originReadiness ?? ready));
  }

  /** Records direct use without exposing an unnormalized handler result for transport readback. */
  finishDirect(epoch: string, item: PendingEffectView): void {
    const record = this.#find(epoch, item.requestId);
    if (record?.token === item.token) record.state = 'used';
  }

  retireUnsent(item: PendingEffectView): void {
    if (item.originPhysicalEpoch) this.#dropRegistered(item.originPhysicalEpoch, item);
  }

  /** Marks definite transport loss of the original as used until its Epoch is replaced. */
  fencePending(item: PendingEffectView): void {
    if (!item.originPhysicalEpoch) return;
    const record = this.#find(item.originPhysicalEpoch, item.requestId);
    if (record?.token !== item.token) return;
    record.state = 'used';
    record.claim?.reject(effectTransportError(409, 'NanoHost Create result outcome is unknown.'));
    delete record.claim;
  }

  /** Keeps a submitted receipt through an intervening poll without blocking other operations. */
  consultCreatePoll(item: PendingEffectView, physical: object, completedPoll: boolean): boolean {
    if (!item.originPhysicalEpoch || (item.state !== 'accepted' && item.state !== 'resultOnly'))
      return false;
    const record = this.#find(item.originPhysicalEpoch, item.requestId);
    if (record?.token === item.token && record.submitted.has(physical)) return false;
    return item.state === 'resultOnly' ? !completedPoll : item.acceptedConnection !== physical;
  }

  /** Evicts only records from another confirmed Epoch. */
  evictPriorEpochs(epoch: string): void {
    for (const [key, record] of this.#records) {
      if (record.epoch !== epoch) {
        record.claim?.reject(
          effectTransportError(409, 'NanoHost Create result origin Epoch changed.')
        );
        this.#records.delete(key);
      }
    }
  }

  /** Admits and consumes a normalized receipt with one synchronous claim before the consumer. */
  async settle(input: {
    readonly physical: object;
    readonly readiness: NanoHostPhysicalReadiness | undefined;
    readonly requestId: string;
    readonly resultBody: Readonly<Record<string, unknown>>;
    readonly resultJson: string;
    readonly failed: boolean;
    readonly telemetryHeaders: Headers | undefined;
    readonly readCarriage: (physical: object, ready: NanoHostPhysicalReadiness) => CarriageDecision;
  }): Promise<void> {
    const operation = 'sandbox.create';
    const { readiness, physical, requestId, resultBody, resultJson, failed } = input;
    if (!readiness)
      throw effectTransportError(409, 'NanoHost Create result has no live connection.');
    const scope = createScope(readiness);
    const record = this.#find(scope.epoch, requestId);
    const matchScope = () => {
      if (record?.scope && !isDeepStrictEqual(record.scope, scope))
        throw effectTransportError(
          409,
          'NanoHost Create result disagrees with its original scope.'
        );
    };
    const assertCarriage = () => {
      const decision = input.readCarriage(physical, readiness);
      if (decision.kind !== 'valid') throw firstWriteError(decision);
    };
    const readBack = () => {
      if (
        !record ||
        this.#find(scope.epoch, requestId) !== record ||
        record.state !== 'completed' ||
        record.receipt?.json !== resultJson
      )
        throw effectTransportError(
          409,
          'NanoHost Create result has no matching completed outcome.'
        );
      matchScope();
      if (!failed) {
        assertCarriage();
        return;
      }
      if (record.failureAcknowledgements.has(physical))
        throw effectTransportError(
          409,
          'NanoHost completed Create failure was already acknowledged.'
        );
      record.failureAcknowledgements.set(physical, 'pending');
      const decision = input.readCarriage(physical, readiness);
      if (decision.kind === 'unknown') record.failureAcknowledgements.delete(physical);
      if (decision.kind !== 'valid') throw firstWriteError(decision);
      record.failureAcknowledgements.set(physical, 'confirmed');
    };
    if (record?.state === 'completed') return readBack();
    const pending = this.pending.get(operation);
    if (
      !record ||
      record.state === 'used' ||
      !pending ||
      pending.token !== record.token ||
      (record.mode === 'live' &&
        (pending.state !== 'accepted' ||
          !pending.command ||
          record.acceptingConnection !== physical))
    )
      throw effectTransportError(409, 'NanoHost Create result has no matching original command.');
    if (record.receipt && record.receipt.json !== resultJson)
      throw effectTransportError(
        409,
        'NanoHost Create result conflicts with its original receipt.'
      );
    const nativeId = resultBody.providerNativeId;
    if (
      !failed &&
      (!WorkerStoragePlacementRecordSchema.shape.providerAddress.safeParse(resultBody.sandboxId)
        .success ||
        typeof nativeId !== 'string' ||
        nativeId.length === 0 ||
        nativeId.length > 512 ||
        /[\r\n\0]/.test(nativeId))
    )
      throw effectTransportError(
        409,
        'NanoHost Create result disagrees with its original placement.'
      );
    matchScope();
    const rememberSubmission = () => {
      if (this.#find(scope.epoch, requestId) === record && this.pending.owns(operation, pending))
        record.submitted.add(physical);
    };
    const carriage = input.readCarriage(physical, readiness);
    if (carriage.kind !== 'valid') {
      if (carriage.kind === 'unknown' && 'admitted' in carriage) rememberSubmission();
      throw firstWriteError(carriage);
    }

    if (!record.receipt) {
      const original = pending.command
        ? WorkerStoragePlacementRecordSchema.safeParse(pending.command.placement)
        : undefined;
      const placement = pending.command
        ? original?.success
          ? original.data
          : undefined
        : requireCreatePlacementDecision(
            readEffectFact(() =>
              readRuntimeTargetOwner(readiness.runtimeTarget, (owner) =>
                readScopedHeldWorkerStoragePlacement(owner, {
                  createOperationId: requestId,
                  createPrincipalRef: scope.principal,
                  originHostEpochId: scope.epoch,
                  runtimeTargetId: scope.targetId,
                  providerGatewayRef: scope.gateway,
                  providerWorkspace: scope.workspace,
                })
              )
            ),
            rememberSubmission
          );
      if (!placement)
        throw effectTransportError(
          409,
          'NanoHost Create result has no unreleased original placement.'
        );
      if (
        !failed &&
        (resultBody.sandboxId !== placement.providerAddress ||
          (placement.providerNativeId !== null && placement.providerNativeId !== nativeId))
      )
        throw effectTransportError(
          409,
          'NanoHost Create result disagrees with its original placement.'
        );
    }

    if (this.#find(scope.epoch, requestId) !== record || !this.pending.owns(operation, pending))
      throw effectTransportError(409, 'NanoHost Create result owner changed during admission.');
    matchScope();
    if (record.receipt && record.receipt.json !== resultJson)
      throw effectTransportError(
        409,
        'NanoHost Create result conflicts with its original receipt.'
      );
    record.submitted.add(physical);
    if (record.claim) {
      await record.claim.promise;
      return readBack();
    }

    record.scope ??= Object.freeze(scope);
    record.receipt ??= Object.freeze({ json: resultJson, failed });
    const claim = Promise.withResolvers<void>();
    void claim.promise.catch(() => undefined);
    record.claim = claim;
    record.state = 'consuming';
    try {
      if (!failed && record.mode === 'live' && effectAllowanceIsLive(pending))
        await pending.consumeResult?.call(pending.callbackReceiver ?? pending, resultBody, {
          connectionGeneration: readiness.connectionGeneration,
        });
      else await pending.consumeResult?.call(pending.callbackReceiver ?? pending, resultBody);
    } catch (error) {
      if (record.claim === claim) {
        delete record.claim;
        record.state = 'retryable';
      }
      claim.reject(error);
      throw error;
    }

    if (
      this.currentEpoch() !== scope.epoch ||
      this.#find(scope.epoch, requestId) !== record ||
      !this.pending.owns(operation, pending) ||
      record.claim !== claim
    ) {
      const lost = effectTransportError(
        409,
        'NanoHost Create result owner changed during consumption.'
      );
      claim.reject(lost);
      throw lost;
    }
    record.state = 'completed';
    delete record.claim;
    this.pending.completeNow(
      operation,
      pending,
      failed
        ? { error: effectTransportError(500, 'NanoHost effect failed: effect_failed.') }
        : { operation, value: resultBody }
    );
    claim.resolve();
    readBack();
    recordNanoHostEffectAcceptance(input.telemetryHeaders);
  }

  #find(epoch: string, requestId: string): CreateReceiptRecord | undefined {
    return this.#records.get(`${epoch}:${requestId}`);
  }

  #register(epoch: string, item: PendingEffectView, mode: 'live' | 'cold'): void {
    this.#records.set(`${epoch}:${item.requestId}`, {
      token: item.token,
      epoch,
      mode,
      state: 'registered',
      submitted: new WeakSet(),
      failureAcknowledgements: new WeakMap(),
    });
  }

  #dropRegistered(epoch: string, item: PendingEffectView): void {
    const record = this.#find(epoch, item.requestId);
    if (record?.token === item.token && record.state === 'registered')
      this.#records.delete(`${epoch}:${item.requestId}`);
  }
}

/** Keeps a cold receipt's submission when its scoped original cannot be read. */
function requireCreatePlacementDecision(
  read: ReadDecision<ReturnType<typeof readScopedHeldWorkerStoragePlacement>>,
  onUnknown: () => void
): z.infer<typeof WorkerStoragePlacementRecordSchema> | undefined {
  if (read.kind === 'unknown') {
    onUnknown();
    throw effectTransportError(503, 'NanoHost Create result original authority is unavailable.');
  }
  return read.kind === 'valid' && read.value.kind === 'found' ? read.value.placement : undefined;
}

/** Settles one exact correlated result through the original physical and pending-effect owners. */
async function settleNanoHostCorrelatedResult(
  sessionCoreDb: CoreDb | undefined,
  sessionAuthority: NanoHostTransportSessionAuthority,
  readyPhysicalConnections: WeakMap<object, NanoHostPhysicalReadiness>,
  pendingEffects: PendingEffectStore,
  completedEffects: Map<NanoHostEffectOperation, CompletedNanoHostEffect>,
  createReceipts: CreateReceiptStore,
  physicalConnection: object,
  operation: NanoHostEffectOperation,
  result: Readonly<Record<string, unknown>>,
  telemetryHeaders: Headers | undefined,
  settlePreparedImage: SettleNanoHostPreparedImage | undefined,
  readCurrentCarriage: (physical: object, readiness: NanoHostPhysicalReadiness) => CarriageDecision,
  signal?: AbortSignal
): Promise<void> {
  if (operation !== 'sandbox.create')
    requireAuthoritativeSession(sessionAuthority, physicalConnection);
  const isPreparedImageOperation = operation === 'image.acquire' || operation === 'image.build';
  const imageReadiness = isPreparedImageOperation
    ? readyPhysicalConnections.get(physicalConnection)
    : undefined;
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
  if (operation === 'workspace.collect') {
    const pending = pendingEffects.get(operation);
    if (pending?.state !== 'accepted' || !pending.command)
      throw effectTransportError(409, 'Workspace collection has no accepted pending command.');
    result = admitWorkspaceCollectJsonResult(
      result,
      WorkspaceCollectCommandSchema.parse(pending.command)
    );
  }
  const requestId = readRequestId(result);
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
    result.reasonCode === 'artifact_file_not_regular';
  if (operation === 'file.export' && !isExactFileAbsence && !isExactFileRefusal) {
    throw effectTransportError(409, 'NanoHost file export JSON result is invalid.');
  }
  const resultBody = Object.fromEntries(
    Object.entries(result).filter(([name]) => name !== 'requestId')
  );
  const resultJson =
    operation === 'sandbox.create'
      ? stableNanoHostEffectJson(resultBody)
      : JSON.stringify(resultBody);
  if (operation === 'sandbox.create') {
    await createReceipts.settle({
      physical: physicalConnection,
      readiness: readyPhysicalConnections.get(physicalConnection),
      requestId,
      resultBody,
      resultJson,
      failed: isExactEffectFailure,
      telemetryHeaders,
      readCarriage: readCurrentCarriage,
    });
    return;
  }
  const pending = pendingEffects.get(operation);
  const completed = completedEffects.get(operation);
  if (!pending) {
    if (imageReadiness) {
      const known = await retainedImageReceipt(imageReadiness, requestId);
      if (known) {
        if (
          known.operation !== operation ||
          JSON.stringify(known.outcome) !== JSON.stringify(imageSettlementOutcome(resultBody))
        ) {
          throw new WorkerImageSettlementConflict();
        }
        return;
      }
    }
    if (sessionCoreDb && !imageReadiness) {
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
          !original.control.physicalFenceRefs.includes(epoch)
        )
          throw effectTransportError(409, 'NanoHost idle cleanup retained consumption conflicts.');
        const consumed =
          operation === 'sandbox.delete' && !isExactEffectFailure
            ? readRuntimeTargetOwner(readiness.runtimeTarget, (owner) => {
                const attemptId = original.control.attemptId;
                const session = attemptId && getWorkerBackendSession(owner, attemptId);
                if (
                  !session ||
                  session.runtimeTargetId !== readiness.runtimeTarget.targetId ||
                  session.deploymentId !== readiness.runtimeTarget.deploymentId ||
                  session.originPhysicalEpoch !== epoch ||
                  !original.control.authorityRefs.includes(session.sandboxBindingRef)
                )
                  return null;
                return matchConsumedNanoHostDelete(original, linked, session, () =>
                  readOriginalNanoHostDeleteAddress(owner, session)
                );
              })
            : readExactEffectReceiptConsumption(original, linked);
        if (consumed !== fingerprint)
          throw effectTransportError(409, 'NanoHost idle cleanup retained consumption conflicts.');
        return;
      }
    }
    if (completed?.requestId === requestId && completed.resultJson === resultJson) {
      if (
        (operation === 'bridge.open' || isExactEffectFailure || isExactFileAbsence) &&
        completed.redeliveredConnection === physicalConnection
      ) {
        throw effectTransportError(
          409,
          isExactEffectFailure
            ? 'NanoHost settled effect failure duplicate cannot retry on one generation.'
            : isExactFileAbsence
              ? 'NanoHost optional absence result cannot retry on one generation.'
              : 'NanoHost sensitive bridge result cannot retry on one generation.'
        );
      }
      if (operation === 'bridge.open' || isExactEffectFailure || isExactFileAbsence) {
        completed.redeliveredConnection = physicalConnection;
      }
      return;
    }
    if (operation === 'sandbox.delete' && completed?.requestId === requestId) {
      throw effectTransportError(
        409,
        'NanoHost delete result conflicts with its completed outcome.'
      );
    }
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
    throw new Error('NanoHost effect result does not match a pending request.');
  }
  if (
    (pending.state !== 'accepted' && !pending.resultOnlyGroup) ||
    pending.requestId !== requestId
  ) {
    if (pending.resultOnlyGroup) {
      const conflict = effectTransportError(
        409,
        'NanoHost retained effect result conflicts with its result-only expectation.'
      );
      await pendingEffects.complete(operation, pending, { error: conflict });
      await sessionAuthority.closePhysicalConnection(physicalConnection);
    }
    throw new Error('NanoHost effect result requestId or operation does not match.');
  }
  // A retained reply can arrive before an effect poll checks the original Epoch.
  if (pending.resultOnlyGroup && pending.originPhysicalEpoch !== undefined) {
    const readiness = readyPhysicalConnections.get(physicalConnection);
    if (!readiness || requireCurrentReadiness(readiness) !== pending.originPhysicalEpoch)
      throw effectTransportError(
        409,
        'NanoHost retained effect result has a different physical Epoch.'
      );
  }
  if (pending.cleanupTarget) {
    const readiness = readyPhysicalConnections.get(physicalConnection);
    if (!readiness || !matchesCleanupTarget(pending.cleanupTarget, readiness))
      throw effectTransportError(
        409,
        'NanoHost cleanup result does not match its original target pin.'
      );
    requireCurrentReadiness(readiness);
  }
  if (
    isExactFileRefusal &&
    (pending.command?.purpose !== 'artifact-submission' || pending.command?.presence !== 'optional')
  )
    throw effectTransportError(409, 'NanoHost refusal has no admitted live request.');
  if (isExactFileAbsence && pending.command?.presence !== 'optional') {
    throw effectTransportError(409, 'NanoHost required file export cannot be absent.');
  }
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
        requireAuthoritativeSession(sessionAuthority, physicalConnection);
        if (original.state === 'intent' && original.remainingMs <= 0)
          await pending.imageExecution.abandon(true);
      }
      requireAuthoritativeSession(sessionAuthority, physicalConnection);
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
      requireAuthoritativeSession(sessionAuthority, physicalConnection);
      if (!retained) throw new WorkerImageSettlementDeferred();
      if (JSON.stringify(retained) !== JSON.stringify(settlement))
        throw new WorkerImageSettlementConflict();
    } catch (error) {
      if (error instanceof WorkerImageSettlementConflict) throw error;
      // The receipt may already exist. Keep its exact waiter for the original carriage retry.
      if (isNativeAcknowledgementUnavailable(error) || signal?.aborted) throw error;
      const deferred = new WorkerImageSettlementDeferred();
      if (!pendingEffects.get(operation)?.imageSettlementDeferred) {
        pendingEffects.deferImage(operation, pending, deferred);
        console.warn('nanohost image settlement deferred');
      }
      throw deferred;
    }
    if (pending.imageSettlementDeferred || pending.resultOnlyGroup)
      console.info('nanohost image settlement recovered');
  }
  if (isExactEffectFailure) {
    await pending.consumeResult?.call(pending.callbackReceiver ?? pending, resultBody);
    requireAuthoritativeSession(sessionAuthority, physicalConnection);
    if (!pendingEffects.owns(operation, pending))
      throw effectTransportError(409, 'NanoHost effect consumer changed during acknowledgement.');
    const settled = await pendingEffects.complete(
      operation,
      pending,
      {
        error: effectTransportError(500, 'NanoHost effect failed: effect_failed.'),
      },
      pending.imageSettlement === undefined,
      () => {
        completedEffects.set(operation, {
          redeliveredConnection: physicalConnection,
          requestId,
          resultJson,
        });
        recordNanoHostEffectAcceptance(telemetryHeaders);
      }
    );
    if (!settled) throw effectTransportError(409, 'NanoHost effect owner changed during cleanup.');
    return;
  }
  if (
    operation === 'sandbox.delete' &&
    pending.command &&
    (resultBody.sandboxId !== pending.command.sandboxId ||
      typeof resultBody.sandboxId !== 'string' ||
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
  if (operation === 'storage.inspect' && pending.consumeResult) {
    const readiness = readyPhysicalConnections.get(physicalConnection);
    if (!readiness)
      throw effectTransportError(409, 'NanoHost storage observation has no ready connection.');
    requireCurrentReadiness(readiness);
    await pending.consumeResult.call(pending.callbackReceiver ?? pending, callerResult, {
      connectionGeneration: readiness.connectionGeneration,
    });
  } else await pending.consumeResult?.call(pending.callbackReceiver ?? pending, callerResult);
  // A live original keeps its journal consumer. A pinned result-only adopter adds only the Native ACK.
  const adopter = pendingEffects
    .get(operation)
    ?.resultOnlyGroup?.expectations.find(
      (expectation) => expectation.kind === operation && expectation.requestId === requestId
    );
  if (
    adopter &&
    'cleanupTarget' in adopter &&
    adopter.cleanupTarget &&
    (adopter.consumeResult !== pending.consumeResult ||
      adopter.callbackReceiver !== pending.callbackReceiver)
  ) {
    requireAuthoritativeSession(sessionAuthority, physicalConnection);
    const readiness = readyPhysicalConnections.get(physicalConnection);
    if (
      !readiness ||
      !matchesCleanupTarget(adopter.cleanupTarget, readiness) ||
      !pendingEffects.owns(operation, pending)
    )
      throw effectTransportError(
        409,
        'NanoHost retained cleanup owner changed during consumption.'
      );
    requireCurrentReadiness(readiness);
    await adopter.consumeResult?.call(adopter.callbackReceiver, callerResult);
  }
  requireAuthoritativeSession(sessionAuthority, physicalConnection);
  if (!pendingEffects.owns(operation, pending))
    throw effectTransportError(409, 'NanoHost effect consumer changed during acknowledgement.');
  const settled = await pendingEffects.complete(
    operation,
    pending,
    { operation, value: callerResult },
    pending.imageSettlement === undefined,
    () => {
      completedEffects.set(operation, {
        requestId,
        resultJson,
        ...(operation === 'bridge.open' || isExactFileAbsence
          ? { redeliveredConnection: physicalConnection }
          : {}),
      });
      recordNanoHostEffectAcceptance(telemetryHeaders);
    }
  );
  if (!settled) throw effectTransportError(409, 'NanoHost effect owner changed during cleanup.');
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

/** Owns every transition of a dispatcher operation slot. Views are immutable and carry only its token. */
class PendingEffectStore {
  readonly #items = new Map<NanoHostEffectOperation, PendingSlot>();
  #closed = false;

  constructor(
    private readonly onRetired: (item: PendingEffectView) => void,
    private readonly currentEpoch: () => string | undefined
  ) {}

  /** Refuses new admissions after the composition owner closes local effect work. */
  assertOpen(): void {
    if (this.#closed) throw effectTransportError(503, 'NanoHost effect dispatcher is closed.');
  }

  /** Releases local waiters and timers without submitting another journal operation. */
  close(): void {
    this.#closed = true;
    const error = effectTransportError(503, 'NanoHost effect dispatcher is closed.');
    for (const [operation, slot] of this.#items) this.#complete(operation, slot, { error });
  }

  get(operation: NanoHostEffectOperation): PendingEffectView | undefined {
    return this.#items.get(operation)?.view;
  }

  has(operation: NanoHostEffectOperation): boolean {
    return this.#items.has(operation);
  }

  entries(): readonly (readonly [NanoHostEffectOperation, PendingEffectView])[] {
    return Array.from(this.#items, ([operation, slot]) => [operation, slot.view] as const);
  }

  owns(operation: NanoHostEffectOperation, original: PendingEffectView): boolean {
    return this.get(operation)?.token === original.token;
  }

  /** Takes Create exclusion without reading external authority. */
  reserveCreate(requestId: string): PendingEffectView {
    return this.#install('sandbox.create', { command: null, requestId, state: 'reserving' });
  }

  rollbackCreate(original: PendingEffectView): void {
    if (this.owns('sandbox.create', original) && this.get('sandbox.create')?.state === 'reserving')
      this.#items.delete('sandbox.create');
  }

  /** Publishes an admitted direct effect before invoking its handler. */
  admitDirect(
    operation: NanoHostEffectOperation,
    requestId: string,
    connection: object,
    epoch: string,
    reservation?: PendingEffectView
  ): PendingEffectView {
    return this.#install(
      operation,
      {
        requestId,
        command: null,
        acceptedConnection: connection,
        originPhysicalEpoch: epoch,
        state: 'accepted',
      },
      undefined,
      reservation
    );
  }

  /** Publishes the command and arms the original allowance owners on the same token. */
  enqueue(
    operation: NanoHostEffectOperation,
    input: Omit<PendingEffectView, 'token' | 'state'>,
    waiter: EffectWaiter,
    reservation?: PendingEffectView,
    liveExport = false
  ): void {
    const collection = operation === 'workspace.collect' ? new AbortController() : undefined;
    const importSource =
      operation === 'reference.import'
        ? (input.command?.source as NanoHostFileImportSource | undefined)
        : undefined;
    const view = this.#install(
      operation,
      {
        ...input,
        command: Object.freeze({
          ...input.command,
          ...(importSource
            ? { source: Object.freeze({ open: importSource.open.bind(importSource) }) }
            : {}),
        }),
        ...(collection ? { collectionSignal: collection.signal } : {}),
        state: 'queued',
      },
      waiter,
      reservation
    );
    const slot = this.#items.get(operation)!;
    slot.collection = collection;
    this.#armProducer(operation, slot, view, liveExport);
    if (operation === 'workspace.collect' && this.owns(operation, view))
      this.#armCollection(slot, view, WORKSPACE_COLLECTION_POLL_MS);
  }

  /** Registers the original result-only correlation or adopts only the verified cleanup waiter. */
  register(
    expectation: CapturedResultOnlyExpectation,
    group: NanoHostResultOnlyGroup,
    waiter: EffectWaiter
  ): PendingEffectView {
    const operation = expectation.kind;
    const slot = this.#items.get(operation);
    if (slot) {
      if (!canAdoptCleanupResult(group.expectations, expectation, slot.view))
        throw new Error('NanoHost result-only expectation conflicts with current effect state.');
      slot.waiter = waiter;
      slot.view = Object.freeze({ ...slot.view, resultOnlyGroup: group });
      return slot.view;
    }
    return this.#install(
      operation,
      {
        state: 'resultOnly',
        command: null,
        requestId: expectation.requestId,
        originPhysicalEpoch: expectation.originPhysicalEpoch,
        imageSettlement: expectation.imageSettlement,
        consumeResult: 'consumeResult' in expectation ? expectation.consumeResult : undefined,
        callbackReceiver: expectation.callbackReceiver,
        resultOnlyGroup: group,
        cleanupTarget: 'cleanupTarget' in expectation ? expectation.cleanupTarget : undefined,
      },
      waiter
    );
  }

  /** Marks possible delivery before the physical write, including when the write throws. */
  commitFirstWrite(
    operation: NanoHostEffectOperation,
    original: PendingEffectView,
    connection: object,
    write: () => void
  ): boolean {
    const slot = this.#matching(operation, original);
    if (slot?.view.state !== 'queued') return false;
    slot.view = Object.freeze({ ...slot.view, state: 'accepted', acceptedConnection: connection });
    write();
    return true;
  }

  /** Marks one accepted build input on the same accepted connection. */
  writeBuildInput(original: PendingEffectView, connection: object, write: () => void): boolean {
    const slot = this.#matching('image.build', original);
    if (
      slot?.view.state !== 'accepted' ||
      slot.view.acceptedConnection !== connection ||
      slot.view.imageBuildInputServed
    )
      return false;
    slot.view = Object.freeze({ ...slot.view, imageBuildInputServed: true });
    write();
    return true;
  }

  /** Starts collection timing only for its exact accepted connection and original slot. */
  beginCollection(physical: object): { abandon: () => void; signal: AbortSignal | undefined } {
    const operation = 'workspace.collect';
    const slot = this.#items.get(operation);
    const original = slot?.view;
    if (!slot || original?.state !== 'accepted' || original.acceptedConnection !== physical)
      return { abandon: () => {}, signal: undefined };
    if (!slot.collectionDeliveryStarted) {
      slot.collectionDeliveryStarted = true;
      this.#armCollection(slot, original, 120_000);
    }
    return {
      signal: original.collectionSignal,
      abandon: () => {
        this.completeNow(operation, original, {
          error: new Error('Workspace collection delivery is unknown; authorize a new request.'),
        });
      },
    };
  }

  /** Retires an unsent original only when its own deciding fact still applies. */
  async retireUnsent(
    operation: NanoHostEffectOperation,
    original: PendingEffectView,
    exit: UnsentExitFact
  ): Promise<boolean> {
    const slot = this.#matching(operation, original);
    if (slot?.view.state === 'retiring') return this.continueRetirement(operation, original);
    if (slot?.view.state !== 'queued') return false;
    const current = slot.view;
    switch (exit.kind) {
      case 'producerAbort':
        if (current.signal !== exit.signal || !exit.signal.aborted) return false;
        break;
      case 'deadlineExpired':
        if (!effectDeadlineExpired(current)) return false;
        break;
      case 'epochReplaced':
        if (
          exit.epoch !== this.currentEpoch() ||
          !current.originPhysicalEpoch ||
          current.originPhysicalEpoch === exit.epoch
        )
          return false;
        break;
      case 'originalInvalid':
        break;
    }
    slot.view = Object.freeze({ ...current, state: 'retiring' });
    slot.retirement = { exit, attempted: false, retryMs: IMAGE_RETIREMENT_RETRY_MS };
    return this.continueRetirement(operation, original);
  }

  /** Retries only the original local cleanup or accepts its exact journal readback. */
  async continueRetirement(
    operation: NanoHostEffectOperation,
    original: PendingEffectView
  ): Promise<boolean> {
    const slot = this.#matching(operation, original);
    const retirement = slot?.retirement;
    if (!slot || !retirement) return false;
    const image = slot.view.imageExecution;
    if (image) {
      if (retirement.inFlight) {
        await retirement.inFlight;
        return true;
      }
      // Claim before entering the journal owner. A racing timer, abort or poll joins this attempt.
      clearTimeout(slot.imageTimer);
      const cleanup = Promise.resolve().then(async () => {
        if (this.#matching(operation, original) !== slot) return;
        if (retirement.attempted) {
          const state = readEffectFact(image.readState);
          if (state.kind === 'valid' && state.value !== 'intent') return;
        }
        retirement.attempted = true;
        try {
          await image.abandon(false);
        } catch (cause) {
          throw firstWriteError({ kind: 'unknown', cause });
        }
      });
      retirement.inFlight = cleanup;
      try {
        await cleanup;
      } catch (error) {
        if (this.#matching(operation, original) === slot) {
          this.#armImageTimer(slot, retirement.retryMs, () => {
            void this.continueRetirement(operation, original).catch(() => undefined);
          });
          retirement.retryMs = Math.min(retirement.retryMs * 2, MAX_IMAGE_RETIREMENT_RETRY_MS);
        }
        throw error;
      } finally {
        delete retirement.inFlight;
      }
    }
    if (this.#matching(operation, original) !== slot) return false;
    this.#remove(operation, slot);
    this.onRetired(original);
    const exit = retirement.exit;
    slot.waiter?.reject(exit.kind === 'originalInvalid' ? exit.fact.error : exit.error);
    return true;
  }

  /** Joins an unfinished retirement before a producer tries to claim that operation. */
  retryRetiring(operation: NanoHostEffectOperation): Promise<boolean> | undefined {
    const pending = this.get(operation);
    if (pending?.state === 'retiring') return this.continueRetirement(operation, pending);
  }

  /** Settles or fences an accepted or result-only token without deleting a queued original. */
  completeNow(
    operation: NanoHostEffectOperation,
    original: PendingEffectView,
    outcome: EffectOutcome
  ): boolean {
    const slot = this.#matching(operation, original);
    if (!slot || (slot.view.state !== 'accepted' && slot.view.state !== 'resultOnly')) return false;
    this.#complete(operation, slot, outcome);
    return true;
  }

  /** Applies existing journal abandonment before removing an accepted image slot. */
  async complete(
    operation: NanoHostEffectOperation,
    original: PendingEffectView,
    outcome: EffectOutcome,
    abandonImage = true,
    beforeWaiter?: () => void | Promise<void>
  ): Promise<boolean> {
    const slot = this.#matching(operation, original);
    if (!slot || (slot.view.state !== 'accepted' && slot.view.state !== 'resultOnly')) return false;
    if (slot.view.imageExecution && abandonImage) {
      const image = slot.view.imageExecution;
      slot.view = Object.freeze({ ...slot.view, command: null });
      clearTimeout(slot.imageTimer);
      await image.abandon(true);
      if (this.#matching(operation, original) !== slot) return false;
    }
    if (!beforeWaiter) this.#complete(operation, slot, outcome);
    else {
      this.#remove(operation, slot);
      await beforeWaiter();
      this.#notify(slot, outcome);
    }
    return true;
  }

  /** Keeps the accepted image result eligible while detaching the original waiter once. */
  deferImage(operation: NanoHostEffectOperation, original: PendingEffectView, error: Error): void {
    const slot = this.#matching(operation, original);
    if (slot?.view.state !== 'accepted' && slot?.view.state !== 'resultOnly') return;
    if (slot.view.imageSettlementDeferred) return;
    slot.view = Object.freeze({ ...slot.view, imageSettlementDeferred: true });
    slot.waiter?.reject(error);
  }

  #matching(
    operation: NanoHostEffectOperation,
    original: PendingEffectView
  ): PendingSlot | undefined {
    const slot = this.#items.get(operation);
    return slot?.view.token === original.token ? slot : undefined;
  }

  #install(
    operation: NanoHostEffectOperation,
    input: Omit<PendingEffectView, 'token'>,
    waiter?: EffectWaiter,
    original?: PendingEffectView
  ): PendingEffectView {
    this.assertOpen();
    const existing = this.get(operation);
    if (existing ? existing.token !== original?.token || existing.state !== 'reserving' : original)
      throw new NanoHostEffectNotEnqueuedError(operation, input.requestId);
    const view = Object.freeze({ ...input, token: original?.token ?? Symbol(operation) });
    this.#items.set(operation, { view, waiter });
    return view;
  }

  #remove(operation: NanoHostEffectOperation, slot: PendingSlot): void {
    const group = slot.view.resultOnlyGroup;
    const keys = group ? group.expectations.map(({ kind }) => kind) : [operation];
    for (const key of keys) {
      const current = this.#items.get(key);
      if (!current || (group ? current.view.resultOnlyGroup !== group : current !== slot)) continue;
      this.#items.delete(key);
      clearTimeout(current.imageTimer);
      clearTimeout(current.collectionTimer);
      current.releaseProducer?.();
      current.collection?.abort();
    }
  }

  #notify(slot: PendingSlot, outcome: EffectOutcome): void {
    if ('error' in outcome) slot.waiter?.reject(outcome.error);
    else if (!slot.view.fileExportAbandoned)
      slot.waiter?.resolve(
        slot.view.resultOnlyGroup
          ? { kind: outcome.operation, result: outcome.value }
          : outcome.value
      );
  }

  #complete(operation: NanoHostEffectOperation, slot: PendingSlot, outcome: EffectOutcome): void {
    this.#remove(operation, slot);
    this.#notify(slot, outcome);
  }

  #armImageTimer(slot: PendingSlot, delay: number, callback: () => void): void {
    clearTimeout(slot.imageTimer);
    slot.imageTimer = setTimeout(callback, delay);
    slot.imageTimer.unref();
  }

  #armProducer(
    operation: NanoHostEffectOperation,
    slot: PendingSlot,
    original: PendingEffectView,
    liveExport: boolean
  ): void {
    const signal = original.signal;
    let exportTimer: ReturnType<typeof setTimeout> | undefined;
    const end = (exit: Exclude<UnsentExitFact, { kind: 'originalInvalid' | 'epochReplaced' }>) => {
      if (this.#matching(operation, original) !== slot) return;
      slot.collection?.abort();
      if (slot.view.state === 'queued' || slot.view.state === 'retiring') {
        // A failed local cleanup keeps the original disposition for the next owner step.
        void this.retireUnsent(operation, original, exit).catch(() => undefined);
      } else if (slot.view.state === 'accepted') {
        if (liveExport) {
          slot.view = Object.freeze({ ...slot.view, fileExportAbandoned: true });
          slot.releaseProducer?.();
        }
        slot.waiter?.reject(
          operation === 'sandbox.delete' && original.originPhysicalEpoch !== undefined
            ? new NanoHostAcceptedDeleteOutcomeUnknown(
                original.requestId,
                original.originPhysicalEpoch,
                exit.error.message
              )
            : exit.error
        );
      }
    };
    const abort = () => {
      if (!signal?.aborted) return;
      const error = liveExport
        ? new OperationError('recovery_required', 'Worker file capture outcome is unknown.', 409)
        : slot.view.state === 'queued' &&
            (operation === 'image.acquire' || operation === 'image.build')
          ? new NanoHostEffectNotEnqueuedError(operation, original.requestId)
          : new Error('NanoHost original effect allowance ended; outcome requires inspection.');
      end({ kind: 'producerAbort', signal, error });
    };
    slot.releaseProducer = () => {
      signal?.removeEventListener('abort', abort);
      clearTimeout(exportTimer);
    };
    if (liveExport) {
      exportTimer = setTimeout(
        () =>
          end({
            kind: 'deadlineExpired',
            error: new OperationError(
              'recovery_required',
              'Worker file capture outcome is unknown.',
              409
            ),
          }),
        Math.ceil(Math.max(0, original.deliveryDeadlineMonotonicMs! - performance.now()))
      );
      exportTimer.unref();
    }
    const image = original.imageExecution;
    if (image) {
      const remaining = () => {
        const wall = image.deadlineUnixNano - BigInt(Date.now()) * 1_000_000n;
        const monotonic = image.deadlineMonotonicNano - process.hrtime.bigint();
        return Math.ceil(Math.min(Number(wall), Number(monotonic)) / 1_000_000);
      };
      const onDeadline = async () => {
        if (this.#matching(operation, original) !== slot) return;
        const error = new Error(
          'Image acquisition deadline ended; result-only reconciliation is required.'
        );
        try {
          if (slot.view.state === 'queued' || slot.view.state === 'retiring') {
            const retired = await this.retireUnsent(operation, original, {
              kind: 'deadlineExpired',
              error,
            });
            if (
              !retired &&
              this.#matching(operation, original) === slot &&
              slot.view.state === 'queued'
            )
              this.#armImageTimer(slot, Math.max(1, remaining()), onDeadline);
          } else if (slot.view.state === 'accepted') {
            await image.abandon(true);
            slot.waiter?.reject(error);
          }
        } catch {
          if (this.#matching(operation, original) !== slot) return;
          if (slot.view.state !== 'retiring')
            slot.waiter?.reject(new WorkerImageSettlementDeferred());
        }
      };
      this.#armImageTimer(slot, Math.max(0, remaining()), onDeadline);
    }
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  }

  #armCollection(slot: PendingSlot, original: PendingEffectView, milliseconds: number): void {
    clearTimeout(slot.collectionTimer);
    slot.collectionTimer = setTimeout(() => {
      const outcome = { error: new Error('Workspace collection delivery is unknown.') };
      if (!this.completeNow('workspace.collect', original, outcome))
        void this.retireUnsent('workspace.collect', original, {
          kind: 'deadlineExpired',
          ...outcome,
        });
    }, Math.ceil(milliseconds));
    slot.collectionTimer.unref();
  }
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
      await input.dispatch.readiness(
        physicalConnection,
        body,
        {
          coreDb: input.coreDb,
          deploymentId: input.nanoHostConfig.deploymentId,
          targetId: input.nanoHostConfig.identityId,
          ...(input.nativeStorage?.state === 'ready'
            ? { nativeStorage: input.nativeStorage.value }
            : {}),
        },
        context.req.raw.signal
      );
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
          if (command) {
            if (!input.harnessCommandDispatched)
              throw new Error('NanoHost Harness native delivery admission is unavailable.');
            // Repeated carriage uses the same exact invocation and cannot renew its allowance.
            const selectedCommand = command;
            try {
              command = await input.harnessCommandDispatched(selectedCommand, request.signal);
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
          const handoff = (fenced: boolean): Response => {
            if (fenced) return context.body(null, 204);
            if (cancelled() || (delivery && deliveries.get(handed.harnessInstanceId) !== delivery))
              return context.body(null, 204);
            if (refusal) input.dispatch.assertHarnessHandoff?.(physicalConnection);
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
          return refusal
            ? await refusal.withCarriage(sandboxIntegrationBindingRef, sandboxBindingRef, handoff)
            : handoff(false);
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
      throw new NanoHostExposureDenied();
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
          throw effectTransportError(
            503,
            'NanoHost effect first-write owner is unavailable.',
            'native_handoff'
          );
        return RESPONSE_ALREADY_SENT;
      } catch (error) {
        const response = refuseNativeEffect(outgoing, error);
        if (response.status === 503) logUnavailableEffectPoll(operation, error);
        return response;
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
          collectionDelivery =
            input.dispatch.beginWorkspaceCollectionDelivery?.(physicalConnection);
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
          return context.body(null, 204);
        }
        if (operation === 'file.export') {
          const release = reserveFileData();
          try {
            await input.dispatch.fileExportResult(physicalConnection, context.req.raw);
          } finally {
            release();
          }
          return context.body(null, 204);
        }
        const result =
          operation === 'workspace.collect'
            ? await readWorkspaceCollectionJson(context.req.raw, collectionDelivery?.signal)
            : await readBoundedJsonObject(context.req.raw);
        assertExposureAvailable(`POST ${resultPath}`);
        await input.dispatch.result(
          physicalConnection,
          operation,
          result,
          context.req.raw.headers,
          context.req.raw.signal
        );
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
    Object.keys(value).length !== 3 ||
    !Object.hasOwn(value, 'placement') ||
    !Object.hasOwn(value, 'sandboxIntegrationBindingRef') ||
    !isSandboxBridgeBinding(value.sandboxBindingRef)
  ) {
    throw new Error('NanoHost bridge command contains an unowned field.');
  }
  return {
    placement: WorkerStoragePlacementRecordSchema.parse(value.placement),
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
  if (
    result.accepted !== true ||
    result.integrationReady !== true ||
    result.state !== 'open' ||
    typeof command.sandboxIntegrationBindingRef !== 'string'
  ) {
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
    throw lostEffectPoller('NanoHost effect response is unavailable.');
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
  const body = file.entryKind === 'file' && file.body ? file.body : Buffer.alloc(0);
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

/** Marks a read exception from the external import source separately from invalid bytes. */
class NanoHostImportSourceUnavailable extends Error {
  readonly status = 500;

  constructor() {
    super('NanoHost import source is unavailable.');
  }
}

/** Keeps a proved exposure denial distinct from a failed exposure read. */
class NanoHostExposureDenied extends Error {
  readonly status = 403;

  constructor() {
    super('NanoHost resource is unavailable.');
  }
}

/** Reads the external source without absorbing import integrity refusals. */
async function* readImportSource(
  source: NanoHostFileImportSource,
  signal: AbortSignal
): AsyncGenerator<Uint8Array> {
  try {
    yield* source.open(signal);
  } catch {
    signal.throwIfAborted();
    throw new NanoHostImportSourceUnavailable();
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
  for await (const chunk of readImportSource(source, signal)) {
    signal.throwIfAborted();
    if (
      !types.isUint8Array(chunk) ||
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
          'backendSessionId',
          'body',
          'source',
          'byteLength',
          'entryKind',
          'executable',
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
    return { entryKind: 'directory', relativePath, requestId, sandboxId, slot };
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
    : types.isUint8Array(bodyValue)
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
  pending: PendingEffectView,
  metadata: NanoHostFileResultIdentity & { readonly requestId: string }
): void {
  if (
    pending.state !== 'accepted' ||
    pending.requestId !== metadata.requestId ||
    !pending.command
  ) {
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
 * Returns whether a raw export is an exact already-complete duplicate.
 * @param left Previously completed identity, when present.
 * @param right Candidate redelivery identity.
 * @returns Whether every immutable field is identical.
 */
function sameFileResult(
  left: NanoHostFileResultIdentity | undefined,
  right: NanoHostFileResultIdentity
): boolean {
  return Boolean(
    left &&
      left.byteLength === right.byteLength &&
      left.relativePath === right.relativePath &&
      left.sha256 === right.sha256 &&
      left.slot === right.slot
  );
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

/** Explicit refusal from the transport, distinct from an exception raised by a producer callback. */
class NanoHostEffectTransportError extends Error {
  constructor(
    readonly status: 400 | 403 | 409 | 413 | 500 | 503,
    message: string,
    readonly pollFact?: PollDenialFact
  ) {
    super(message);
  }
}

/** An accepted Delete lost its result on transport replacement, not on first-write refusal. */
export class NanoHostAcceptedDeleteOutcomeUnknown extends NanoHostEffectTransportError {
  constructor(
    readonly requestId: string,
    readonly originPhysicalEpoch: string,
    message: string
  ) {
    super(409, message);
  }
}

/** Creates an explicit decision from the transport itself. */
function effectTransportError(
  status: 400 | 403 | 409 | 413 | 500 | 503,
  message: string,
  pollFact?: PollDenialFact
): Error {
  return new NanoHostEffectTransportError(status, message, pollFact);
}

/** Correlates a 503 command refusal with its server handoff trace without logging its cause. */
function logUnavailableEffectPoll(operation: NanoHostEffectOperation, error: unknown): void {
  const fact = error instanceof NanoHostEffectTransportError ? error.pollFact : undefined;
  try {
    const context = captureTelemetryContext();
    const traceId = context && trace.getSpanContext(context)?.traceId;
    console.warn(
      `nanocore nanohost.effect.poll_denied operation=${operation} status=503 fact=${fact ?? 'unclassified'} trace_id=${traceId ?? 'none'}`
    );
  } catch {
    // Failed diagnostics must not change the transport refusal.
  }
}

/** Preserves explicit transport refusals and treats other pre-write callback throws as unavailable. */
function firstWriteCallbackError(error: unknown): Error {
  if (
    error instanceof NanoHostEffectTransportError ||
    error instanceof NanoHostPollerLost ||
    error instanceof NanoHostExposureDenied ||
    error instanceof WorkerReleaseIncompatibleError
  )
    return error;
  return firstWriteError({ kind: 'unknown', cause: error });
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
  signal?: AbortSignal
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
        if (parent.seen?.has(name))
          throw new Error('Workspace collection result duplicates a core member.');
        parent.seen?.add(name);
      }
    }
  }
  return value as Record<string, unknown>;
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
  const detail: unknown =
    error instanceof Error ? error.message : 'NanoHost effect request failed.';
  const message = typeof detail === 'string' ? detail : '';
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
      ['digest', 'state', 'sandboxId', 'providerNativeId', 'accepted', 'integrationReady'].some(
        (name) => Object.hasOwn(result, name)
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
      const receipt = resultFields(result, ['requestId', 'sandboxId', 'state']);
      const summary = NanoHostResourceSummarySchema.safeParse(result.resourceSummary);
      return summary.success ? { ...receipt, resourceSummary: summary.data } : receipt;
    }
    case 'bridge.close':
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
      if (core.attachment !== null && core.attachment !== undefined)
        core.attachment = resultFields(core.attachment, ['generation', 'sandboxId']);
      core.capacity = resultFields(core.capacity, ['availableBytes', 'totalBytes']);
      if (Array.isArray(core.targets))
        core.targets = core.targets.map((target) =>
          resultFields(target, ['initialized', 'target', 'volumeRef'])
        );
      return core;
    }
    case 'sandbox.create': {
      const core = resultFields(result, [
        'requestId',
        'sandboxId',
        'providerNativeId',
        'state',
        'storage',
      ]);
      if (core.storage !== undefined) {
        const storage = resultFields(core.storage, [
          'attachmentGeneration',
          'layoutDigest',
          'scopeDigest',
          'storageRef',
          'targets',
        ]);
        if (Array.isArray(storage.targets))
          storage.targets = storage.targets.map((target) =>
            resultFields(target, ['initialized', 'target', 'volumeRef'])
          );
        core.storage = storage;
      }
      return core;
    }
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
