import { WorkerControlGatewayError } from '../operation-error.js';
import { ObservationCollectionStoppedError } from '../storage/work-observation-collection.js';

/** Structural callback contract for durable worker control sequence operations. */
export interface ControlWorkerOperationCommand {
  readonly lineage: WorkerLineage;
  readonly sandboxBindingRef: string;
  readonly tokenHash: string;
  readonly payload: {
    readonly operation: string;
    readonly sequence: number;
    readonly [key: string]: unknown;
  };
  readonly fingerprint: string;
  readonly omitObservation?: boolean | undefined;
}

export interface ControlWorkerOperationResult {
  readonly duplicate: boolean;
  readonly nextExpectedSequence: number;
  readonly record?: unknown;
}

export interface ControlWorkerHeartbeatCommand {
  readonly lineage: WorkerLineage;
  readonly sandboxBindingRef: string;
  readonly tokenHash: string;
  readonly payload: {
    readonly request: unknown;
    readonly acceptedAt?: string | undefined;
    readonly reconnectProcessKeyHash?: string | undefined;
  };
}

export interface ControlWorkerHeartbeatResult {
  readonly duplicate: boolean;
  readonly nextExpectedSequence: number;
  readonly acceptedAt: string;
}

export interface ControlWorkerFinalStatusCommand {
  readonly lineage: WorkerLineage;
  readonly sandboxBindingRef: string;
  readonly tokenHash: string;
  readonly payload: {
    readonly terminalData: unknown;
    readonly sequence: number;
    readonly acceptedAt: string;
    readonly eventAcceptedAt: string;
  };
}

export interface ControlWorkerFinalStatusResult {
  readonly duplicate: boolean;
  readonly nextFinalStatusSequence: number;
  readonly nextEventSequence: number;
}

export { WorkerControlGatewayError } from '../operation-error.js';

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { canonicalJsonText } from '@openkit/protocol';
import {
  buildWorkerCanonicalTerminalEventRecord,
  type WorkerControlHeartbeatStatus as ProtocolWorkerControlHeartbeatStatus,
  type WorkerCanonicalEventRecord,
  WorkerCanonicalEventRecordReaderSchema,
  WorkerCanonicalTerminalEventDataSchema,
  type WorkerCapabilityCallSummary,
  WorkerCapabilityCallSummaryReaderSchema,
  type WorkerControlHeartbeatRequest,
  WorkerControlHeartbeatRequestReaderSchema,
  type WorkerControlResponseEnvelope,
  WorkerControlResponseEnvelopeSchema,
  WorkerControlSupplyRefreshAckBodyReaderSchema,
  type WorkerLineage,
  WorkerSequenceSchema,
} from '@openkit/worker-protocol';
import { z } from 'zod';

/** Descriptive retained refresh result; acknowledgement never grants refresh authority. */
const WorkerControlSupplyRefreshAckSnapshotReaderSchema =
  WorkerControlSupplyRefreshAckBodyReaderSchema.extend({
    acknowledgedAt: z.iso.datetime(),
    message: z.string().min(1).nullable(),
    sequence: WorkerSequenceSchema,
  });

/**
 * Applies the canonical shared-record schemas the gateway enforces when it hydrates a restored
 * session, so a restore plan can reject a bad record before it decides which leases to skip.
 */
export function assertWorkerControlRestoreRecords(records: {
  readonly capabilitySummaries?: readonly WorkerCapabilityCallSummary[];
  readonly events?: readonly WorkerCanonicalEventRecord[];
  readonly supplyRefreshAcks?: readonly WorkerControlSupplyRefreshAck[];
}): void {
  for (const event of records.events ?? []) WorkerCanonicalEventRecordReaderSchema.parse(event);
  for (const summary of records.capabilitySummaries ?? [])
    WorkerCapabilityCallSummaryReaderSchema.parse(summary);
  for (const ack of records.supplyRefreshAcks ?? [])
    WorkerControlSupplyRefreshAckSnapshotReaderSchema.parse(ack);
}

