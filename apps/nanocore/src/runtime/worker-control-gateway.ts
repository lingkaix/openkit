import { WorkerControlGatewayError } from '../operation-error.js';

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
  type WorkerControlHeartbeatStatus as ProtocolWorkerControlHeartbeatStatus,
  type WorkerCanonicalEventRecord,
  WorkerCanonicalEventRecordReaderSchema,
  type WorkerCapabilityCallSummary,
  type WorkerControlResponseEnvelope,
  WorkerControlResponseEnvelopeSchema,
  type WorkerLineage,
} from '@openkit/worker-protocol';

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

  /** True only while boot holds Worker Control restore: new Worker admission must refuse early. */
  public restoreHeld(): boolean {
    return this.held;
  }

  /** Wait for the entire original plan, never a partially visible session set. */
  public async waitForRestore(): Promise<void> {
    await this.hydration;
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
      return this.prepareObservation(record).then(() => publish());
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