/** Sanitizes restricted transport frames before any server fingerprint, receipt or snapshot. */
export function workerControlEventReceipt(record: WorkerCanonicalEventRecord): unknown {
  if (record.event.type !== 'observation.content.chunk') return record;
  const { data, ...coordinates } = record.event.data;
  const bytes = Buffer.from(data, 'base64');
  return {
    ...record,
    event: {
      type: record.event.type,
      data: {
        ...coordinates,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    },
  };
}

function observationOmissionFingerprint(record: WorkerCanonicalEventRecord): string {
  return canonicalJsonText({
    observationOmitted: true,
    sha256: createHash('sha256')
      .update(canonicalJsonText(workerControlEventReceipt(record)))
      .digest('hex'),
  });
}

/** Tells a Worker that this observation was not kept and that it stops sending them. */
export function observationOmissionAck(sequence: number): WorkerControlResponseEnvelope {
  return WorkerControlResponseEnvelopeSchema.parse({
    accepted: false,
    diagnostics: [
      {
        code: 'observation_limit_reached',
        message: 'Observation omitted at the collection limit.',
      },
    ],
    nextExpectedSequence: sequence + 1,
    schemaVersion: 2,
  });
}

/**
 * Stable lineage required on every worker control request.
 */
export type WorkerControlLineage = WorkerLineage;

/**
 * Worker heartbeat lifecycle labels accepted by NanoCore.
 */
export type WorkerControlHeartbeatStatus = ProtocolWorkerControlHeartbeatStatus;

/**
 * Registration returned when NanoCore arms worker control for one session.
 */
export interface WorkerControlRegistration {
  /** AgentSession registered with the control gateway. */
  launchId: string;
  /** Package snapshot registered with the control gateway. */
  packageSnapshotId: string;
  /** Live-memory worker-control token delivered through the fixed bootstrap boundary. */
  token: string;
  /** Live-memory worker-inference token delivered through the separate bootstrap slot. */
  workerInferenceToken: string;
  /** Live-memory worker-capability token delivered through the separate bootstrap slot. */
  workerCapabilityToken: string;
  /** Lowercase SHA-256 projection durably bound to the worker-control family. */
  workerControlTokenHash: string;
  /** Lowercase SHA-256 projection durably bound to the worker-inference family. */
  workerInferenceTokenHash: string;
  /** Lowercase SHA-256 projection durably bound to the worker-capability family. */
  workerCapabilityTokenHash: string;
}

/**
 * Registration options for one worker-control session.
 */
export interface WorkerControlRegistrationOptions {
  /** Scheduler-owned non-secret sandbox binding associated with all route-token families. */
  readonly sandboxBindingRef?: string;
  /** Exact worker-control token generated by the owning launch path. */
  readonly workerControlToken?: string;
  /** Exact independently generated inference token from the owning launch path. */
  readonly workerInferenceToken?: string;
  /** Exact independently generated capability token from the owning launch path. */
  readonly workerCapabilityToken?: string;
}

/**
 * Worker heartbeat snapshot retained by NanoCore.
 */
export interface WorkerControlHeartbeat {
  /** Worker sequence number for replay ordering. */
  sequence: number;
  /** Current worker lifecycle status. */
  status: WorkerControlHeartbeatStatus;
  /** Optional worker-facing status message. */
  message: string | null;
  /** Timestamp recorded by NanoCore when the heartbeat arrived. */
  lastHeartbeatAt: string;
}

/**
 * Artifact candidate announced by a live worker session.
 */
export interface WorkerControlArtifactNotice {
  /** Gateway-local artifact notice id. */
  artifactId: string;
  /** Worker sequence number for replay ordering. */
  sequence: number;
  /** Artifact title supplied by the worker. */
  title: string;
  /** Worker-local artifact path. */
  path: string;
  /** Optional artifact media type. */
  mediaType: string | null;
  /** Optional worker-announced digest, not proof of collected byte identity. */
  digest?: string | null | undefined;
  /** Optional descriptive hint, not authority to collect a path. */
  collectionHint?: string | null | undefined;
  /** Timestamp recorded by NanoCore when the notice arrived. */
  noticedAt: string;
}

/**
 * Supply refresh acknowledgement reported by a worker runtime adapter.
 */
export interface WorkerControlSupplyRefreshAck {
  /** Worker sequence number for replay ordering. */
  sequence: number;
  /** NanoCore-issued refresh request id acknowledged by the worker. */
  refreshId: string;
  /** Worker-reported refresh outcome. */
  status: 'applied' | 'rejected' | 'unsupported';
  /** Optional product-safe diagnostic supplied by the worker. */
  message: string | null;
  /** Timestamp recorded by NanoCore when the acknowledgement arrived. */
  acknowledgedAt: string;
}

/** Durable final status accepted from one worker turn. */
export interface WorkerControlFinalStatus {
  /** Worker sequence number shared with the canonical terminal event. */
  readonly sequence: number;
  /** Worker-reported terminal status. */
  readonly status:
    | 'blocked'
    | 'cancelled'
    | 'completed'
    | 'degraded'
    | 'failed'
    | 'interrupted'
    | 'lost';
  /** Required terminal stop reason. */
  readonly stopReason: string;
  /** Product-safe terminal diagnostics. */
  readonly diagnostics?: Readonly<Record<string, string>>;
  /** Product-safe evidence manifest digests available at finalization time. */
  readonly evidenceManifestDigests: Readonly<Record<string, string>>;
  /** ISO timestamp when NanoCore accepted the status. */
  readonly acceptedAt: string;
}

/**
 * Product-safe live worker control session snapshot.
 */
export interface WorkerControlSessionSnapshot {
  /** Workspace that owns the worker session. */
  workspaceId: string;
  /** Thread that owns the worker session. */
  threadId: string;
  /** Turn currently executing inside the worker. */
  turnId: string;
  /** AgentSession that owns the sandbox-local worker process. */
  launchId: string;
  /** Agent Environment Package snapshot that authorized the worker process. */
  packageSnapshotId: string;
  /** Latest heartbeat snapshot, if any. */
  heartbeat: WorkerControlHeartbeat | null;
  /** Live artifact notices announced by the worker. */
  artifacts: WorkerControlArtifactNotice[];
  /** Supply refresh acknowledgements reported by the worker. */
  supplyRefreshAcks: WorkerControlSupplyRefreshAck[];
  /** Product-safe capability summaries reported by the worker. */
  capabilitySummaries: WorkerCapabilityCallSummary[];
  /** Canonical live events accepted through worker-control append. */
  events: WorkerCanonicalEventRecord[];
  /** Timestamp recorded when the session was registered. */
  registeredAt: string;
}

/** Restored worker-control session state loaded from durable records. */
export interface WorkerControlSessionRestoreInput {
  /** Durable non-secret sandbox binding owned by the execution attempt. */
  readonly sandboxBindingRef: string;
  /** Durable lowercase SHA-256 projection of the worker-control token. */
  readonly workerControlTokenHash: string;
  /** Durable lowercase SHA-256 projection of the worker-inference token. */
  readonly workerInferenceTokenHash: string;
  /** Durable lowercase SHA-256 projection of the worker-capability token. */
  readonly workerCapabilityTokenHash: string;
  /** Durable redacted AEP snapshot used for package-bound request authentication. */
  readonly environmentPackage?: AgentEnvironmentPackage | null;
  /** Worker lineage owned by the restored session. */
  readonly lineage: WorkerControlLineage;
  /** Timestamp recorded when the session was originally registered or acquired. */
  readonly registeredAt: string;
  /** Durable artifact notices. */
  readonly artifacts?: readonly WorkerControlArtifactNotice[];
  /** Durable supply refresh acknowledgements. */
  readonly supplyRefreshAcks?: readonly WorkerControlSupplyRefreshAck[];
  /** Durable capability summaries. */
  readonly capabilitySummaries?: readonly WorkerCapabilityCallSummary[];
  /** Durable canonical worker events. */
  readonly events?: readonly WorkerCanonicalEventRecord[];
}

/**
 * Options for constructing a worker control gateway.
 */
export interface WorkerControlGatewayOptions {
  readonly hydrate?: (gateway: WorkerControlGateway) => Promise<boolean>;
  /** Optional deterministic token generator for tests. */
  createToken?: () => string;
  /** Optional deterministic inference-token generator for tests. */
  createInferenceToken?: () => string;
  /** Optional deterministic capability-token generator for tests. */
  createCapabilityToken?: () => string;
  /** Optional deterministic clock for tests. */
  now?: () => string;
  /** Optional durable recorder for accepted worker-control records. */
  acceptedRecordRecorder?: WorkerControlAcceptedRecordRecorder;
  /** Prepares Workspace evidence on the split path before publishing the original Native event. */
  prepareObservation?: WorkerControlAcceptedRecordRecorder['prepareObservation'];
  onObservationStop?: (lineage: WorkerControlLineage) => Promise<void>;
  readObservationOmission?: (
    input: WorkerControlSequenceRecorderInput
  ) => boolean | Promise<boolean>;
  /** Optional durable sandbox binding resolver for live lease enforcement. */
  resolveTokenBinding?: WorkerControlTokenBindingResolver;
  /** Optional durable sequence fingerprint recorder. */
  sequenceRecorder?: WorkerControlSequenceRecorder;
  /** Optional transaction boundary for atomic heartbeat persistence. */
  runHeartbeatTransaction?: <T>(operation: () => T) => T;
  /** Original nonterminal sequence then receipt stages, each acknowledged independently. */
  publishControlOperation?: (
    input: ControlWorkerOperationCommand
  ) => Promise<ControlWorkerOperationResult>;
  /** Complete Core heartbeat publication, including reconnect and current liveness. */
  publishHeartbeat?: (
    input: ControlWorkerHeartbeatCommand
  ) => Promise<ControlWorkerHeartbeatResult>;
  /** Complete Core final-status publication; memory installs only after its covering FULL acknowledgement. */
  publishFinalStatus?: (
    input: ControlWorkerFinalStatusCommand
  ) => Promise<ControlWorkerFinalStatusResult>;
  /** Optional transaction boundary for atomic final-status acceptance in an embedded recorder. */
  runFinalStatusTransaction?: <T>(operation: () => T) => T;
  /** Optional binding resolver for cancellation-only first finals and exact final-status replay. */
  resolveFinalStatusTokenBinding?: WorkerControlFinalStatusTokenBindingResolver;
  /** Optional Core-state hook called inside final-status acceptance. */
  onFinalStatusAccepted?: WorkerControlFinalStatusAcceptedHook;
  /** Optional post-commit hook for idempotent workspace finalization. */
  onFinalStatusCommitted?: WorkerControlFinalStatusAcceptedHook;
  /** Optional hook called after a new heartbeat is accepted. */
  onHeartbeatAccepted?: WorkerControlHeartbeatAcceptedHook;
  /** Optional durable authorizer for a process-key reconnect heartbeat. */
  authorizeReconnectHeartbeat?: (input: {
    readonly acceptedAt: string;
    readonly lineage: WorkerControlLineage;
    readonly reconnectKey: string;
    readonly sandboxBindingRef: string;
    readonly workerSequence: number;
  }) => void;
}

/** Metadata emitted after one new worker heartbeat is accepted. */
export interface WorkerControlHeartbeatAcceptedInput {
  /** Sandbox session binding authenticated and retained by the gateway. */
  readonly sandboxBindingRef: string;
  /** Worker lineage bound to the accepted heartbeat. */
  readonly lineage: WorkerControlLineage;
  /** Accepted heartbeat snapshot. */
  readonly heartbeat: WorkerControlHeartbeat;
  /** Optional sequence-zero commitment to the worker process key. */
  readonly workerProcessKeyHash?: string;
}

/**
 * Observes newly accepted worker heartbeats.
 *
 * @param input Accepted heartbeat metadata.
 */
export type WorkerControlHeartbeatAcceptedHook = (
  input: WorkerControlHeartbeatAcceptedInput
) => void;

/**
 * Input passed to the durable sandbox binding resolver.
 */
export interface WorkerControlTokenBindingInput {
  /** Non-secret sandbox binding associated with the authenticated live session. */
  readonly sandboxBindingRef: string;
  /** Presented live-memory token. */
  readonly token?: string;
  /** Exact semantic route family authenticating the token. */
  readonly tokenFamily?: WorkerRouteTokenFamily;
  /** Worker-provided lineage for request binding. */
  readonly lineage: WorkerControlLineage;
}

export type WorkerBindingProof = Pick<
  WorkerControlTokenBindingInput,
  'sandboxBindingRef' | 'lineage'
> & {
  readonly tokenFamily?: WorkerControlTokenBindingInput['tokenFamily'];
  readonly token?: never;
  readonly tokenHash?: string;
};

/** Tokens stay at the gateway. A malformed token never becomes a tokenless lookup. */
export function projectWorkerBinding(input: WorkerControlTokenBindingInput): WorkerBindingProof {
  const { lineage, sandboxBindingRef, token, tokenFamily } = input;
  return {
    lineage,
    sandboxBindingRef,
    tokenFamily,
    ...(token === undefined
      ? {}
      : {
          tokenHash: isWorkerRouteToken(token) ? hashWorkerRouteToken(token) : '',
        }),
  };
}

/**
 * Result returned by the durable sandbox binding resolver.
 */
export type WorkerControlTokenBindingResolution =
  | {
      /** The binding is valid for a live lease. */
      readonly status: 'accepted';
      /** Exact attempt proved by the Native resolver, required for credential receipt lineage. */
      readonly attempt?: { readonly attemptId: string };
    }
  | {
      /** The binding is not usable for worker-control authentication. */
      readonly status: 'rejected';
      /** Stable rejection reason projected to a gateway error. */
      readonly reason:
        | 'binding-not-found'
        | 'lineage-mismatch'
        | 'attempt-not-live'
        | 'reconnect-required';
    };

/**
 * Resolves one worker-control sandbox binding reference against durable state.
 *
 * @param input Binding lookup input.
 * @returns Binding resolution.
 */
export type WorkerControlTokenBindingResolver = (
  input: WorkerControlTokenBindingInput
) => WorkerControlTokenBindingResolution | Promise<WorkerControlTokenBindingResolution>;

/** Semantic route-token families served by the worker gateway. */
export type WorkerRouteTokenFamily = 'capability' | 'worker-control' | 'inference';

/** Binding resolution used only by the final-status operation. */
export type WorkerControlFinalStatusTokenBindingResolution =
  | {
      /** Binding is valid for this final-status request. */
      readonly status: 'accepted';
      /** True when only an exact already-accepted final status may replay. */
      readonly replayOnly: boolean;
      /** Restricts a first final to cancellation or interruption with the canonical aborted StopReason. */
      readonly cancellationOnly?: true;
    }
  | {
      /** Binding cannot authorize this final-status request. */
      readonly status: 'rejected';
      /** Stable rejection reason. */
      readonly reason:
        | 'binding-not-found'
        | 'lineage-mismatch'
        | 'attempt-not-live'
        | 'reconnect-required';
    };

/** Resolves live acceptance, a cancellation-only first final, or exact final-status replay. */
export type WorkerControlFinalStatusTokenBindingResolver = (
  input: WorkerControlTokenBindingInput
) =>
  | WorkerControlFinalStatusTokenBindingResolution
  | Promise<WorkerControlFinalStatusTokenBindingResolution>;

/** Input used to record one durable worker-control sequence fingerprint. */
export interface WorkerControlSequenceRecorderInput {
  /** Worker lineage bound to the control request. */
  readonly lineage: WorkerControlLineage;
  /** Control operation stream. */
  readonly operation: string;
  readonly requireContinuous?: true | undefined;
  /** Worker sequence within the operation stream. */
  readonly sequence: number;
  /** Stable fingerprint of the accepted request payload. */
  readonly fingerprint: string;
}

/** Durable sequence recorder outcome. */
export type WorkerControlSequenceRecorderResult =
  | {
      /** Sequence was accepted or already present with identical content. */
      readonly status: 'accepted';
      /** Whether durable state already contained the same sequence and fingerprint. */
      readonly duplicate: boolean;
      /** Next expected sequence derived from durable state. */
      readonly nextExpectedSequence: number;
    }
  | {
      /** Sequence was rejected. */
      readonly status: 'conflict' | 'stale';
      /** Stable gateway error code to project. */
      readonly code: 'worker_control_sequence_conflict' | 'worker_control_sequence_stale';
      /** Human-readable rejection detail. */
      readonly message: string;
    };

/** Records durable sequence fingerprints for sequenced worker-control operations. */
export interface WorkerControlSequenceRecorder {
  /**
   * Accepts or rejects one sequence fingerprint.
   *
   * @param input Sequence fingerprint record.
   * @returns Durable accept/reject outcome.
   */
  accept(input: WorkerControlSequenceRecorderInput): WorkerControlSequenceRecorderResult;
}

/** Input used to record one accepted worker-control record. */
export interface WorkerControlAcceptedRecordRecorderInput {
  /** Worker lineage bound to the control request. */
  readonly lineage: WorkerControlLineage;
  /** Control operation stream. */
  readonly operation: string;
  /** Stable key within the operation stream. */
  readonly recordKey: string;
  /** Worker sequence when the operation is sequenced. */
  readonly sequence?: number | null;
  /** Product-safe accepted record. */
  readonly record: unknown;
  /** ISO timestamp when NanoCore accepted the record. */
  readonly acceptedAt: string;
}

/** Records accepted worker-control records into durable storage. */
export interface WorkerControlAcceptedRecordRecorder {
  /** Finishes native observation publication before the separate synchronous Core acceptance step. */
  prepareObservation?(record: WorkerCanonicalEventRecord): Promise<void>;
  /**
   * Stores one accepted worker-control record.
   *
   * @param input Accepted worker-control record.
   */
  record(input: WorkerControlAcceptedRecordRecorderInput): void;
}

/** Input passed to final-status lifecycle hooks. */
export interface WorkerControlFinalStatusAcceptedInput {
  /** Non-secret sandbox binding reference presented as the worker bearer token. */
  readonly sandboxBindingRef: string;
  /** Worker-provided lineage for request binding. */
  readonly lineage: WorkerControlLineage;
  /** Canonical terminal event type. */
  readonly eventType: 'turn.completed' | 'turn.failed';
}

/**
 * Observes one accepted or exactly replayed final status.
 *
 * @param input Final-status metadata.
 */
export type WorkerControlFinalStatusAcceptedHook = (
  input: WorkerControlFinalStatusAcceptedInput
) => void;

/**
 * Input shared by authenticated worker control requests.
 */
interface AuthenticatedWorkerControlInput {
  /** HTTP Authorization header value. */
  authorization: string | null;
  /** Explicit worker-control family selected by the HTTP route. */
  tokenFamily?: 'worker-control';
  /** Worker-provided lineage for request binding. */
  lineage: WorkerControlLineage;
  /** Reports gateway-owned lineage only after the existing authentication and binding checks. */
  onAuthenticated?: ((lineage: WorkerControlLineage) => void) | undefined;
  /** Original request cancellation, carried into the bounded owner wait. */
  signal?: AbortSignal | undefined;
  /** Current shared resource restriction, never an authentication verdict. */
  recheckAdmission?: (() => void) | undefined;
}

/**
 * Mutable session state retained by the process-local control gateway.
 */
interface WorkerControlSessionState {
  /** Package that authorized the worker session. */
  readonly environmentPackage: AgentEnvironmentPackage | null;
  /** Stable worker-control lineage for request matching. */
  readonly lineage: WorkerControlLineage;
  /** Durable non-secret sandbox binding associated with the execution attempt. */
  readonly sandboxBindingRef: string | null;
  /** Lowercase SHA-256 projection of the worker-control token. */
  readonly workerControlTokenHash: string;
  /** Lowercase SHA-256 projection of the worker-inference token, when active. */
  readonly workerInferenceTokenHash: string | null;
  /** Lowercase SHA-256 projection of the worker-capability token, when active. */
  readonly workerCapabilityTokenHash: string | null;
  /** Product-safe snapshot updated by worker requests. */
  readonly snapshot: WorkerControlSessionSnapshot;
  /** Canonical event fingerprints keyed by worker event sequence. */
  readonly eventFingerprintsBySequence: Map<number, string>;
  /** Control operation fingerprints keyed by operation name and worker sequence. */
  readonly operationFingerprintsBySequence: Map<string, Map<number, string>>;
  /** Highest canonical event sequence accepted on the event append channel. */
  highestEventSequence: number | null;
  /** Highest worker sequence accepted per sequenced control operation. */
  readonly highestOperationSequenceByOperation: Map<string, number>;
}

/**
 * Process-local worker control gateway serving private Sandbox Integration routes.
 */
export class WorkerControlGateway {
  private readonly authorizeReconnectHeartbeat: WorkerControlGatewayOptions['authorizeReconnectHeartbeat'];
  private readonly createToken: () => string;
  private readonly createInferenceToken: () => string;
  private readonly createCapabilityToken: () => string;
  private readonly now: () => string;
  private readonly acceptedRecordRecorder: WorkerControlAcceptedRecordRecorder | null;
  private readonly prepareObservation: WorkerControlGatewayOptions['prepareObservation'];
  private readonly onObservationStop: WorkerControlGatewayOptions['onObservationStop'];
  private readonly readObservationOmission: WorkerControlGatewayOptions['readObservationOmission'];
  private readonly publishControlOperation: WorkerControlGatewayOptions['publishControlOperation'];
  private readonly publishHeartbeat: WorkerControlGatewayOptions['publishHeartbeat'];
  private readonly heartbeatClock: WorkerControlGatewayOptions['now'];
  private readonly publishFinalStatus: WorkerControlGatewayOptions['publishFinalStatus'];
  private readonly onFinalStatusAccepted: WorkerControlFinalStatusAcceptedHook | null;
  private readonly onFinalStatusCommitted: WorkerControlFinalStatusAcceptedHook | null;
  private readonly onHeartbeatAccepted: WorkerControlHeartbeatAcceptedHook | null;
  private readonly resolveFinalStatusTokenBinding: WorkerControlFinalStatusTokenBindingResolver | null;
  private readonly resolveTokenBinding: WorkerControlTokenBindingResolver | null;
  private readonly runFinalStatusTransaction: (<T>(operation: () => T) => T) | null;
  private readonly runHeartbeatTransaction: (<T>(operation: () => T) => T) | null;
  private readonly sequenceRecorder: WorkerControlSequenceRecorder | null;
  private readonly sessionsBySnapshotId = new Map<string, WorkerControlSessionState>();

  /**
   * Creates a worker control gateway.
   *
   * @param options Optional deterministic hooks for tests.
   */
  private readonly hydration: Promise<void> | undefined;
  private held = false;
  public constructor(options: WorkerControlGatewayOptions = {}) {
    this.authorizeReconnectHeartbeat = options.authorizeReconnectHeartbeat;
    this.createToken = options.createToken ?? createRandomToken;
    this.createInferenceToken = options.createInferenceToken ?? createRandomToken;
    this.createCapabilityToken = options.createCapabilityToken ?? createRandomToken;
    this.now = options.now ?? (() => new Date().toISOString());
    this.acceptedRecordRecorder = options.acceptedRecordRecorder ?? null;
    this.prepareObservation =
      options.prepareObservation ??
      options.acceptedRecordRecorder?.prepareObservation?.bind(options.acceptedRecordRecorder);
    this.publishFinalStatus = options.publishFinalStatus;
    this.publishHeartbeat = options.publishHeartbeat;
    this.publishControlOperation = options.publishControlOperation;
    this.onObservationStop = options.onObservationStop;
    this.readObservationOmission = options.readObservationOmission;
    this.heartbeatClock = options.now;
    this.onFinalStatusAccepted = options.onFinalStatusAccepted ?? null;
    this.onFinalStatusCommitted = options.onFinalStatusCommitted ?? null;
    this.onHeartbeatAccepted = options.onHeartbeatAccepted ?? null;
    this.resolveFinalStatusTokenBinding = options.resolveFinalStatusTokenBinding ?? null;
    this.resolveTokenBinding = options.resolveTokenBinding ?? null;
    this.runFinalStatusTransaction = options.runFinalStatusTransaction ?? null;
    this.runHeartbeatTransaction = options.runHeartbeatTransaction ?? null;
    this.sequenceRecorder = options.sequenceRecorder ?? null;
    if (options.hydrate) {
      this.held = true;
      this.hydration = options.hydrate(this).then(
        (ready) => {
          this.held = !ready;
        },
        () => {
          this.held = true;
        }
      );
    }
  }

  /**
   * Registers one package snapshot with three distinct live-memory route tokens.
   *
   * @param environmentPackage Resolved Agent Environment Package.
   * @returns Registration containing the raw bootstrap tokens and hash-only durable projections.
   */
  public registerSession(
    environmentPackage: AgentEnvironmentPackage,
    options: WorkerControlRegistrationOptions = {}
  ): WorkerControlRegistration {
    if (this.restoreHeld())
      throw new WorkerControlGatewayError(
        'worker_observation_storage_unavailable',
        'Worker Control restore is held.',
        503
      );
    const suppliedTokenCount = [
      options.workerControlToken,
      options.workerInferenceToken,
      options.workerCapabilityToken,
    ].filter((token) => token !== undefined).length;
    if (suppliedTokenCount !== 0 && suppliedTokenCount !== 3) {
      throw new Error('Worker route tokens must be supplied together.');
    }

    const token = options.workerControlToken ?? this.createToken();
    const workerInferenceToken = options.workerInferenceToken ?? this.createInferenceToken();
    const workerCapabilityToken = options.workerCapabilityToken ?? this.createCapabilityToken();

    if (options.workerControlToken && !isWorkerRouteToken(options.workerControlToken)) {
      throw new Error('Worker-control token must be a 43-character unpadded base64url value.');
    }
    if (options.workerInferenceToken && !isWorkerRouteToken(options.workerInferenceToken)) {
      throw new Error('Worker-inference token must be a 43-character unpadded base64url value.');
    }
    if (options.workerCapabilityToken && !isWorkerRouteToken(options.workerCapabilityToken)) {
      throw new Error('Worker-capability token must be a 43-character unpadded base64url value.');
    }
    if (new Set([token, workerInferenceToken, workerCapabilityToken]).size !== 3) {
      throw new Error('Worker route tokens must be distinct.');
    }

    const workerControlTokenHash = hashWorkerRouteToken(token);
    const workerInferenceTokenHash = hashWorkerRouteToken(workerInferenceToken);
    const workerCapabilityTokenHash = hashWorkerRouteToken(workerCapabilityToken);
    const lineage = lineageFromEnvironmentPackage(environmentPackage);

    this.unregisterSession(environmentPackage.snapshotId);
    const snapshot: WorkerControlSessionSnapshot = {
      launchId: environmentPackage.scope.launchId,
      artifacts: [],
      capabilitySummaries: [],
      events: [],
      heartbeat: null,
      packageSnapshotId: environmentPackage.snapshotId,
      registeredAt: this.now(),
      supplyRefreshAcks: [],
      threadId: environmentPackage.scope.threadId,
      turnId: environmentPackage.scope.turnId,
      workspaceId: environmentPackage.scope.workspaceId,
    };
    const state: WorkerControlSessionState = {
      environmentPackage,
      eventFingerprintsBySequence: new Map(),
      highestEventSequence: null,
      highestOperationSequenceByOperation: new Map(),
      operationFingerprintsBySequence: new Map(),
      sandboxBindingRef: options.sandboxBindingRef ?? null,
      snapshot,
      workerControlTokenHash,
      workerInferenceTokenHash,
      workerCapabilityTokenHash,
      lineage,
    };

    this.sessionsBySnapshotId.set(environmentPackage.snapshotId, state);

    return {
      launchId: environmentPackage.scope.launchId,
      packageSnapshotId: environmentPackage.snapshotId,
      token,
      workerCapabilityToken,
      workerCapabilityTokenHash,
      workerControlTokenHash,
      workerInferenceToken,
      workerInferenceTokenHash,
    };
  }

  /**
   * Revokes one live package session and all route-token families.
   *
   * @param packageSnapshotId Package snapshot whose session should be revoked.
   * @returns True when a registered session was removed.
   */
  public unregisterSession(packageSnapshotId: string): boolean {
    const state = this.sessionsBySnapshotId.get(packageSnapshotId);

    if (!state) {
      return false;
    }

    this.sessionsBySnapshotId.delete(packageSnapshotId);

    return true;
  }

  /**
   * Restores one durable worker-control session into process serving state.
   *
   * @param input Durable session snapshot to serve.
   */
  public restoreSession(input: WorkerControlSessionRestoreInput): void {
    this.restoreSessions([input]);
  }

  /** True only while boot holds Worker Control restore: new Worker admission must refuse early. */
  public restoreHeld(): boolean {
    return this.held;
  }

  /** Wait for the entire original plan, never a partially visible session set. */
  public async waitForRestore(): Promise<void> {
    await this.hydration;
  }

  /** Checks every planned restore before changing the live session registry. */
  public restoreSessions(inputs: readonly WorkerControlSessionRestoreInput[]): void {
    const states = inputs.map((input) => this.prepareRestoredSession(input));
    for (const state of states)
      this.sessionsBySnapshotId.set(state.lineage.packageSnapshotId, state);
  }

  private prepareRestoredSession(
    input: WorkerControlSessionRestoreInput
  ): WorkerControlSessionState {
    if (
      input.environmentPackage &&
      !sameLineage(lineageFromEnvironmentPackage(input.environmentPackage), input.lineage)
    ) {
      throw new WorkerControlGatewayError(
        'worker_control_package_restore_mismatch',
        'Restored worker package does not match the durable token session lineage.',
        409
      );
    }

    if (!isLowercaseSha256(input.workerControlTokenHash)) {
      throw new WorkerControlGatewayError(
        'worker_control_restore_hash_missing',
        'Restored worker session requires a valid worker-control token hash.',
        409
      );
    }
    if (!isLowercaseSha256(input.workerInferenceTokenHash)) {
      throw new WorkerControlGatewayError(
        'worker_inference_restore_hash_invalid',
        'Restored worker session has an invalid worker-inference token hash.',
        409
      );
    }
    if (!isLowercaseSha256(input.workerCapabilityTokenHash)) {
      throw new WorkerControlGatewayError(
        'worker_capability_restore_hash_invalid',
        'Restored worker session has an invalid worker-capability token hash.',
        409
      );
    }
    if (
      new Set([
        input.workerControlTokenHash,
        input.workerInferenceTokenHash,
        input.workerCapabilityTokenHash,
      ]).size !== 3
    ) {
      throw new WorkerControlGatewayError(
        'worker_route_token_hash_conflict',
        'Restored worker route-token hashes must be distinct.',
        409
      );
    }

    const events = [...(input.events ?? [])].map((event) =>
      cloneCanonicalEventRecord(WorkerCanonicalEventRecordReaderSchema.parse(event))
    );
    const snapshot: WorkerControlSessionSnapshot = {
      launchId: input.lineage.launchId,
      artifacts: [...(input.artifacts ?? [])].map((artifact) => ({ ...artifact })),
      capabilitySummaries: [...(input.capabilitySummaries ?? [])].map((summary) =>
        cloneCapabilitySummary(WorkerCapabilityCallSummaryReaderSchema.parse(summary))
      ),
      events,
      heartbeat: null,
      packageSnapshotId: input.lineage.packageSnapshotId,
      registeredAt: input.registeredAt,
      supplyRefreshAcks: [...(input.supplyRefreshAcks ?? [])].map((ack) =>
        WorkerControlSupplyRefreshAckSnapshotReaderSchema.parse(ack)
      ),
      threadId: input.lineage.threadId,
      turnId: input.lineage.turnId,
      workspaceId: input.lineage.workspaceId,
    };
    return {
      environmentPackage: input.environmentPackage ?? null,
      eventFingerprintsBySequence: new Map(
        events.map((event) => [event.sequence, canonicalJsonText(event)])
      ),
      highestEventSequence:
        events.length === 0 ? null : Math.max(...events.map((event) => event.sequence)),
      highestOperationSequenceByOperation: new Map(),
      lineage: input.lineage,
      operationFingerprintsBySequence: new Map(),
      sandboxBindingRef: input.sandboxBindingRef,
      snapshot,
      workerControlTokenHash: input.workerControlTokenHash,
      workerInferenceTokenHash: input.workerInferenceTokenHash,
      workerCapabilityTokenHash: input.workerCapabilityTokenHash,
    };
  }

  /**
   * Records one live worker heartbeat.
   *
   * @param input Authenticated heartbeat request.
   * @returns Canonical acknowledgement; exact retries do not renew attempt liveness.
   */
  public async recordHeartbeat(
    input: AuthenticatedWorkerControlInput & WorkerControlHeartbeatRequest
  ): Promise<WorkerControlResponseEnvelope> {
    const request = WorkerControlHeartbeatRequestReaderSchema.parse({
      body: input.body,
      lineage: input.lineage,
      operation: input.operation,
      ...(input.reconnectKey ? { reconnectKey: input.reconnectKey } : {}),
      schemaVersion: input.schemaVersion,
      sequence: input.sequence,
    });
    const heartbeatEnvelope = {
      body: request.body,
      lineage: request.lineage,
      operation: request.operation,
      schemaVersion: request.schemaVersion,
      sequence: request.sequence,
    };
    const publishHeartbeat = this.publishHeartbeat;
    if (publishHeartbeat) {
      const authorize = async () => {
        await this.waitForRestore();
        const { state, token } = this.requireFinalStatusSession(input);
        const sandboxBindingRef = this.requireSandboxBindingRef(state);
        if (!request.reconnectKey) {
          await this.assertTokenBinding(state, token, 'worker-control', request.lineage);
          input.onAuthenticated?.({ ...state.lineage });
        } else {
          // Reconnect-required is the one preflight state the native adoption may resolve.
          const resolution = await this.resolveTokenBinding?.({
            lineage: request.lineage,
            sandboxBindingRef,
            token,
            tokenFamily: 'worker-control',
          });
          if (resolution?.status === 'rejected' && resolution.reason !== 'reconnect-required')
            this.throwTokenBindingRejection(resolution.reason);
        }
        this.assertRegistered(state);
        input.signal?.throwIfAborted();
        return { state, token, sandboxBindingRef };
      };
      const publish = ({
        state,
        token,
        sandboxBindingRef,
      }: Awaited<ReturnType<typeof authorize>>) => {
        // Reconnect authentication completes in the native owner; unavailable
        // resources must still refuse before that heartbeat publication begins.
        input.recheckAdmission?.();
        return publishHeartbeat({
          lineage: request.lineage,
          sandboxBindingRef,
          tokenHash: hashWorkerRouteToken(token),
          payload: {
            request: heartbeatEnvelope,
            ...(this.heartbeatClock ? { acceptedAt: this.heartbeatClock() } : {}),
            ...(request.reconnectKey
              ? {
                  reconnectProcessKeyHash: createHash('sha256')
                    .update(Buffer.from(request.reconnectKey, 'base64url'))
                    .digest('base64url'),
                }
              : {}),
          },
        }).then((result) => {
          if (request.reconnectKey) input.onAuthenticated?.({ ...state.lineage });
          let fingerprints = state.operationFingerprintsBySequence.get('heartbeat');
          if (!fingerprints) {
            fingerprints = new Map();
            state.operationFingerprintsBySequence.set('heartbeat', fingerprints);
          }
          fingerprints.set(request.sequence, sequencedControlFingerprint(heartbeatEnvelope));
          state.highestOperationSequenceByOperation.set(
            'heartbeat',
            Math.max(
              state.highestOperationSequenceByOperation.get('heartbeat') ?? -1,
              result.nextExpectedSequence - 1
            )
          );
          if (!result.duplicate)
            state.snapshot.heartbeat = {
              lastHeartbeatAt: result.acceptedAt,
              message: request.body.message ?? null,
              sequence: request.sequence,
              status: request.body.status,
            };
          return WorkerControlResponseEnvelopeSchema.parse({
            schemaVersion: 2,
            accepted: true,
            nextExpectedSequence: result.nextExpectedSequence,
            diagnostics: [],
          });
        });
      };
      input.signal?.throwIfAborted();
      return publish(await authorize());
    }
    let acceptedState: WorkerControlSessionState | undefined;
    let previousHeartbeat: WorkerControlHeartbeat | null = null;

    const acceptedAt = this.now();
    const state = await this.requireSession(
      {
        authorization: input.authorization,
        lineage: request.lineage,
        onAuthenticated: input.onAuthenticated,
      },
      request.reconnectKey
        ? {
            acceptedAt,
            reconnectKey: request.reconnectKey,
            workerSequence: request.sequence,
          }
        : undefined
    );
    const accept = (): WorkerControlResponseEnvelope => {
      const sequence = acceptSequencedControlOperation(
        state,
        'heartbeat',
        request.sequence,
        heartbeatEnvelope,
        request.lineage,
        this.sequenceRecorder
      );

      if (!sequence.duplicate) {
        acceptedState = state;
        previousHeartbeat = state.snapshot.heartbeat;
      }
      const acknowledgement = WorkerControlResponseEnvelopeSchema.parse({
        schemaVersion: 2,
        accepted: true,
        nextExpectedSequence: sequence.nextExpectedSequence,
        diagnostics: [],
      });
      if (sequence.duplicate) return acknowledgement;

      const heartbeat: WorkerControlHeartbeat = {
        lastHeartbeatAt: acceptedAt,
        message: request.body.message ?? null,
        sequence: request.sequence,
        status: request.body.status,
      };

      this.onHeartbeatAccepted?.({
        heartbeat: { ...heartbeat },
        lineage: { ...request.lineage },
        sandboxBindingRef: this.requireSandboxBindingRef(state),
        ...(request.body.processKeyHash
          ? { workerProcessKeyHash: request.body.processKeyHash }
          : {}),
      });
      state.snapshot.heartbeat = heartbeat;

      return acknowledgement;
    };

    try {
      return this.runHeartbeatTransaction ? this.runHeartbeatTransaction(accept) : accept();
    } catch (error) {
      // Only the enclosing transaction can establish durability; a failed commit must not leave a cache-only ACK.
      if (acceptedState) {
        rollbackSequencedControlOperation(acceptedState, 'heartbeat', request.sequence);
        acceptedState.snapshot.heartbeat = previousHeartbeat;
      }
      throw error;
    }
  }

  /**
   * Records one live artifact candidate notice.
   *
   * @param input Authenticated artifact notice request.
   * @returns Recorded artifact notice.
   */
  public recordArtifactNotice(
    input: AuthenticatedWorkerControlInput & {
      /** Worker sequence number. */
      sequence: number;
      /** Artifact candidate fields. */
      artifact: {
        /** Artifact title. */
        title: string;
        /** Worker-local artifact path. */
        path: string;
        /** Optional media type. */
        mediaType?: string | null | undefined;
        /** Optional worker-announced digest. */
        digest?: string | null | undefined;
        /** Optional descriptive collection hint. */
        collectionHint?: string | null | undefined;
      };
    }
  ): WorkerControlArtifactNotice | Promise<WorkerControlArtifactNotice> {
    return this.withAuthenticatedSession(input, (state) => this.acceptArtifactNotice(input, state));
  }

  private acceptArtifactNotice(
    input: Parameters<WorkerControlGateway['recordArtifactNotice']>[0],
    state: WorkerControlSessionState
  ): WorkerControlArtifactNotice | Promise<WorkerControlArtifactNotice> {
    if (this.publishControlOperation) {
      const artifact: WorkerControlArtifactNotice = {
        artifactId: `worker-artifact-${input.lineage.packageSnapshotId}-${input.sequence}`,
        mediaType: input.artifact.mediaType ?? null,
        noticedAt: this.now(),
        path: input.artifact.path,
        sequence: input.sequence,
        title: input.artifact.title,
        ...(input.artifact.digest !== undefined ? { digest: input.artifact.digest } : {}),
        ...(input.artifact.collectionHint !== undefined
          ? { collectionHint: input.artifact.collectionHint }
          : {}),
      };
      return this.publishNonterminal(
        state,
        {
          kind: 'record',
          operation: 'artifact_notice',
          record: artifact,
          recordKey: String(input.sequence),
          sequence: input.sequence,
          acceptedAt: artifact.noticedAt,
        },
        sequencedControlFingerprint(input),
        input.recheckAdmission
      ).then((sequence) => {
        if (sequence.duplicate) {
          let original = state.snapshot.artifacts.find(
            (candidate) => candidate.sequence === input.sequence
          );
          if (
            !original &&
            sequence.record &&
            typeof sequence.record === 'object' &&
            'artifactId' in sequence.record
          ) {
            original = sequence.record as WorkerControlArtifactNotice;
            state.snapshot.artifacts.push(original);
          }
          if (!original)
            throw new Error(
              `Sequenced artifact notice retry has no recorded artifact: ${input.sequence}`
            );
          return { ...original };
        }
        state.snapshot.artifacts.push(artifact);
        return { ...artifact };
      });
    }
    const sequence = acceptSequencedControlOperation(
      state,
      'artifact_notice',
      input.sequence,
      input,
      input.lineage,
      this.sequenceRecorder
    );

    if (sequence.duplicate) {
      const artifact = state.snapshot.artifacts.find(
        (candidate) => candidate.sequence === input.sequence
      );

      if (!artifact) {
        throw new Error(
          `Sequenced artifact notice retry has no recorded artifact: ${input.sequence}`
        );
      }

      return { ...artifact };
    }

    const artifact: WorkerControlArtifactNotice = {
      artifactId: `worker-artifact-${input.lineage.packageSnapshotId}-${input.sequence}`,
      mediaType: input.artifact.mediaType ?? null,
      noticedAt: this.now(),
      path: input.artifact.path,
      sequence: input.sequence,
      title: input.artifact.title,
      ...(input.artifact.digest !== undefined ? { digest: input.artifact.digest } : {}),
      ...(input.artifact.collectionHint !== undefined
        ? { collectionHint: input.artifact.collectionHint }
        : {}),
    };

    state.snapshot.artifacts.push(artifact);
    this.recordAcceptedRecord({
      acceptedAt: artifact.noticedAt,
      lineage: input.lineage,
      operation: 'artifact_notice',
      record: artifact,
      recordKey: String(input.sequence),
      sequence: input.sequence,
    });

    return { ...artifact };
  }

  /**
   * Records one supply refresh acknowledgement from the authenticated worker.
   *
   * @param input Authenticated supply refresh acknowledgement request.
   * @returns Recorded acknowledgement.
   */
  public recordSupplyRefreshAck(
    input: AuthenticatedWorkerControlInput & {
      /** Worker sequence number. */
      sequence: number;
      /** NanoCore-issued refresh request id acknowledged by the worker. */
      refreshId: string;
      /** Worker-reported refresh outcome. */
      status: WorkerControlSupplyRefreshAck['status'];
      /** Optional product-safe diagnostic supplied by the worker. */
      message?: string | null;
    }
  ): WorkerControlSupplyRefreshAck | Promise<WorkerControlSupplyRefreshAck> {
    const body = WorkerControlSupplyRefreshAckBodyReaderSchema.parse(input);
    return this.withAuthenticatedSession(input, (state) =>
      this.acceptSupplyRefreshAck(input, state, body)
    );
  }

  private acceptSupplyRefreshAck(
    input: Parameters<WorkerControlGateway['recordSupplyRefreshAck']>[0],
    state: WorkerControlSessionState,
    body: ReturnType<typeof WorkerControlSupplyRefreshAckBodyReaderSchema.parse>
  ): WorkerControlSupplyRefreshAck | Promise<WorkerControlSupplyRefreshAck> {
    if (this.publishControlOperation) {
      const ack: WorkerControlSupplyRefreshAck = {
        acknowledgedAt: this.now(),
        message: body.message ?? null,
        refreshId: body.refreshId,
        sequence: input.sequence,
        status: body.status,
      };
      return this.publishNonterminal(
        state,
        {
          kind: 'record',
          operation: 'supply_refresh_ack',
          record: ack,
          recordKey: String(input.sequence),
          sequence: input.sequence,
          acceptedAt: ack.acknowledgedAt,
        },
        sequencedControlFingerprint({ ...body, lineage: input.lineage, sequence: input.sequence }),
        input.recheckAdmission
      ).then((sequence) => {
        if (sequence.duplicate) {
          let original = state.snapshot.supplyRefreshAcks.find(
            (candidate) => candidate.sequence === input.sequence
          );
          if (
            !original &&
            sequence.record &&
            typeof sequence.record === 'object' &&
            'refreshId' in sequence.record
          ) {
            original = sequence.record as WorkerControlSupplyRefreshAck;
            state.snapshot.supplyRefreshAcks.push(original);
          }
          if (!original)
            throw new Error(
              `Sequenced supply refresh acknowledgement retry has no recorded acknowledgement: ${input.sequence}`
            );
          return { ...original };
        }
        state.snapshot.supplyRefreshAcks.push(ack);
        return { ...ack };
      });
    }
    const sequence = acceptSequencedControlOperation(
      state,
      'supply_refresh_ack',
      input.sequence,
      { ...body, lineage: input.lineage, sequence: input.sequence },
      input.lineage,
      this.sequenceRecorder
    );

    if (sequence.duplicate) {
      const ack = state.snapshot.supplyRefreshAcks.find(
        (candidate) => candidate.sequence === input.sequence
      );

      if (!ack) {
        throw new Error(
          `Sequenced supply refresh acknowledgement retry has no recorded acknowledgement: ${input.sequence}`
        );
      }

      return { ...ack };
    }

    const ack: WorkerControlSupplyRefreshAck = {
      acknowledgedAt: this.now(),
      message: body.message ?? null,
      refreshId: body.refreshId,
      sequence: input.sequence,
      status: body.status,
    };

    state.snapshot.supplyRefreshAcks.push(ack);
    this.recordAcceptedRecord({
      acceptedAt: ack.acknowledgedAt,
      lineage: input.lineage,
      operation: 'supply_refresh_ack',
      record: ack,
      recordKey: String(input.sequence),
      sequence: input.sequence,
    });

    return { ...ack };
  }

  /**
   * Records one product-safe capability summary from the authenticated worker.
   *
   * @param input Authenticated capability summary request.
   * @returns Worker-control response envelope.
   */
  public recordCapabilitySummary(
    input: AuthenticatedWorkerControlInput & {
      /** Product-safe capability summary record to validate and retain. */
      summary: unknown;
    }
  ): WorkerControlResponseEnvelope | Promise<WorkerControlResponseEnvelope> {
    return this.withAuthenticatedSession(input, (state) =>
      this.acceptCapabilitySummary(input, state)
    );
  }

  private acceptCapabilitySummary(
    input: Parameters<WorkerControlGateway['recordCapabilitySummary']>[0],
    state: WorkerControlSessionState
  ): WorkerControlResponseEnvelope | Promise<WorkerControlResponseEnvelope> {
    const parsed = WorkerCapabilityCallSummaryReaderSchema.safeParse(input.summary);

    if (!parsed.success) {
      throw new WorkerControlGatewayError(
        'worker_control_invalid_capability_summary',
        'Worker capability summary failed canonical schema validation.',
        400
      );
    }

    const summary = parsed.data;

    if (!sameLineage(input.lineage, summary.lineage)) {
      throw new WorkerControlGatewayError(
        'worker_control_lineage_mismatch',
        'Worker capability summary lineage does not match the authenticated request lineage.',
        403
      );
    }

    if (this.publishControlOperation)
      return this.publishNonterminal(
        state,
        {
          kind: 'record',
          operation: 'capability_summary',
          record: summary,
          recordKey: String(summary.sequence),
          sequence: summary.sequence,
          acceptedAt: summary.completedAt ?? this.now(),
        },
        sequencedControlFingerprint(summary),
        input.recheckAdmission
      ).then((sequence) => {
        if (!sequence.duplicate)
          state.snapshot.capabilitySummaries.push(cloneCapabilitySummary(summary));
        return WorkerControlResponseEnvelopeSchema.parse({
          accepted: true,
          diagnostics: [],
          nextExpectedSequence: sequence.nextExpectedSequence,
          schemaVersion: 2,
        });
      });
    const sequence = acceptSequencedControlOperation(
      state,
      'capability_summary',
      summary.sequence,
      summary,
      summary.lineage,
      this.sequenceRecorder
    );

    if (sequence.duplicate) {
      return WorkerControlResponseEnvelopeSchema.parse({
        accepted: true,
        diagnostics: [],
        nextExpectedSequence: sequence.nextExpectedSequence,
        schemaVersion: 2,
      });
    }

    state.snapshot.capabilitySummaries.push(cloneCapabilitySummary(summary));
    this.recordAcceptedRecord({
      acceptedAt: summary.completedAt ?? this.now(),
      lineage: input.lineage,
      operation: 'capability_summary',
      record: summary,
      recordKey: String(summary.sequence),
      sequence: summary.sequence,
    });

    return WorkerControlResponseEnvelopeSchema.parse({
      accepted: true,
      diagnostics: [],
      nextExpectedSequence: sequence.nextExpectedSequence,
      schemaVersion: 2,
    });
  }

  /**
   * Authenticates a worker-facing request and returns its product-safe session snapshot.
   *
   * @param input Authenticated worker request.
   * @returns Product-safe live session snapshot.
   */
  public async authenticateRequest(
    input: AuthenticatedWorkerControlInput
  ): Promise<WorkerControlSessionSnapshot> {
    return cloneSnapshot((await this.requireSession(input)).snapshot);
  }

  /**
   * Authenticates a worker request against its registered package and original live attempt.
   *
   * @param input Authenticated worker request.
   * @returns Original attempt and package from the same authority decision.
   * @throws WorkerControlGatewayError when either piece of authority is unavailable.
   */
  public async authenticatePackageRequest(input: AuthenticatedWorkerControlInput): Promise<{
    readonly environmentPackage: AgentEnvironmentPackage;
    readonly attemptId: string;
  }> {
    let attemptId: string | undefined;
    const session = await this.requireSession(input, undefined, (current) => {
      attemptId = current;
    });
    if (!attemptId) this.throwTokenBindingRejection('attempt-not-live');
    return { environmentPackage: this.requireEnvironmentPackage(session), attemptId };
  }

  /**
   * Authenticates a worker bearer token without trusting caller-supplied lineage.
   *
   * @param authorization HTTP Authorization header value.
   * @param authentication Exact route-token family to authenticate.
   * @returns Registered or durably restored Agent Environment Package.
   */
  public async authenticatePackageToken(
    authorization: string | null,
    authentication: { readonly tokenFamily: WorkerRouteTokenFamily } = {
      tokenFamily: 'worker-control',
    }
  ): Promise<AgentEnvironmentPackage> {
    await this.waitForRestore();
    const { state, token } = this.requireTokenSession(authorization, authentication.tokenFamily);

    if (!state.sandboxBindingRef || !this.resolveTokenBinding) {
      throw new WorkerControlGatewayError(
        'worker_control_lease_binding_required',
        'Worker package token authentication requires a durable execution attempt binding.',
        403
      );
    }
    await this.assertTokenBinding(state, token, authentication.tokenFamily, state.lineage);
    return this.requireEnvironmentPackage(state);
  }

  /**
   * Appends one canonical live event emitted by the authenticated worker.
   *
   * @param input Authenticated canonical event append request.
   * @returns Worker-control response envelope with the next expected event sequence.
   */
  public async appendEvent(
    input: AuthenticatedWorkerControlInput & {
      /** Canonical worker event record to validate and append. */
      record: unknown;
    }
  ): Promise<WorkerControlResponseEnvelope> {
    const read = async () => {
      try {
        return await this.requireSession(input);
      } catch (error) {
        if (
          !(error instanceof WorkerControlGatewayError) ||
          error.code !== 'worker_control_lease_not_live' ||
          !this.readObservationOmission
        )
          throw error;
        return error;
      }
    };
    const accept = (live: WorkerControlSessionState | WorkerControlGatewayError) =>
      this.acceptEventAppend(input, live);
    input.signal?.throwIfAborted();
    return accept(await read());
  }

  private async acceptEventAppend(
    input: Parameters<WorkerControlGateway['appendEvent']>[0],
    live: WorkerControlSessionState | WorkerControlGatewayError
  ): Promise<WorkerControlResponseEnvelope> {
    const parsed = WorkerCanonicalEventRecordReaderSchema.safeParse(input.record);

    if (!parsed.success) {
      throw new WorkerControlGatewayError(
        'worker_control_invalid_event_record',
        'Worker event append record failed canonical schema validation.',
        400
      );
    }

    const record = parsed.data;

    if (!sameLineage(input.lineage, record.lineage)) {
      throw new WorkerControlGatewayError(
        'worker_control_lineage_mismatch',
        'Worker event append record lineage does not match the authenticated request lineage.',
        403
      );
    }

    if (record.event.type === 'turn.completed' || record.event.type === 'turn.failed') {
      throw new WorkerControlGatewayError(
        'worker_control_terminal_event_requires_final_status',
        'Terminal worker events must use the atomic final-status operation.',
        400
      );
    }

    const matchesOmission = async () =>
      record.event.type === 'observation.recorded' &&
      (await this.readObservationOmission?.({
        lineage: record.lineage,
        operation: 'event_append',
        sequence: record.sequence,
        fingerprint: observationOmissionFingerprint(record),
      })) === true;
    if (live instanceof WorkerControlGatewayError) {
      if (record.event.type !== 'observation.recorded') throw live;
      const { state: replayState, token } = this.requireFinalStatusSession(input);
      const binding = await this.resolveFinalStatusTokenBinding?.({
        lineage: input.lineage,
        token,
        tokenFamily: 'worker-control',
        sandboxBindingRef: this.requireSandboxBindingRef(replayState),
      });
      if (binding?.status !== 'accepted' || !(await matchesOmission())) throw live;
      this.assertRegistered(replayState);
      input.signal?.throwIfAborted();
      input.recheckAdmission?.();
      input.onAuthenticated?.({ ...replayState.lineage });
      return observationOmissionAck(record.sequence);
    }

    // The retained omission acknowledges the original position even before the stop wakes Core.
    const omitted = await matchesOmission();
    this.assertRegistered(live);
    input.signal?.throwIfAborted();
    if (omitted) {
      input.recheckAdmission?.();
      return observationOmissionAck(record.sequence);
    }
    const state = live;

    if (this.publishControlOperation) {
      const publish = (omitted = false) =>
        this.publishNonterminal(
          state,
          {
            kind: 'record',
            operation: 'event_append',
            record,
            recordKey: String(record.sequence),
            sequence: record.sequence,
            acceptedAt: this.now(),
          },
          omitted
            ? observationOmissionFingerprint(record)
            : canonicalJsonText(workerControlEventReceipt(record)),
          input.recheckAdmission,
          omitted
        ).then((sequence) => {
          const fingerprint = omitted
            ? observationOmissionFingerprint(record)
            : canonicalJsonText(workerControlEventReceipt(record));
          const previous = state.eventFingerprintsBySequence.get(record.sequence);
          state.eventFingerprintsBySequence.set(record.sequence, fingerprint);
          state.highestEventSequence = Math.max(
            state.highestEventSequence ?? -1,
            sequence.nextExpectedSequence - 1
          );
          if (
            previous === undefined &&
            record.event.type !== 'observation.recorded' &&
            record.event.type !== 'observation.content.chunk'
          )
            state.snapshot.events.push(cloneCanonicalEventRecord(record));
          if (omitted) return observationOmissionAck(record.sequence);
          return WorkerControlResponseEnvelopeSchema.parse({
            accepted: true,
            diagnostics: [],
            nextExpectedSequence: sequence.nextExpectedSequence,
            schemaVersion: 2,
          });
        });
      if (
        record.event.type !== 'observation.recorded' &&
        record.event.type !== 'observation.content.chunk'
      )
        return publish();
      this.requireSandboxBindingRef(state);
      input.recheckAdmission?.();
      if (!this.prepareObservation)
        throw new WorkerControlGatewayError(
          'worker_observation_storage_unavailable',
          'Observation receipt requires durable storage.',
          503
        );
      return this.prepareObservation(record).then(
        () => publish(),
        async (error: unknown) => {
          if (!(error instanceof ObservationCollectionStoppedError)) throw error;
          try {
            if (error.disposition === 'truncated' && record.event.type === 'observation.recorded')
              return await publish(true);
            throw new WorkerControlGatewayError(error.code, error.message, 409);
          } finally {
            if (error.disposition === 'truncated')
              void Promise.resolve()
                .then(() => this.onObservationStop?.(record.lineage))
                .catch(() => undefined);
          }
        }
      );
    }
    const accept = (): WorkerControlResponseEnvelope => {
      input.recheckAdmission?.();
      this.acceptCanonicalEvent(state, input.lineage, record);
      return WorkerControlResponseEnvelopeSchema.parse({
        accepted: true,
        diagnostics: [],
        nextExpectedSequence: nextExpectedEventSequence(state),
        schemaVersion: 2,
      });
    };
    if (
      (record.event.type === 'observation.recorded' ||
        record.event.type === 'observation.content.chunk') &&
      this.acceptedRecordRecorder?.prepareObservation
    ) {
      // Native observation ACK precedes the original observation sequence/receipt stage.
      return this.acceptedRecordRecorder.prepareObservation(record).then(accept);
    }
    return accept();
  }

  /**
   * Atomically accepts one terminal status and its canonical event.
   *
   * @param input Authenticated final-status request.
   * @returns Worker-control response envelope with the next expected event sequence.
   */
  public async recordFinalStatus(
    input: AuthenticatedWorkerControlInput & {
      /** Worker sequence shared by both durable operation streams. */
      readonly sequence: number;
      /** Worker terminal status. */
      readonly status: WorkerControlFinalStatus['status'];
      /** Required terminal stop reason. */
      readonly stopReason: string;
      /** Product-safe evidence manifest digests. */
      readonly evidenceManifestDigests?: Readonly<Record<string, string>>;
      /** Product-safe terminal diagnostics. */
      readonly diagnostics?: Readonly<Record<string, string>>;
    }
  ): Promise<WorkerControlResponseEnvelope> {
    const terminalData = WorkerCanonicalTerminalEventDataSchema.parse({
      ...(input.diagnostics ? { diagnostics: input.diagnostics } : {}),
      evidenceManifestDigests: input.evidenceManifestDigests ?? {},
      status: input.status,
      stopReason: input.stopReason,
    });
    await this.waitForRestore();
    const { state, token } = this.requireFinalStatusSession(input);
    const eventRecord = buildWorkerCanonicalTerminalEventRecord({
      data: terminalData,
      lineage: input.lineage,
      sequence: input.sequence,
    });
    const eventType = terminalData.status === 'completed' ? 'turn.completed' : 'turn.failed';
    const fingerprintPayload = {
      ...terminalData,
      lineage: input.lineage,
      sequence: input.sequence,
    };
    const acceptedAt = this.now();
    const finalStatus: WorkerControlFinalStatus = {
      acceptedAt,
      ...(terminalData.diagnostics ? { diagnostics: terminalData.diagnostics } : {}),
      evidenceManifestDigests: terminalData.evidenceManifestDigests,
      sequence: input.sequence,
      status: terminalData.status,
      stopReason: terminalData.stopReason,
    };
    const authorizeFinal = async (announce = true): Promise<boolean> => {
      let replayOnly = false;

      if (this.resolveFinalStatusTokenBinding) {
        const resolution = await this.resolveFinalStatusTokenBinding({
          lineage: input.lineage,
          sandboxBindingRef: this.requireSandboxBindingRef(state),
          token,
          tokenFamily: 'worker-control',
        });

        this.assertRegistered(state);
        input.signal?.throwIfAborted();
        if (resolution.status === 'rejected') {
          this.throwTokenBindingRejection(resolution.reason);
        }

        if (announce) input.onAuthenticated?.({ ...state.lineage });

        if (
          resolution.cancellationOnly &&
          !(
            (terminalData.status === 'cancelled' || terminalData.status === 'interrupted') &&
            terminalData.stopReason === 'aborted'
          )
        ) {
          throw new WorkerControlGatewayError(
            'worker_control_lease_not_live',
            'A closing cancelled Turn accepts only a cancellation or interruption final with aborted StopReason.',
            403
          );
        }

        replayOnly = resolution.replayOnly;
      } else {
        await this.assertTokenBinding(state, token, 'worker-control', input.lineage);
        if (announce) input.onAuthenticated?.({ ...state.lineage });
      }

      return replayOnly;
    };
    if (this.publishFinalStatus) {
      const fingerprint = sequencedControlFingerprint(fingerprintPayload);
      const eventFingerprint = canonicalJsonText(eventRecord);
      const priorFinal = state.operationFingerprintsBySequence
        .get('final_status')
        ?.get(input.sequence);
      const priorEvent = state.eventFingerprintsBySequence.get(input.sequence);
      if (priorFinal !== undefined && priorFinal !== fingerprint)
        throw new WorkerControlGatewayError(
          'worker_control_sequence_conflict',
          `Worker control final_status sequence already accepted with different content: ${input.sequence}`,
          409
        );
      if (priorEvent !== undefined && priorEvent !== eventFingerprint)
        throw new WorkerControlGatewayError(
          'worker_control_sequence_conflict',
          `Worker event sequence already accepted with different content: ${input.sequence}`,
          409
        );
      const checkCurrent = async (announce: boolean) => {
        if (this.requireFinalStatusSession(input).state !== state)
          throw new WorkerControlGatewayError(
            'worker_control_unauthorized',
            'Worker control request is missing a valid sandbox token.',
            401
          );
        await authorizeFinal(announce);
      };
      input.signal?.throwIfAborted();
      await checkCurrent(true);
      const sandboxBindingRef = this.requireSandboxBindingRef(state);
      const result = await this.publishFinalStatus({
        lineage: input.lineage,
        sandboxBindingRef,
        tokenHash: hashWorkerRouteToken(token),
        payload: {
          terminalData,
          sequence: input.sequence,
          acceptedAt,
          eventAcceptedAt: this.now(),
        },
      });
      input.signal?.throwIfAborted();
      await checkCurrent(false);
      // Native refusal or a lost ACK leaves the live projection untouched. Concurrent exact
      // replays can complete during the await, so install against the current projection.
      const currentEvent = state.eventFingerprintsBySequence.get(input.sequence);
      const currentFinal = state.operationFingerprintsBySequence
        .get('final_status')
        ?.get(input.sequence);
      if (currentFinal !== undefined && currentFinal !== fingerprint)
        throw new WorkerControlGatewayError(
          'worker_control_sequence_conflict',
          `Worker control final_status sequence already accepted with different content: ${input.sequence}`,
          409
        );
      if (currentEvent !== undefined && currentEvent !== eventFingerprint)
        throw new WorkerControlGatewayError(
          'worker_control_sequence_conflict',
          `Worker event sequence already accepted with different content: ${input.sequence}`,
          409
        );
      let fingerprints = state.operationFingerprintsBySequence.get('final_status');
      if (!fingerprints) {
        fingerprints = new Map<number, string>();
        state.operationFingerprintsBySequence.set('final_status', fingerprints);
      }
      fingerprints.set(input.sequence, fingerprint);
      state.highestOperationSequenceByOperation.set(
        'final_status',
        Math.max(
          state.highestOperationSequenceByOperation.get('final_status') ?? -1,
          result.nextFinalStatusSequence - 1
        )
      );
      state.eventFingerprintsBySequence.set(input.sequence, eventFingerprint);
      state.highestEventSequence = Math.max(
        state.highestEventSequence ?? -1,
        result.nextEventSequence - 1
      );
      if (currentEvent === undefined)
        state.snapshot.events.push(cloneCanonicalEventRecord(eventRecord));
      this.onFinalStatusCommitted?.({ eventType, lineage: input.lineage, sandboxBindingRef });
      return WorkerControlResponseEnvelopeSchema.parse({
        accepted: true,
        diagnostics: [],
        nextExpectedSequence: nextExpectedEventSequence(state),
        schemaVersion: 2,
      });
    }
    const replayOnly = await authorizeFinal();
    const hadEventFingerprint = state.eventFingerprintsBySequence.has(input.sequence);
    const hadFinalStatusFingerprint =
      state.operationFingerprintsBySequence.get('final_status')?.has(input.sequence) ?? false;
    const accept = (): void => {
      const finalStatusSequence = acceptSequencedControlOperation(
        state,
        'final_status',
        input.sequence,
        fingerprintPayload,
        input.lineage,
        this.sequenceRecorder
      );
      const eventAcceptance = this.acceptCanonicalEvent(state, input.lineage, eventRecord);

      if (replayOnly && (!finalStatusSequence.duplicate || !eventAcceptance.duplicate)) {
        throw new WorkerControlGatewayError(
          'worker_control_lease_not_live',
          'A releasing lease accepts only an exact final-status replay.',
          403
        );
      }

      if (!finalStatusSequence.duplicate) {
        this.recordAcceptedRecord({
          acceptedAt,
          lineage: input.lineage,
          operation: 'final_status',
          record: finalStatus,
          recordKey: String(input.sequence),
          sequence: input.sequence,
        });
      }

      if (!replayOnly) {
        this.onFinalStatusAccepted?.({
          eventType,
          lineage: input.lineage,
          sandboxBindingRef: this.requireSandboxBindingRef(state),
        });
      }
    };

    try {
      if (this.runFinalStatusTransaction) {
        this.runFinalStatusTransaction(accept);
      } else {
        accept();
      }
    } catch (error) {
      if (!hadFinalStatusFingerprint) {
        rollbackSequencedControlOperation(state, 'final_status', input.sequence);
      }
      if (!hadEventFingerprint) {
        rollbackCanonicalEvent(state, input.sequence);
      }
      throw error;
    }

    this.onFinalStatusCommitted?.({
      eventType,
      lineage: input.lineage,
      sandboxBindingRef: this.requireSandboxBindingRef(state),
    });

    return WorkerControlResponseEnvelopeSchema.parse({
      accepted: true,
      diagnostics: [],
      nextExpectedSequence: nextExpectedEventSequence(state),
      schemaVersion: 2,
    });
  }

  private async withAuthenticatedSession<Result>(
    input: AuthenticatedWorkerControlInput,
    accept: (state: WorkerControlSessionState) => Result | Promise<Result>
  ): Promise<Result> {
    input.signal?.throwIfAborted();
    return accept(await this.requireSession(input));
  }

  /** Lists only live credential coordinates; event bodies and hashes remain in this owner. */
  public listCredentialRuns(): Pick<
    WorkerControlSessionSnapshot,
    'workspaceId' | 'threadId' | 'turnId' | 'launchId' | 'packageSnapshotId' | 'registeredAt'
  >[] {
    return [...this.sessionsBySnapshotId.values()].map(({ snapshot }) => ({
      workspaceId: snapshot.workspaceId,
      threadId: snapshot.threadId,
      turnId: snapshot.turnId,
      launchId: snapshot.launchId,
      packageSnapshotId: snapshot.packageSnapshotId,
      registeredAt: snapshot.registeredAt,
    }));
  }

  /**
   * Reads a product-safe live session snapshot.
   *
   * @param packageSnapshotId Package snapshot id.
   * @returns Session snapshot, or null when no session is registered.
   */
  public getSessionSnapshot(packageSnapshotId: string): WorkerControlSessionSnapshot | null {
    const state = this.sessionsBySnapshotId.get(packageSnapshotId);

    if (!state) {
      return null;
    }

    return cloneSnapshot(state.snapshot);
  }

  /**
   * Reads a product-safe live session snapshot by launch ID.
   *
   * @param launchId launch ID bound to the worker.
   * @returns Session snapshot, or null when no session is registered.
   */
  public getSessionSnapshotByLaunchId(launchId: string): WorkerControlSessionSnapshot | null {
    for (const state of this.sessionsBySnapshotId.values()) {
      if (state.snapshot.launchId === launchId) {
        return cloneSnapshot(state.snapshot);
      }
    }

    return null;
  }

  /**
   * Accepts one canonical event without applying terminal lifecycle effects.
   *
   * @param state Mutable worker-control session state.
   * @param lineage Authenticated request lineage.
   * @param record Validated canonical event record.
   * @returns Whether the exact event was already accepted.
   */
  private acceptCanonicalEvent(
    state: WorkerControlSessionState,
    lineage: WorkerControlLineage,
    record: WorkerCanonicalEventRecord
  ): { readonly duplicate: boolean } {
    const receipt = workerControlEventReceipt(record);
    const fingerprint = canonicalJsonText(receipt);
    const observationEvent =
      record.event.type === 'observation.recorded' ||
      record.event.type === 'observation.content.chunk';
    if (observationEvent && !this.acceptedRecordRecorder)
      throw new WorkerControlGatewayError(
        'worker_observation_storage_unavailable',
        'Observation receipt requires durable storage.',
        503
      );
    const existingFingerprint = state.eventFingerprintsBySequence.get(record.sequence);

    if (existingFingerprint) {
      if (existingFingerprint !== fingerprint) {
        throw new WorkerControlGatewayError(
          'worker_control_sequence_conflict',
          `Worker event sequence already accepted with different content: ${record.sequence}`,
          409
        );
      }

      if (observationEvent)
        this.recordAcceptedRecord({
          acceptedAt: this.now(),
          lineage,
          operation: 'event_append',
          record,
          recordKey: String(record.sequence),
          sequence: record.sequence,
        });
      return { duplicate: true };
    }

    if (
      !this.sequenceRecorder &&
      state.highestEventSequence !== null &&
      record.sequence < state.highestEventSequence
    ) {
      throw new WorkerControlGatewayError(
        'worker_control_sequence_stale',
        `Worker event sequence is older than the latest accepted event: ${record.sequence}`,
        409
      );
    }

    const durableSequence = this.sequenceRecorder?.accept({
      fingerprint,
      lineage: record.lineage,
      operation: 'event_append',
      sequence: record.sequence,
    });

    if (durableSequence && durableSequence.status !== 'accepted') {
      throw new WorkerControlGatewayError(durableSequence.code, durableSequence.message, 409);
    }

    state.eventFingerprintsBySequence.set(record.sequence, fingerprint);
    state.highestEventSequence = Math.max(
      state.highestEventSequence ?? -1,
      record.sequence,
      (durableSequence?.nextExpectedSequence ?? 0) - 1
    );
    if (!observationEvent) state.snapshot.events.push(cloneCanonicalEventRecord(record));
    try {
      this.recordAcceptedRecord({
        acceptedAt: this.now(),
        lineage,
        operation: 'event_append',
        record,
        recordKey: String(record.sequence),
        sequence: record.sequence,
      });
    } catch (error) {
      rollbackCanonicalEvent(state, record.sequence);
      throw error;
    }

    return { duplicate: durableSequence?.duplicate ?? false };
  }

  /** Posts only the exact authenticated operation and installs its sequence projection after both original stages. */
  private async publishNonterminal(
    state: WorkerControlSessionState,
    payload: ControlWorkerOperationCommand['payload'],
    fingerprint: string,
    recheckAdmission?: () => void,
    omitObservation = false
  ): Promise<ControlWorkerOperationResult> {
    if (!this.publishControlOperation)
      throw new Error('Worker control publication is unavailable.');
    recheckAdmission?.();
    const result = await this.publishControlOperation({
      lineage: state.lineage,
      sandboxBindingRef: this.requireSandboxBindingRef(state),
      tokenHash: state.workerControlTokenHash,
      payload,
      fingerprint,
      ...(omitObservation ? { omitObservation: true } : {}),
    });
    if (payload.operation !== 'event_append') {
      let fingerprints = state.operationFingerprintsBySequence.get(payload.operation);
      if (!fingerprints) {
        fingerprints = new Map();
        state.operationFingerprintsBySequence.set(payload.operation, fingerprints);
      }
      fingerprints.set(payload.sequence, fingerprint);
      state.highestOperationSequenceByOperation.set(
        payload.operation,
        Math.max(
          state.highestOperationSequenceByOperation.get(payload.operation) ?? -1,
          result.nextExpectedSequence - 1
        )
      );
    }
    return result;
  }

  /**
   * Resolves one process-local final-status session before durable authorization.
   *
   * @param input Authenticated final-status request.
   * @returns Mutable session state and its non-secret sandbox binding.
   */
  private requireFinalStatusSession(input: AuthenticatedWorkerControlInput): {
    readonly state: WorkerControlSessionState;
    readonly token: string;
  } {
    const { state, token } = this.requireTokenSession(input.authorization, 'worker-control');

    if (!sameSessionLineage(input.lineage, state.lineage)) {
      throw new WorkerControlGatewayError(
        'worker_control_lineage_mismatch',
        'Worker control request lineage does not match the registered package snapshot.',
        403
      );
    }

    return { state, token };
  }

  /**
   * Resolves and validates the session for one authenticated request.
   *
   * @param input Authenticated worker request.
   * @returns Mutable session state.
   */
  private async requireSession(
    input: AuthenticatedWorkerControlInput,
    reconnect?: {
      readonly acceptedAt: string;
      readonly reconnectKey: string;
      readonly workerSequence: number;
    },
    onAttempt?: (attemptId: string) => void
  ): Promise<WorkerControlSessionState> {
    await this.waitForRestore();
    const { state, token } = this.requireTokenSession(
      input.authorization,
      input.tokenFamily ?? 'worker-control'
    );

    if (!sameSessionLineage(input.lineage, state.lineage)) {
      throw new WorkerControlGatewayError(
        'worker_control_lineage_mismatch',
        'Worker control request lineage does not match the registered package snapshot.',
        403
      );
    }

    if (reconnect) {
      this.authorizeReconnectHeartbeat?.({
        ...reconnect,
        lineage: input.lineage,
        sandboxBindingRef: this.requireSandboxBindingRef(state),
      });
    }

    const attemptId = await this.assertTokenBinding(
      state,
      token,
      input.tokenFamily ?? 'worker-control',
      input.lineage
    );
    input.signal?.throwIfAborted();
    if (attemptId) onAttempt?.(attemptId);
    input.onAuthenticated?.({ ...state.lineage });

    return state;
  }

  /**
   * Resolves one process-local session from a bearer token without accepting caller lineage.
   *
   * @param authorization HTTP Authorization header value.
   * @param tokenFamily Exact semantic route-token family.
   * @returns Token and mutable registered session state.
   */
  private requireTokenSession(
    authorization: string | null,
    tokenFamily: WorkerRouteTokenFamily
  ): {
    state: WorkerControlSessionState;
    token: string;
  } {
    const token = bearerToken(authorization);
    const tokenHash = token ? hashWorkerRouteToken(token) : null;
    const state = tokenHash
      ? [...this.sessionsBySnapshotId.values()].find((candidate) =>
          tokenHashMatches(
            tokenHash,
            tokenFamily === 'worker-control'
              ? candidate.workerControlTokenHash
              : tokenFamily === 'inference'
                ? candidate.workerInferenceTokenHash
                : candidate.workerCapabilityTokenHash
          )
        )
      : undefined;

    if (!token || !state) {
      throw new WorkerControlGatewayError(
        'worker_control_unauthorized',
        'Worker control request is missing a valid sandbox token.',
        401
      );
    }

    return { state, token };
  }

  /**
   * Requires the non-secret scheduler sandbox binding associated with one session.
   *
   * @param state Authenticated worker session state.
   * @returns Durable non-secret sandbox binding.
   * @throws WorkerControlGatewayError when a durable resolver has no binding owner.
   */
  private requireSandboxBindingRef(state: WorkerControlSessionState): string {
    if (!state.sandboxBindingRef) {
      throw new WorkerControlGatewayError(
        'worker_control_lease_binding_required',
        'Worker session has no scheduler-owned sandbox binding.',
        403
      );
    }

    return state.sandboxBindingRef;
  }

  /**
   * Requires the AEP snapshot attached to one authenticated session.
   *
   * @param state Authenticated worker session state.
   * @returns Registered or restored package snapshot.
   */
  private requireEnvironmentPackage(state: WorkerControlSessionState): AgentEnvironmentPackage {
    if (!state.environmentPackage) {
      throw new WorkerControlGatewayError(
        'worker_control_package_unavailable',
        'Worker session package supply is unavailable after restore.',
        409
      );
    }

    return state.environmentPackage;
  }

  /**
   * Records one accepted worker-control record when durable storage is configured.
   *
   * @param input Accepted record input.
   */
  private recordAcceptedRecord(input: WorkerControlAcceptedRecordRecorderInput): void {
    this.acceptedRecordRecorder?.record(input);
  }

  /**
   * Enforces the optional durable lease binding for one authenticated token.
   *
   * @param state Process-local session carrying the non-secret lease binding.
   * @param token Presented live-memory route token.
   * @param tokenFamily Exact semantic route family.
   * @param lineage Worker request lineage.
   */
  private assertRegistered(state: WorkerControlSessionState) {
    if (
      this.restoreHeld() ||
      this.sessionsBySnapshotId.get(state.lineage.packageSnapshotId) !== state
    )
      throw new WorkerControlGatewayError(
        'worker_control_unauthorized',
        'Worker session was replaced.',
        401
      );
  }

  private async assertTokenBinding(
    state: WorkerControlSessionState,
    token: string,
    tokenFamily: WorkerRouteTokenFamily,
    lineage: WorkerControlLineage
  ): Promise<string | undefined> {
    if (!this.resolveTokenBinding) {
      return;
    }

    const resolution = await this.resolveTokenBinding({
      lineage,
      sandboxBindingRef: this.requireSandboxBindingRef(state),
      token,
      tokenFamily,
    });
    this.assertRegistered(state);
    if (resolution.status === 'accepted') return resolution.attempt?.attemptId;

    this.throwTokenBindingRejection(resolution.reason);
  }

  /**
   * Projects one durable binding rejection into the stable gateway error surface.
   *
   * @param reason Durable binding rejection reason.
   * @throws WorkerControlGatewayError Always.
   */
  private throwTokenBindingRejection(
    reason: 'binding-not-found' | 'lineage-mismatch' | 'attempt-not-live' | 'reconnect-required'
  ): never {
    if (reason === 'binding-not-found') {
      throw new WorkerControlGatewayError(
        'worker_control_unauthorized',
        'Worker control request is missing a valid sandbox token.',
        401
      );
    }

    if (reason === 'lineage-mismatch') {
      throw new WorkerControlGatewayError(
        'worker_control_lineage_mismatch',
        'Worker control request lineage does not match the durable lease binding.',
        403
      );
    }

    if (reason === 'reconnect-required') {
      throw new WorkerControlGatewayError(
        'worker_control_reconnect_required',
        'Worker control session must reconnect after NanoCore restart.',
        503
      );
    }

    throw new WorkerControlGatewayError(
      'worker_control_lease_not_live',
      'Worker control request lease is not live.',
      403
    );
  }
}

/**
 * Creates one 32-byte CSPRNG route token as unpadded base64url.
 *
 * @returns URL-safe token string.
 */
function createRandomToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Hashes one raw worker route token for the scheduler-owned durable projection.
 *
 * @param token Raw unpadded base64url token.
 * @returns Lowercase hexadecimal SHA-256 digest of the decoded token bytes.
 */
export function hashWorkerRouteToken(token: string): string {
  return createHash('sha256').update(Buffer.from(token, 'base64url')).digest('hex');
}

/** Hashes a previously authenticated bearer in the exact durable Worker route-token format. */
export function hashWorkerRouteBearer(authorization: string | null): string | null {
  const token = bearerToken(authorization);
  return token && isWorkerRouteToken(token) ? hashWorkerRouteToken(token) : null;
}

/**
 * Checks the fixed 32-byte unpadded base64url route-token shape.
 *
 * @param token Candidate raw token.
 * @returns True when the token has the exact accepted shape.
 */
function isWorkerRouteToken(token: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(token);
}

/**
 * Checks one process-local route-token hash in constant time.
 *
 * @param actualHash Lowercase hash of the presented token.
 * @param expectedHash Family-specific hash retained by the session.
 * @returns True only when both exact hash values match.
 */
function tokenHashMatches(actualHash: string, expectedHash: string | null): boolean {
  if (!expectedHash || !isLowercaseSha256(actualHash) || !isLowercaseSha256(expectedHash)) {
    return false;
  }

  const actual = Buffer.from(actualHash, 'ascii');
  const expected = Buffer.from(expectedHash, 'ascii');

  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Checks one lowercase hexadecimal SHA-256 digest.
 *
 * @param value Candidate digest.
 * @returns True when the value is exactly 64 lowercase hex characters.
 */
function isLowercaseSha256(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

/**
 * Extracts a bearer token from an Authorization header.
 *
 * @param authorization Authorization header value.
 * @returns Token value, or null when the header is malformed.
 */
function bearerToken(authorization: string | null): string | null {
  const match = /^Bearer\s+(.+)$/i.exec(authorization ?? '');

  return match?.[1] ?? null;
}

/**
 * Converts an Agent Environment Package scope into worker-control lineage.
 *
 * @param environmentPackage Registered package snapshot.
 * @returns Stable worker-control lineage.
 */
function lineageFromEnvironmentPackage(
  environmentPackage: AgentEnvironmentPackage
): WorkerControlLineage {
  return {
    launchId: environmentPackage.scope.launchId,
    packageSnapshotId: environmentPackage.snapshotId,
    requestId: environmentPackage.scope.requestId,
    threadId: environmentPackage.scope.threadId,
    turnId: environmentPackage.scope.turnId,
    workspaceId: environmentPackage.scope.workspaceId,
  };
}

/**
 * Checks whether two lineage values are identical.
 *
 * @param left First lineage value.
 * @param right Second lineage value.
 * @returns True when both values describe the same worker scope.
 */
function sameLineage(left: WorkerControlLineage, right: WorkerControlLineage): boolean {
  return (
    left.workspaceId === right.workspaceId &&
    left.threadId === right.threadId &&
    left.turnId === right.turnId &&
    left.launchId === right.launchId &&
    left.packageSnapshotId === right.packageSnapshotId &&
    (left.requestId ?? null) === (right.requestId ?? null)
  );
}

/**
 * Computes the next event sequence NanoCore expects for the append channel.
 *
 * @param state Mutable worker-control session state.
 * @returns Next sequence after the highest accepted event, or zero before any event.
 */
function nextExpectedEventSequence(state: WorkerControlSessionState): number {
  return state.highestEventSequence === null ? 0 : state.highestEventSequence + 1;
}

/**
 * Accepts or rejects one sequenced control operation request.
 *
 * @param state Mutable worker-control session state.
 * @param operation Control operation name.
 * @param sequence Worker sequence for the operation stream.
 * @param payload Canonical payload used for exact retry comparison.
 * @param lineage Worker lineage bound to this operation.
 * @param sequenceRecorder Optional durable sequence recorder.
 * @returns Whether this request is a duplicate and the next expected sequence.
 */
function acceptSequencedControlOperation(
  state: WorkerControlSessionState,
  operation: string,
  sequence: number,
  payload: unknown,
  lineage: WorkerControlLineage,
  sequenceRecorder: WorkerControlSequenceRecorder | null
): { duplicate: boolean; nextExpectedSequence: number } {
  let fingerprints = state.operationFingerprintsBySequence.get(operation);

  if (!fingerprints) {
    fingerprints = new Map<number, string>();
    state.operationFingerprintsBySequence.set(operation, fingerprints);
  }
  const fingerprint = sequencedControlFingerprint(payload);
  const existingFingerprint = fingerprints.get(sequence);

  if (existingFingerprint !== undefined) {
    if (existingFingerprint !== fingerprint) {
      throw new WorkerControlGatewayError(
        'worker_control_sequence_conflict',
        `Worker control ${operation} sequence already accepted with different content: ${sequence}`,
        409
      );
    }

    return {
      duplicate: true,
      nextExpectedSequence: nextExpectedOperationSequence(state, operation),
    };
  }

  const highestSequence = state.highestOperationSequenceByOperation.get(operation);

  if (highestSequence !== undefined && sequence < highestSequence) {
    throw new WorkerControlGatewayError(
      'worker_control_sequence_stale',
      `Worker control ${operation} sequence is older than the latest accepted sequence: ${sequence}`,
      409
    );
  }

  const durableSequence = sequenceRecorder?.accept({
    fingerprint,
    lineage,
    operation,
    sequence,
  });

  if (durableSequence && durableSequence.status !== 'accepted') {
    throw new WorkerControlGatewayError(durableSequence.code, durableSequence.message, 409);
  }

  fingerprints.set(sequence, fingerprint);
  state.highestOperationSequenceByOperation.set(
    operation,
    highestSequence === undefined ? sequence : Math.max(highestSequence, sequence)
  );

  return {
    duplicate: durableSequence?.status === 'accepted' && durableSequence.duplicate,
    nextExpectedSequence:
      durableSequence?.nextExpectedSequence ?? nextExpectedOperationSequence(state, operation),
  };
}

/**
 * Creates a stable sequenced-operation fingerprint without retaining transport credentials.
 *
 * @param payload Authenticated operation payload used for exact retry comparison.
 * @returns Stable fingerprint containing semantic payload fields without transport authentication inputs.
 */
function sequencedControlFingerprint(payload: unknown): string {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return canonicalJsonText(payload);
  }

  const canonicalPayload = { ...payload } as Record<string, unknown>;
  delete canonicalPayload.authorization;
  delete canonicalPayload.onAuthenticated;
  delete canonicalPayload.recheckAdmission;
  delete canonicalPayload.signal;
  return canonicalJsonText(canonicalPayload);
}

/**
 * Rolls back process-local sequence publication after a downstream acceptance step fails.
 *
 * A caller-provided transaction may also roll back the durable fingerprint, while the next
 * in-process retry must always replay every downstream acceptance step before publication.
 *
 * @param state Mutable worker-control session state.
 * @param operation Control operation whose local publication failed.
 * @param sequence Worker sequence to remove from process-local state.
 */
function rollbackSequencedControlOperation(
  state: WorkerControlSessionState,
  operation: string,
  sequence: number
): void {
  const fingerprints = state.operationFingerprintsBySequence.get(operation);
  fingerprints?.delete(sequence);

  if (!fingerprints || fingerprints.size === 0) {
    state.operationFingerprintsBySequence.delete(operation);
    state.highestOperationSequenceByOperation.delete(operation);
    return;
  }

  state.highestOperationSequenceByOperation.set(operation, Math.max(...fingerprints.keys()));
}

/**
 * Rolls back one process-local canonical event publication after transaction failure.
 *
 * @param state Mutable worker-control session state.
 * @param sequence Canonical event sequence to remove.
 */
function rollbackCanonicalEvent(state: WorkerControlSessionState, sequence: number): void {
  state.eventFingerprintsBySequence.delete(sequence);
  const eventIndex = state.snapshot.events.findIndex((event) => event.sequence === sequence);

  if (eventIndex !== -1) {
    state.snapshot.events.splice(eventIndex, 1);
  }

  state.highestEventSequence =
    state.eventFingerprintsBySequence.size === 0
      ? null
      : Math.max(...state.eventFingerprintsBySequence.keys());
}

/**
 * Computes the next expected sequence for one control operation stream.
 *
 * @param state Mutable worker-control session state.
 * @param operation Control operation name.
 * @returns Next sequence after the highest accepted operation sequence, or zero before any event.
 */
function nextExpectedOperationSequence(
  state: WorkerControlSessionState,
  operation: string
): number {
  const highestSequence = state.highestOperationSequenceByOperation.get(operation);

  return highestSequence === undefined ? 0 : highestSequence + 1;
}

/**
 * Clones a canonical event record while preserving schema-validated payload data.
 *
 * @param record Canonical worker event record.
 * @returns Cloned canonical event record.
 */
function cloneCanonicalEventRecord(record: WorkerCanonicalEventRecord): WorkerCanonicalEventRecord {
  return structuredClone(record);
}

/**
 * Checks whether a request belongs to a restored worker-control session.
 *
 * @param left First lineage value.
 * @param right Second lineage value.
 * @returns True when both values describe the same durable worker session.
 */
function sameSessionLineage(left: WorkerControlLineage, right: WorkerControlLineage): boolean {
  return (
    left.workspaceId === right.workspaceId &&
    left.threadId === right.threadId &&
    left.turnId === right.turnId &&
    left.launchId === right.launchId &&
    left.packageSnapshotId === right.packageSnapshotId
  );
}

/**
 * Clones a product-safe session snapshot.
 *
 * @param snapshot Snapshot to clone.
 * @returns Cloned snapshot without sandbox token material.
 */
function cloneSnapshot(snapshot: WorkerControlSessionSnapshot): WorkerControlSessionSnapshot {
  return {
    ...snapshot,
    artifacts: snapshot.artifacts.map((artifact) => ({ ...artifact })),
    capabilitySummaries: snapshot.capabilitySummaries.map(cloneCapabilitySummary),
    events: snapshot.events.map(cloneCanonicalEventRecord),
    heartbeat: snapshot.heartbeat ? { ...snapshot.heartbeat } : null,
    supplyRefreshAcks: snapshot.supplyRefreshAcks.map((ack) => ({ ...ack })),
  };
}

/**
 * Clones a product-safe capability summary.
 *
 * @param summary Capability summary record.
 * @returns Cloned capability summary.
 */
function cloneCapabilitySummary(summary: WorkerCapabilityCallSummary): WorkerCapabilityCallSummary {
  return structuredClone(summary);
}
